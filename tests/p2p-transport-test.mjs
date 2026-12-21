import { readSignal } from "./contract/signal-envelope.mjs";
// Browser test of the P2P transport (client/src/p2p.js) against a stub relay:
// node tests/p2p-transport-test.mjs
// Prints SKIP and exits 0 when Playwright or Chromium cannot be found.
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { startRelay } from "./p2p-relay-stub.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const clientDir = join(root, "client");

// Same lookup as tests/bench.mjs, plus the MCP package folder some machines keep Playwright in.
function resolvePlaywright() {
  const candidates = [];
  for (const name of ["playwright", "playwright-core"]) {
    const local = join(root, "node_modules", name, "package.json");
    if (existsSync(local)) candidates.push(join(root, "node_modules", name));
  }
  const localAppData = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || "", "AppData", "Local");
  const npxRoots = [join(localAppData, "npm-cache", "_npx"), join(process.env.HOME || process.env.USERPROFILE || "", ".npm", "_npx")];
  for (const npxRoot of npxRoots) {
    if (!existsSync(npxRoot)) continue;
    let entries = [];
    try { entries = readdirSync(npxRoot); } catch { continue; }
    for (const entry of entries) {
      for (const name of ["playwright", "playwright-core"]) {
        const dir = join(npxRoot, entry, "node_modules", name);
        if (existsSync(join(dir, "package.json"))) candidates.push(dir);
      }
    }
  }
  candidates.push(join(homedir(), ".hermes", "mcp-packages", "node_modules", "playwright-core"));
  for (const dir of candidates) {
    if (!existsSync(join(dir, "package.json"))) continue;
    try {
      const require = createRequire(join(dir, "package.json"));
      const mod = require(dir);
      if (mod?.chromium) return { chromium: mod.chromium, path: dir };
    } catch { /* try next */ }
  }
  return null;
}

function chromiumExecutable(chromium) {
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch { /* fall back */ }
  // A Playwright whose own build is missing can still drive another downloaded Chromium.
  const cache = join(homedir(), ".cache", "ms-playwright");
  if (existsSync(cache)) {
    for (const build of readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse()) {
      for (const sub of ["chrome-linux64", "chrome-linux"]) {
        const path = join(cache, build, sub, "chrome");
        if (existsSync(path)) return path;
      }
    }
  }
  const paths = process.platform === "win32"
    ? [
        join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
        join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
        join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
      ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return paths.find((candidate) => candidate && existsSync(candidate)) ?? null;
}

function skip(reason) {
  console.log(`SKIP p2p transport test: ${reason}`);
  process.exit(0);
}

const resolved = resolvePlaywright();
if (!resolved) skip("Playwright not found in node_modules, the npx cache or ~/.hermes/mcp-packages");
const executablePath = chromiumExecutable(resolved.chromium);
if (!executablePath) skip("Chromium/Chrome executable not found");

// ---- Static server for client/ ----

const TYPES = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css", ".json": "application/json" };
const site = createServer(async (req, res) => {
  const path = new URL(req.url, "http://site").pathname;
  if (path === "/p2p-test.html") {
    res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>p2p</title>");
    return;
  }
  const file = normalize(join(clientDir, path));
  if (!file.startsWith(clientDir)) return res.writeHead(403).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${site.address().port}`;

let relay = await startRelay();
const relayPort = relay.port;
const results = [];
let browser;
const fakes = [];
let crowdRoom = "";

async function fake(roomId, id) {
  const socket = new WebSocket(`${relay.url}?room=${roomId}&peer=${id}`);
  await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  fakes.push(socket);
  return socket;
}

async function step(name, fn) {
  const started = Date.now();
  await fn();
  results.push(name);
  console.log(`PASS ${name} (${Date.now() - started} ms)`);
}

// Runs in each page: joins a room and records every event for the test to inspect.
async function enter(page, signalUrl, secret, peerId) {
  return page.evaluate(async ({ signalUrl, secret, peerId }) => {
    const { joinRoom } = await import("/src/p2p.js");
    const room = joinRoom({ signalUrl, secret, peerId, iceServers: [] });
    const log = { open: [], close: [], status: [], messages: [], errors: [] };
    room.on("peer:open", (id) => log.open.push(id));
    room.on("peer:close", (id) => log.close.push(id));
    room.on("status", (status) => log.status.push(status));
    room.on("message", ({ from, message }) => log.messages.push({ from, message }));
    room.on("error", (error) => log.errors.push(error));
    Object.assign(window, { room, log });
    await room.ready;
    return { self: room.self, id: room.id };
  }, { signalUrl, secret, peerId });
}

const waitFor = (page, fn, arg, timeout = 20_000) => page.waitForFunction(fn, arg, { timeout, polling: 100 });
const openTo = (page, ids) => waitFor(page, (ids) => ids.every((id) => window.room.peers.get(id)?.open && window.log.open.includes(id)), ids);

/** 1 MiB of varied text, with multibyte characters and surrogate pairs, the same in every page. */
function makeBig() {
  let text = "";
  for (let i = 0; text.length < 1024 * 1024; i += 1) text += String.fromCharCode(32 + ((i * 7919) % 90)) + (i % 997 === 0 ? 'ü"\\🎉\n' : "");
  return text;
}

function fromBase64url(text) {
  return Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

/** Derives the signaling key independently, from the contract alone. */
async function contractKey(secret) {
  const ikm = await webcrypto.subtle.importKey("raw", Buffer.from(secret, "utf8"), "HKDF", false, ["deriveKey"]);
  return webcrypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: Buffer.from("quanta-p2p"), info: Buffer.from("signal") },
    ikm, { name: "AES-GCM", length: 256 }, false, ["decrypt"],
  );
}

/** Every signal the relay carried is base64url AES-GCM under the contract key, nothing readable. */
async function assertCiphertextOnly(frames, secret) {
  const signals = frames.map((text) => JSON.parse(text)).filter((msg) => msg.type === "signal");
  assert.ok(signals.length >= 6, `expected signaling traffic, got ${signals.length}`);
  const key = await contractKey(secret);
  let descriptions = 0, candidates = 0;
  for (const msg of signals) {
    assert.deepEqual(Object.keys(msg).sort(), ["data", "to", "type"]);
    assert.match(msg.data, /^[A-Za-z0-9_-]+$/, "data is base64url, not JSON");
    // A random base64url string can contain "sdp" by chance, so look at everything but it.
    const visible = JSON.stringify({ ...msg, data: "" }).toLowerCase();
    assert.ok(!visible.includes("sdp") && !visible.includes("candidate"), visible);
    const bytes = fromBase64url(msg.data);
    const plain = await readSignal(secret, JSON.parse(Buffer.from(await webcrypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, key, bytes.subarray(12))).toString()));
    assert.equal(plain.to, msg.to);
    if (plain.description?.sdp) descriptions += 1;
    if (plain.candidates?.length) candidates += 1;
  }
  assert.ok(descriptions >= 4 && candidates >= 2, `decrypts to SDP (${descriptions}) and ICE (${candidates}) per the contract key`);
  assert.ok(!frames.join("").includes("a=fingerprint"), "no SDP in the clear");
}

try {
  console.log(`Playwright ${resolved.path}\nChromium ${executablePath}`);
  browser = await resolved.chromium.launch({
    executablePath,
    headless: true,
    // mDNS names for host candidates do not always resolve between headless pages.
    args: ["--disable-dev-shm-usage", "--disable-features=WebRtcHideLocalIpsWithMdns"],
  });
  const context = await browser.newContext();
  await context.addInitScript(`window.makeBig = ${makeBig.toString()};`);
  const pages = {};
  for (const name of ["a", "b", "c", "d", "e", "f"]) {
    pages[name] = await context.newPage();
    pages[name].on("pageerror", (error) => console.error(`[${name}] ${error.message}`));
    await pages[name].goto(`${base}/p2p-test.html`);
  }
  const { a, b, c, d } = pages;

  let secret, ids = {};
  await step("secret and roomId follow section 1", async () => {
    const made = await a.evaluate(async () => {
      const { newSecret, roomIdFor } = await import("/src/p2p.js");
      const secret = newSecret();
      return { secret, other: newSecret(), roomId: await roomIdFor(secret) };
    });
    secret = made.secret;
    assert.match(secret, /^[A-Za-z0-9_-]{22}$/);
    assert.notEqual(secret, made.other);
    const expected = createHash("sha256").update("quanta-room:" + secret).digest("base64url");
    assert.equal(made.roomId, expected);
    assert.equal(expected.length, 43);
  });

  await step("three pages mesh: everyone reaches peer:open with everyone", async () => {
    for (const [name, page] of Object.entries({ a, b, c })) ids[name] = (await enter(page, relay.url, secret)).self;
    for (const id of Object.values(ids)) assert.match(id, /^[A-Za-z0-9_-]{4,64}$/);
    assert.equal(new Set(Object.values(ids)).size, 3, "a fresh peerId per join");
    await openTo(a, [ids.b, ids.c]);
    await openTo(b, [ids.a, ids.c]);
    await openTo(c, [ids.a, ids.b]);
    for (const page of [a, b, c]) assert.equal(await page.evaluate(() => window.room.status), "online");
  });

  await step("broadcast reaches every peer; directed send reaches only its target", async () => {
    assert.equal(await a.evaluate(() => window.room.send(null, { kind: "all", n: 1 })), true);
    assert.equal(await a.evaluate((to) => window.room.send(to, { kind: "direct" }), ids.b), true);
    assert.equal(await a.evaluate(() => window.room.send(null, { kind: "after" })), true);
    const arrived = (page) => waitFor(page, (from) => window.log.messages.some((m) => m.from === from && m.message.kind === "after"), ids.a);
    await arrived(b);
    await arrived(c);
    const kinds = async (page) => page.evaluate(() => window.log.messages.map((m) => m.message.kind));
    assert.deepEqual(await kinds(b), ["all", "direct", "after"]);
    assert.deepEqual(await kinds(c), ["all", "after"], "the channel is ordered, so a directed message to c would be here by now");
    assert.equal(await a.evaluate(() => window.room.send("nobody", { kind: "x" })), false);
  });

  await step("a 1 MiB message arrives intact (chunked)", async () => {
    const sent = await a.evaluate((to) => {
      const big = window.makeBig();
      const ok = window.room.send(to, { kind: "big", big });
      return { ok, buffered: window.room.bufferedAmount(to), length: big.length };
    }, ids.b);
    assert.equal(sent.ok, true);
    assert.ok(sent.buffered > 0, "the frames are queued or buffered right after send");
    await waitFor(b, () => window.log.messages.some((m) => m.message.kind === "big"), null, 30_000);
    const check = await b.evaluate(() => {
      const got = window.log.messages.find((m) => m.message.kind === "big").message.big;
      return { same: got === window.makeBig(), length: got.length };
    });
    assert.equal(check.length, sent.length);
    assert.equal(check.same, true);
    await waitFor(a, () => window.room.bufferedAmount() === 0);
  });

  await step("the relay only ever saw ciphertext", async () => {
    await assertCiphertextOnly(relay.frames, secret);
  });

  await step("one page leaving fires peer:close on the others", async () => {
    await c.evaluate(() => window.room.leave());
    assert.equal(await c.evaluate(() => window.room.status), "offline");
    for (const page of [a, b]) await waitFor(page, (id) => window.log.close.includes(id) && !window.room.peers.has(id), ids.c);
  });

  await step("killing and restarting the relay reconnects signaling; a new peer still meshes", async () => {
    await relay.close();
    for (const page of [a, b]) await waitFor(page, () => window.room.status !== "online");
    // The mesh does not need the relay once it is up.
    await a.evaluate((to) => window.room.send(to, { kind: "while-down" }), ids.b);
    await waitFor(b, () => window.log.messages.some((m) => m.message.kind === "while-down"));
    relay = await startRelay({ port: relayPort });
    for (const page of [a, b]) await waitFor(page, () => window.room.status === "online", null, 30_000);
    for (const page of [a, b]) {
      const statuses = await page.evaluate(() => window.log.status);
      assert.ok(statuses.includes("offline") && statuses.at(-1) === "online", statuses.join(","));
    }
    assert.equal(await a.evaluate((id) => window.log.close.includes(id), ids.b), false, "a and b stayed connected");
    ids.d = (await enter(d, relay.url, secret)).self;
    await openTo(d, [ids.a, ids.b]);
    await openTo(a, [ids.b, ids.d]);
    await openTo(b, [ids.a, ids.d]);
    await d.evaluate(() => window.room.send(null, { kind: "from-d" }));
    for (const page of [a, b]) await waitFor(page, (from) => window.log.messages.some((m) => m.from === from && m.message.kind === "from-d"), ids.d);
    await assertCiphertextOnly(relay.frames, secret); // the new relay too
  });

  await step("a joiner meshing with 15 silent peers stays under the relay rate limit", async () => {
    const crowd = await a.evaluate(async () => (await import("/src/p2p.js")).newSecret());
    crowdRoom = createHash("sha256").update("quanta-room:" + crowd).digest("base64url");
    const roomId = crowdRoom;
    for (let i = 0; i < 15; i += 1) {
      // Half sort below the joiner's id and half above, so both polite and impolite links form.
      const id = (i % 2 ? "zz" : "00") + `fake${i}`;
      await fake(roomId, id);
    }
    const before = relay.stats.rateLimited;
    const { self } = await enter(pages.e, relay.url, crowd);
    await waitFor(pages.e, () => window.room.status === "online" && window.room.peers.size === 15);
    await pages.e.waitForTimeout(3000); // offers and candidate batches go out
    assert.equal(relay.stats.rateLimited, before, "no signal was rate-limited");
    const sent = relay.frames.filter((text) => text.includes('"signal"')).length;
    assert.ok(sent >= 15, `the joiner signalled every peer (${sent} frames)`);
    assert.ok(relay.stats.maxPerSecond <= 50, `peak ${relay.stats.maxPerSecond}/s`);
    // That room now holds 16: the next joiner is refused and does not retry.
    const full = await enter(pages.f, relay.url, crowd);
    await waitFor(pages.f, () => window.log.errors.some((e) => e.code === "room-full") && window.room.status === "offline");
    await pages.f.waitForTimeout(2000);
    assert.equal(relay.stats.attempts.get(full.self), 1, "no reconnect after room-full");
    assert.equal(await pages.f.evaluate(() => window.room.status), "offline");
    assert.ok(self);
  });

  await step("a connection replaced by the same peerId (4000) does not reconnect", async () => {
    const { self, id } = await enter(pages.f, relay.url, secret, "same-peer-id");
    assert.equal(self, "same-peer-id");
    await waitFor(pages.f, () => window.room.status === "online");
    const usurper = new WebSocket(`${relay.url}?room=${id}&peer=same-peer-id`);
    fakes.push(usurper);
    await new Promise((resolve, reject) => { usurper.once("open", resolve); usurper.once("error", reject); });
    await waitFor(pages.f, () => window.room.status === "offline");
    await pages.f.waitForTimeout(2000);
    assert.equal(relay.stats.attempts.get("same-peer-id"), 2, "the page did not try again");
  });

  await step("after a relay restart, half-open links are reconciled against welcome", async () => {
    const e = pages.e;
    assert.equal(await e.evaluate(() => [...window.room.peers.values()].filter((p) => p.open).length), 0);
    await relay.close();
    await waitFor(e, () => window.room.status !== "online");
    relay = await startRelay({ port: relayPort });
    // Three of the fifteen are back before the page reconnects (its backoff is at least 0.5 s).
    const back = ["00fake0", "zzfake1", "00fake2"];
    for (const id of back) await fake(crowdRoom, id);
    await waitFor(e, () => window.room.status === "online", null, 30_000);
    await waitFor(e, (back) => window.room.peers.size === back.length && back.every((id) => window.room.peers.has(id)), back);
    assert.deepEqual(await e.evaluate(() => window.log.close), [], "no peer:close for peers that never opened");
    for (const page of [a, b, d]) await waitFor(page, () => window.room.status === "online", null, 30_000);
  });

  console.log(`\n${results.length} checks passed`);
} catch (error) {
  console.error(`FAIL ${error.stack ?? error}`);
  process.exitCode = 1;
} finally {
  for (const socket of fakes) socket.terminate();
  await browser?.close().catch(() => {});
  await relay.close().catch(() => {});
  await new Promise((resolve) => site.close(resolve));
}
