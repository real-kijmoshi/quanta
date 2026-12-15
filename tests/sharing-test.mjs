// "Make a board and share it with a friend", end to end, without restarting the
// server: folder and board through the UI's API, LAN share and Cloudflare tunnel
// switched through /api/sharing, a guest drawing alongside the owner.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { request } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openLive } from "./live-helper.mjs";
import { waitForName } from "../scripts/cloudflared.mjs";

const work = await mkdtemp(join(tmpdir(), "quanta-sharing-test-"));
const home = join(work, "home");
const runFile = join(work, "run.json");
const preload = join(work, "preload.mjs");
const cloudflared = join(work, "cloudflared.mjs");
const broken = join(work, "cloudflared-broken");
const seenConfig = join(work, "cloudflared-config-seen");
const TUNNEL_HOST = "fake-quanta-test.trycloudflare.com";
// No provider calls; and since Windows cannot deliver SIGTERM to a child, a
// message asks the server to run its own shutdown.
await writeFile(preload, `globalThis.fetch = async () => Response.json({ data: [], models: [] });
if (process.send) process.on("message", (message) => { if (message === "shut down") process.emit("SIGTERM"); });
`);
// Stands in for cloudflared: prints a quick-tunnel address and keeps running.
await writeFile(cloudflared, `import { existsSync, readFileSync, writeFileSync } from "node:fs";
if (existsSync(${JSON.stringify(broken)})) { console.error("ERR failed to request quick Tunnel"); process.exit(1); }
const config = process.argv[process.argv.indexOf("--config") + 1];
writeFileSync(${JSON.stringify(seenConfig)}, process.argv.includes("--config") ? readFileSync(config, "utf8") : "");
console.error("INF |  https://${TUNNEL_HOST}  |");
setTimeout(() => console.error("INF Registered tunnel connection connIndex=0"), 300);
process.stdin.on("end", () => process.exit(0)).resume();
`);

const children = [];
const streams = [];
const freePort = async () => {
  const reservation = createServer();
  await new Promise((done) => reservation.listen(0, "127.0.0.1", done));
  const { port } = reservation.address();
  await new Promise((done) => reservation.close(done));
  return port;
};

async function start(script, extra = {}, ipc = false) {
  const port = await freePort();
  const env = { ...process.env };
  for (const name of ["HOST", "QUANTA_AUTH", "QUANTA_TUNNEL_URL", "QUANTA_TUNNEL_CHILD", "QUANTA_ALLOWED_HOSTS", "QUANTA_OWNER_TOKEN", "QUANTA_RUN_FILE"]) delete env[name];
  Object.assign(env, {
    PORT: String(port), QUANTA_DATA: join(work, `data-${port}`), QUANTA_HOME: home, QUANTA_CLI: "1", QUANTA_CLOUDFLARED: cloudflared,
    NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`, ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", OPENROUTER_API_KEY: "", OPENAI_API_KEY: "",
  }, extra);
  const child = spawn(process.execPath, [fileURLToPath(new URL(script, import.meta.url))], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", ...(ipc ? ["ipc"] : [])], detached: process.platform !== "win32" });
  children.push(child);
  let log = "", errors = "";
  child.stderr.on("data", (chunk) => { errors += chunk; });
  await new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${log}\n${errors}`)), 20000);
    child.stdout.on("data", (chunk) => { log += chunk; if (log.includes("MCP endpoint")) { clearTimeout(timer); done(); } });
    child.once("close", () => { clearTimeout(timer); reject(new Error(errors || log)); });
  });
  return { port, child, base: `http://127.0.0.1:${port}` };
}

// A fresh connection every time: listeners are replaced while the test runs.
function call(url, { method = "GET", body, cookie, headers = {} } = {}) {
  return new Promise((done, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = request(url, {
      method,
      agent: false,
      headers: { ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}), ...(cookie ? { cookie } : {}), ...headers },
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, data: data.startsWith("{") ? JSON.parse(data) : data }));
    });
    req.setTimeout(5000, () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}
const APP = { "x-quanta-request": "sharing" };
const share = (base, body, options = {}) => call(`${base}/api/sharing`, { method: "POST", body, headers: APP, ...options });
async function finished(base) {
  for (let i = 0; i < 100; i++) {
    const { data } = await call(`${base}/api/sharing`);
    if (!data.busy) return data;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("Sharing never finished");
}
const config = async () => JSON.parse(await readFile(join(home, "config.json"), "utf8").catch(() => "{}"));
const runMode = async () => JSON.parse(await readFile(runFile, "utf8")).mode;
const note = (id, text) => ({ id, type: "note", x: 0, y: 0, w: 200, h: 120, text, updatedAt: Date.now() });

try {
  await writeFile(runFile, JSON.stringify({ pid: process.pid, mode: "local" }));
  const { base, port, child: server } = await start("../server/index.mjs", { QUANTA_RUN_FILE: runFile }, true);
  const lanIp = Object.values(networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal)?.address;

  // ------------------------------------------- a folder and a board, as the UI makes them
  const physics = (await call(`${base}/api/folders`, { method: "POST", body: { name: "Physics", parentId: null } })).data;
  const made = await call(`${base}/api/boards`, { method: "POST", body: { name: "Mechanics", folderId: physics.id, doc: { objects: {}, strokes: {} } } });
  assert.equal(made.status, 200);
  assert.equal(made.data.folderId, physics.id, "the board opens inside the folder");
  const board = made.data.id;
  const elsewhere = (await call(`${base}/api/boards`, { method: "POST", body: { name: "Diary", folderId: null } })).data;

  // ------------------------------------------- only this computer, and only its owner
  const first = (await call(`${base}/api/sharing`)).data;
  assert.equal(first.mode, "local");
  assert.equal(first.canControl, true);
  assert.equal(first.canRemember, true);
  assert.equal(first.remembered, false);
  if (lanIp) await assert.rejects(call(`http://${lanIp}:${port}/health`), /ECONNREFUSED|timed out/, "nothing listens on the network before sharing");

  // Cross-site forms and other local pages cannot open this computer up.
  assert.equal((await call(`${base}/api/sharing`, { method: "POST", body: { mode: "lan" } })).status, 403, "the app header is required");
  assert.equal((await share(base, { mode: "lan" }, { headers: { ...APP, origin: "http://evil.example" } })).status, 403);
  assert.equal((await share(base, { mode: "lan" }, { headers: { ...APP, origin: `http://127.0.0.1:${port + 1}` } })).status, 403);
  assert.equal((await share(base, { mode: "lan" }, { headers: { ...APP, "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await share(base, { mode: "lan" }, { headers: { ...APP, "content-type": "text/plain" } })).status, 403);
  assert.equal((await share(base, { mode: "everyone" })).status, 400);
  assert.equal((await share(base, { mode: "lan", remember: "yes" })).status, 400);
  assert.equal((await call(`${base}/api/sharing`)).data.mode, "local");

  if (!lanIp) {
    const refused = (await share(base, { mode: "lan" })).data;
    assert.match(refused.error, /No network connection/);
    assert.equal(refused.mode, "local");
    console.log("SKIP: no network interface, so the LAN share steps were not run");
  } else {
    // ----------------------------------------- share on the network, without a restart
    const owner = await openLive(`${base}/api/events?board=${board}&client=owner`);
    streams.push(owner);
    const on = await share(base, { mode: "lan" });
    assert.equal(on.status, 200);
    assert.equal(on.data.mode, "lan");
    assert.equal(on.data.error, null);
    assert.match(on.data.url, new RegExp(`^http://[\\d.]+:${port}$`));
    assert.equal(await runMode(), "share", "quanta status reports the new mode");
    assert.deepEqual(await config(), {}, "nothing is saved unless asked");
    const health = (await call(`${base}/health`)).data;
    assert.ok(health.shared && health.lan.length);

    // ----------------------------------------- a friend opens the invite link
    const invite = (await call(`${base}/api/folders/${physics.id}/invitations`, { method: "POST", body: { name: "Sam" } })).data;
    const lan = `http://${lanIp}:${port}`;
    assert.equal((await call(`${lan}/?board=${board}`)).status, 200);
    assert.equal((await call(`${lan}/api/workspace`)).status, 403, "the network gets nothing without an invitation");
    assert.equal((await call(`${lan}/api/workspace`, { headers: { host: `localhost:${port}` } })).status, 403, "nor by claiming to be localhost");
    const redeemed = await call(`${lan}/api/access`, { method: "POST", body: { token: invite.token } });
    assert.equal(redeemed.status, 200);
    assert.equal(redeemed.data.name, "Sam", "the invitation carries the friend's name");
    const cookie = redeemed.headers["set-cookie"][0].split(";")[0];
    const visible = (await call(`${lan}/api/workspace`, { cookie })).data;
    assert.equal(visible.access.owner, false);
    assert.deepEqual(visible.boards.map((b) => b.id), [board]);
    assert.equal((await call(`${lan}/api/boards/${elsewhere.id}`, { cookie })).status, 403);

    const guest = await openLive(`${lan}/api/events?board=${board}&client=guest&as=${encodeURIComponent("Sam W")}`, { headers: { cookie } });
    streams.push(guest);
    guest.ws.send(JSON.stringify({ type: "presence", name: "Somebody else", x: 10, y: 20 }));
    const seen = await owner.next((m) => m.type === "presence" && m.peer.id === "guest");
    assert.equal(seen.peer.name, "Sam W", "the owner sees the friend appear under the name they chose");
    owner.ws.send(JSON.stringify({ type: "presence", name: "Igor", x: 1, y: 2 }));
    await guest.next((m) => m.type === "presence" && m.peer.id === "owner");

    // ----------------------------------------- both draw, both see it
    const stroke = { id: "s_friend", tool: "pen", color: "#111111", size: 3, points: [[0, 0, 0.5], [40, 40, 0.5]], updatedAt: Date.now() };
    assert.equal((await call(`${lan}/api/boards/${board}/ops`, { method: "POST", cookie, body: { ops: { strokes: { s_friend: stroke } }, clientId: "guest" } })).status, 200);
    await owner.next((m) => m.type === "ops" && m.ops.strokes?.s_friend);
    assert.equal((await call(`${base}/api/boards/${board}/ops`, { method: "POST", body: { ops: { objects: { n_owner: note("n_owner", "F = ma") } }, clientId: "owner" } })).status, 200);
    await guest.next((m) => m.type === "ops" && m.ops.objects?.n_owner);
    for (const doc of [(await call(`${base}/api/boards/${board}`)).data, (await call(`${lan}/api/boards/${board}`, { cookie })).data]) {
      assert.ok(doc.strokes.s_friend && doc.objects.n_owner);
    }

    // ----------------------------------------- the friend cannot change sharing
    assert.equal((await call(`${lan}/api/sharing`, { cookie })).status, 403);
    for (const mode of ["local", "tunnel", "lan"]) assert.equal((await share(lan, { mode, remember: true }, { cookie })).status, 403);
    assert.equal((await share(base, { mode: "local" }, { cookie })).status, 403, "not even from this computer with a guest cookie");
    assert.equal((await call(`${base}/api/sharing`)).data.mode, "lan");

    // ----------------------------------------- keep it for next time, only when asked
    const kept = (await share(base, { mode: "lan", remember: true })).data;
    assert.equal(kept.remembered, true);
    assert.equal((await config()).mode, "share");

    // ----------------------------------------- one click stops it
    const off = await share(base, { mode: "local", remember: true });
    assert.equal(off.data.mode, "local");
    assert.equal(off.data.url, null);
    await guest.pumping;
    assert.equal((await config()).mode, "local");
    assert.equal(await runMode(), "local");
    await assert.rejects(call(`${lan}/health`), /ECONNREFUSED|timed out/);
    assert.equal((await call(`${base}/api/boards/${board}`)).status, 200, "the owner carries on");
    await call(`${base}/api/boards/${board}/ops`, { method: "POST", body: { ops: { objects: { n_after: note("n_after", "still live") } } } });
    await owner.next((m) => m.type === "ops" && m.ops.objects?.n_after);

    // It can be shared again, and the invitation still works.
    assert.equal((await share(base, { mode: "lan" })).data.mode, "lan");
    assert.equal((await call(`${lan}/api/workspace`, { cookie })).status, 200);
    await share(base, { mode: "local" });
  }

  // ------------------------------------------- over the internet (stand-in cloudflared)
  const invite = (await call(`${base}/api/folders/${physics.id}/invitations`, { method: "POST", body: { name: "Robin" } })).data;
  const started = await share(base, { mode: "tunnel" });
  assert.ok([200, 202].includes(started.status));
  const tunnel = await finished(base);
  assert.equal(tunnel.error, null);
  assert.equal(tunnel.mode, "tunnel");
  assert.equal(tunnel.url, `https://${TUNNEL_HOST}`);
  // Without its own config, cloudflared would apply a named tunnel's from
  // ~/.cloudflared or /etc/cloudflared, and the quick link would answer 404.
  assert.match(await readFile(seenConfig, "utf8"), /\S/, "cloudflared gets a non-empty config of our own");
  assert.equal(await runMode(), "tunnel");
  assert.equal((await call(`${base}/health`)).data.tunnelUrl, `https://${TUNNEL_HOST}`);
  // What cloudflared forwards: a loopback connection carrying the public host.
  const viaTunnel = (path, options = {}) => call(`${base}${path}`, { ...options, headers: { host: TUNNEL_HOST, ...options.headers } });
  assert.equal((await viaTunnel("/api/workspace")).status, 403);
  const redeemed = await viaTunnel("/api/access", { method: "POST", body: { token: invite.token }, headers: { "x-forwarded-proto": "https", origin: `https://${TUNNEL_HOST}` } });
  assert.equal(redeemed.status, 200);
  assert.match(redeemed.headers["set-cookie"][0], /Secure/);
  const cookie = redeemed.headers["set-cookie"][0].split(";")[0];
  assert.equal((await viaTunnel(`/api/boards/${board}`, { cookie })).status, 200);
  assert.equal((await viaTunnel("/api/sharing", { cookie })).status, 403);
  assert.equal((await viaTunnel("/api/sharing", { cookie, method: "POST", body: { mode: "local" }, headers: APP })).status, 403);
  assert.equal((await share(base, { mode: "local" })).data.mode, "local");
  assert.equal((await viaTunnel("/api/workspace", { cookie })).status, 403, "the public address stops working");

  // ------------------------------------------- the link waits for its DNS name
  const answers = (...codes) => {
    const asked = [];
    return { asked, resolve4: async (name) => {
      asked.push(name);
      const code = codes[Math.min(asked.length, codes.length) - 1];
      if (code) throw Object.assign(new Error(code), { code });
      return ["192.0.2.1"];
    } };
  };
  const late = answers("ENOTFOUND", "ENOTFOUND", null);
  assert.equal(await waitForName(TUNNEL_HOST, { resolver: late, interval: 5 }), true);
  assert.equal(late.asked.length, 3, "a name that is not there yet is asked for again");
  const blocked = answers("ETIMEOUT");
  assert.equal(await waitForName(TUNNEL_HOST, { resolver: blocked, interval: 5 }), false);
  assert.equal(blocked.asked.length, 3, "a network that cannot be asked is given up on");
  assert.equal(await waitForName(TUNNEL_HOST, { resolver: answers("ENOTFOUND"), interval: 5, timeout: 30 }), false);
  assert.equal(await waitForName(TUNNEL_HOST, { resolver: answers("ENOTFOUND"), stopped: () => true }), false);

  // ------------------------------------------- cloudflared unavailable
  await writeFile(broken, "");
  await share(base, { mode: "tunnel" });
  const failed = await finished(base);
  assert.equal(failed.mode, "local");
  assert.match(failed.error, /Could not share over the internet.*failed to request quick Tunnel.*Install cloudflared.*winget install/s);
  await rm(broken);

  // ------------------------------------------- shutdown after all that switching
  await share(base, { mode: "tunnel" });
  assert.equal((await finished(base)).mode, "tunnel");
  const open = await openLive(`${base}/api/events?client=last`);
  const stopped = new Promise((done) => server.once("close", done));
  server.send("shut down");
  assert.equal((await open.pumping).code, 1001);
  assert.equal(await stopped, 0, "graceful shutdown, tunnel included");

  // ------------------------------------------- an address set by the operator stays put
  const pinned = await start("../server/index.mjs", { HOST: "127.0.0.1" });
  const fixed = (await call(`${pinned.base}/api/sharing`)).data;
  assert.equal(fixed.canControl, false);
  assert.match(fixed.reason, /HOST/);
  assert.equal((await share(pinned.base, { mode: "lan" })).status, 409);

  // ------------------------------------------- `quanta --tunnel`: stop from the dialog
  const cli = await start("../scripts/tunnel.mjs");
  const running = (await call(`${cli.base}/api/sharing`)).data;
  assert.equal(running.mode, "tunnel");
  assert.equal(running.canControl, true);
  assert.equal((await share(cli.base, { mode: "local" })).data.mode, "local");
  await new Promise((done) => setTimeout(done, 500));
  assert.equal((await call(`${cli.base}/health`)).data.tunnelUrl, null, "the server keeps running without the tunnel");
  assert.equal(cli.child.exitCode, null);

  console.log("PASS: folder and board, live LAN share and stop without restart, invited guest drawing together, owner-only CSRF-safe sharing, saved default, tunnel start/stop/failure, graceful shutdown");
} finally {
  await Promise.allSettled(streams.map((stream) => stream.close()));
  // The whole tree: tunnel stand-ins are children of the servers.
  for (const child of children) {
    if (child.exitCode !== null) continue;
    const closed = new Promise((done) => child.once("close", done));
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill(); }
    await closed;
  }
  const target = resolve(work);
  assert.ok(target.startsWith(resolve(tmpdir()) + sep) && basename(target).startsWith("quanta-sharing-test-"));
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
