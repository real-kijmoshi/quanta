// Black-box harness for the P2P beta, built only on docs/P2P_PROTOCOL.md
// (sections 1-6, and the section 7 amendments from commit e3380c2).
// It serves the built site, runs a signaling relay, and opens isolated browser
// contexts ("devices"). Each device reaches the relay through its own TCP proxy
// and reaches the other devices through UDP forwarders, so the harness can cut
// one device off for real: Playwright's setOffline() does not stop WebRTC.
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { createReadStream, existsSync, readdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { createConnection, createServer as createTcpServer } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { WebSocketServer } from "ws";

export const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const siteDir = join(root, "dist", "site");
export const HOOKS = ["status", "peers", "boardId", "roomId", "board", "addObject", "updateObject", "removeObjects", "addStroke", "inviteLink", "flush"];
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reject if `promise` takes longer than `ms`. Nothing here may wait forever. */
export function withTimeout(promise, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${(ms / 1000).toFixed(1)}s: ${what}`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/**
 * Poll `check` until it returns true. Any other return value, or a thrown
 * error, is kept as the reason and reported when time runs out.
 */
export async function waitFor(check, { timeout = 10000, interval = 100, what }) {
  const deadline = Date.now() + timeout;
  let reason = "";
  for (;;) {
    try {
      const result = await withTimeout(Promise.resolve(check()), Math.max(1000, deadline - Date.now()), what);
      if (result === true) return;
      reason = result || "";
    } catch (error) {
      reason = error.message;
    }
    if (Date.now() >= deadline) throw new Error(`timed out after ${(timeout / 1000).toFixed(0)}s waiting for ${what}${reason ? `: ${reason}` : ""}`);
    await sleep(interval);
  }
}

// ---------------------------------------------------------------- browser

export function resolvePlaywright() {
  const candidates = [];
  if (process.env.QUANTA_PLAYWRIGHT) candidates.push(process.env.QUANTA_PLAYWRIGHT);
  for (const name of ["playwright", "playwright-core"]) candidates.push(join(root, "node_modules", name));
  const localAppData = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || "", "AppData", "Local");
  for (const npxRoot of [join(localAppData, "npm-cache", "_npx"), join(homedir(), ".npm", "_npx")]) {
    let entries = [];
    try { entries = readdirSync(npxRoot); } catch { continue; }
    for (const entry of entries) {
      for (const name of ["playwright", "playwright-core"]) candidates.push(join(npxRoot, entry, "node_modules", name));
    }
  }
  candidates.push("/home/t3dev/.hermes/mcp-packages/node_modules/playwright-core");
  for (const dir of candidates) {
    if (!existsSync(join(dir, "package.json"))) continue;
    try {
      const mod = createRequire(join(dir, "package.json"))(dir);
      if (mod?.chromium) return { chromium: mod.chromium, path: dir };
    } catch { /* try the next one */ }
  }
  return null;
}

export function chromiumExecutable(chromium) {
  if (process.env.QUANTA_CHROMIUM) return process.env.QUANTA_CHROMIUM;
  try {
    const bundled = chromium.executablePath();
    if (bundled && existsSync(bundled)) return bundled;
  } catch { /* look elsewhere */ }
  // The cached Chromium may be a different revision than this Playwright expects.
  const cache = join(homedir(), ".cache", "ms-playwright");
  if (existsSync(cache)) {
    const builds = readdirSync(cache)
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    for (const build of builds) {
      for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
        const path = join(cache, build, sub);
        if (existsSync(path)) return path;
      }
    }
  }
  const system = process.platform === "win32"
    ? [join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe")]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return system.find((path) => existsSync(path)) ?? null;
}

export async function launchBrowser({ headed = false } = {}) {
  const resolved = resolvePlaywright();
  if (!resolved) throw new Error("Playwright not found (set QUANTA_PLAYWRIGHT to a playwright-core directory)");
  const executablePath = chromiumExecutable(resolved.chromium);
  if (!executablePath) throw new Error("Chromium not found (set QUANTA_CHROMIUM to its executable)");
  return withTimeout(resolved.chromium.launch({
    executablePath,
    headless: !headed,
    args: [
      // Host candidates must be real addresses so they can be forwarded. A page
      // whose HTML was rewritten by a route counts as non-local, so it could not
      // otherwise reach the relay on 127.0.0.1.
      "--disable-features=WebRtcHideLocalIpsWithMdns,LocalNetworkAccessChecks",
      "--disable-dev-shm-usage",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
    ],
  }), 30000, "launching Chromium");
}

// ----------------------------------------------------------- static site

/** `test: true` is the build with the section 6 hooks (contract 7.5). */
export function buildSite({ test = false } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.QUANTA_P2P_TEST;
    if (test) env.QUANTA_P2P_TEST = "1";
    const child = spawn(process.execPath, [join(root, "scripts", "build-site.mjs")], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    child.stdout.on("data", (chunk) => { log += chunk; });
    child.stderr.on("data", (chunk) => { log += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(log);
      else reject(new Error(`node scripts/build-site.mjs failed (${code}): ${log.slice(-800)}`));
    });
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8", ".xml": "application/xml", ".webmanifest": "application/manifest+json",
};

const listen = (server, port = 0, host = "127.0.0.1") => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, host, () => resolve(server.address().port));
});

/** A plain static host, like GitHub Pages: files only, no API. */
export async function startStaticServer(dir = siteDir) {
  const requests = [];
  const server = createHttpServer(async (request, response) => {
    requests.push(request.url);
    const fail = (status) => response.writeHead(status, { "content-type": "text/plain" }).end(String(status));
    if (request.method !== "GET" && request.method !== "HEAD") return fail(405);
    let path;
    try { path = decodeURIComponent(request.url.split("?")[0]); } catch { return fail(400); }
    let file = normalize(join(dir, path));
    if (file !== dir && !file.startsWith(dir + sep)) return fail(403);
    try {
      let info = await stat(file);
      if (info.isDirectory()) {
        if (!path.endsWith("/")) return response.writeHead(301, { location: `${path}/` }).end();
        file = join(file, "index.html");
        info = await stat(file);
      }
      response.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "content-length": info.size });
      if (request.method === "HEAD") return response.end();
      createReadStream(file).on("error", () => response.destroy()).pipe(response);
    } catch {
      fail(404);
    }
  });
  const port = await listen(server);
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

// ------------------------------------------------------------------ relay

/** Minimal relay for section 2 of the contract, used while signal/server.mjs is missing. */
export async function createSignalStub({ port = 0, host = "127.0.0.1" } = {}) {
  const rooms = new Map(); // roomId -> Map(peerId -> socket)
  const server = createHttpServer((request, response) => {
    if (request.url === "/health") {
      const peers = [...rooms.values()].reduce((sum, room) => sum + room.size, 0);
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, rooms: rooms.size, peers }));
    }
    response.writeHead(404).end();
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const send = (socket, message) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(message));

  server.on("upgrade", (request, raw, head) => {
    const url = new URL(request.url, "http://relay");
    const roomId = url.searchParams.get("room") ?? "";
    const peerId = url.searchParams.get("peer") ?? "";
    raw.on("error", () => {});
    if (url.pathname !== "/signal" || !/^[A-Za-z0-9_-]{16,64}$/.test(roomId) || !/^[A-Za-z0-9_-]{4,64}$/.test(peerId)) {
      return raw.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    }
    // 7.1: a peerId already in the room is refused; the old connection stays.
    if (rooms.get(roomId)?.has(peerId)) {
      return raw.end("HTTP/1.1 409 Conflict\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    }
    sockets.handleUpgrade(request, raw, head, (socket) => admit(socket, roomId, peerId));
  });

  function admit(socket, roomId, peerId) {
    socket.on("error", () => {});
    let room = rooms.get(roomId);
    if (!room) rooms.set(roomId, (room = new Map()));
    if (room.size >= 16) {
      send(socket, { type: "error", code: "room-full" });
      return socket.close(4001);
    }
    room.set(peerId, socket);
    send(socket, { type: "welcome", peers: [...room.keys()].filter((id) => id !== peerId) });
    for (const [id, other] of room) if (id !== peerId) send(other, { type: "join", peer: peerId });

    let tokens = 100, last = Date.now(), over = 0;
    socket.missed = 0;
    socket.on("pong", () => { socket.missed = 0; });
    socket.on("message", (data) => {
      const now = Date.now();
      tokens = Math.min(100, tokens + ((now - last) / 1000) * 50);
      last = now;
      if (tokens < 1) {
        send(socket, { type: "error", code: "rate-limited" });
        if (++over > 100) socket.close(4008);
        return;
      }
      tokens -= 1;
      if (data.length > 64 * 1024) {
        send(socket, { type: "error", code: "too-large" });
        return socket.close(1009);
      }
      let message;
      try { message = JSON.parse(data); } catch { message = null; }
      if (message?.type === "ping") return send(socket, { type: "pong" });
      if (message?.type !== "signal" || typeof message.to !== "string" || typeof message.data !== "string") {
        return send(socket, { type: "error", code: "bad-message" });
      }
      const target = room.get(message.to);
      if (!target || message.to === peerId) return send(socket, { type: "error", code: "unknown-peer" });
      send(target, { type: "signal", from: peerId, data: message.data });
    });
    socket.on("close", () => {
      room.delete(peerId);
      for (const other of room.values()) send(other, { type: "leave", peer: peerId });
      if (!room.size && rooms.get(roomId) === room) rooms.delete(roomId);
    });
  }

  const heartbeat = setInterval(() => {
    for (const socket of sockets.clients) {
      if (socket.missed >= 2) socket.terminate();
      else { socket.missed = (socket.missed ?? 0) + 1; socket.ping(); }
    }
  }, 30000);
  await listen(server, port, host);
  return {
    server,
    address: () => server.address(),
    close: () => new Promise((resolve) => {
      clearInterval(heartbeat);
      for (const socket of sockets.clients) socket.terminate();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

/** signal/server.mjs when it exists (a broken one must fail), else the stub. */
export async function loadRelay() {
  const file = join(root, "../relay", "server.mjs");
  if (!existsSync(file)) return { name: "harness stub", create: createSignalStub };
  const module = await import(pathToFileURL(file).href);
  if (typeof module.createSignalServer !== "function") throw new Error("signal/server.mjs does not export createSignalServer({port, host})");
  return { name: "signal/server.mjs", create: module.createSignalServer };
}

export async function startRelay(create) {
  const relay = await withTimeout(Promise.resolve(create({ port: 0, host: "127.0.0.1" })), 10000, "starting the relay");
  if (relay.server && !relay.server.listening) {
    await withTimeout(new Promise((resolve) => relay.server.once("listening", resolve)), 10000, "relay listening");
  }
  const port = (relay.address?.() ?? relay.server?.address())?.port;
  if (!port) throw new Error("createSignalServer(): address() did not return a port");
  return { port, close: () => withTimeout(Promise.resolve(relay.close()), 5000, "closing the relay") };
}

// -------------------------------------------------------------- partition

/** One per device: carries its WebSocket to the relay and can cut it. */
export async function createTcpProxy(targetPort) {
  const sockets = new Set();
  let blocked = false;
  const server = createTcpServer((client) => {
    client.on("error", () => {});
    if (blocked) return client.destroy();
    const port = targetPort();
    if (!port) return client.destroy(); // relay is down
    const upstream = createConnection({ port, host: "127.0.0.1" });
    upstream.on("error", () => client.destroy());
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      sockets.add(from);
      from.on("close", () => { sockets.delete(from); to.destroy(); });
    }
    client.pipe(upstream).pipe(client);
  });
  const port = await listen(server);
  const drop = () => { for (const socket of sockets) socket.destroy(); };
  return {
    port,
    server,
    drop,
    block() { blocked = true; drop(); },
    unblock() { blocked = false; },
    close: () => new Promise((resolve) => { drop(); server.close(() => resolve()); }),
  };
}

const CANDIDATE = /^((?:a=)?candidate:\S+ \d+ )(\S+)( \d+ )(\S+) (\d+) (typ .*)$/;

/**
 * UDP forwarders between devices. A device only ever learns a forwarder's
 * address for a remote candidate, so dropping datagrams there partitions it.
 */
export function createUdpFabric() {
  const forwarders = new Map(); // "viewer|ip:port" -> {front}
  const owners = new Map(); // real "ip:port" -> device
  const blocked = new Set();
  const sockets = new Set();
  const local = new Set(Object.values(networkInterfaces()).flat().map((item) => item.address));
  const stats = { forwarded: 0, dropped: 0 };

  function udp() {
    const socket = createSocket("udp4");
    sockets.add(socket);
    socket.on("error", () => {});
    return socket;
  }

  function forwarder(viewer, ip, port) {
    const target = `${ip}:${port}`;
    const key = `${viewer}|${target}`;
    if (!forwarders.has(key)) {
      forwarders.set(key, new Promise((resolve, reject) => {
        const front = udp();
        const backs = new Map(); // the viewer's socket -> our socket facing the target
        const pass = () => {
          const open = !blocked.has(viewer) && !blocked.has(owners.get(target));
          stats[open ? "forwarded" : "dropped"] += 1;
          return open;
        };
        front.on("message", (data, source) => {
          if (!local.has(source.address)) return; // never forward for outsiders
          const from = `${source.address}:${source.port}`;
          owners.set(from, viewer);
          let back = backs.get(from);
          if (!back) {
            backs.set(from, (back = udp()));
            back.on("message", (reply, sender) => {
              if (sender.address === ip && sender.port === port && pass()) front.send(reply, source.port, source.address);
            });
            back.bind(0, ip);
          }
          if (pass()) back.send(data, port, ip);
        });
        front.once("error", reject);
        front.bind(0, ip, () => resolve({ port: front.address().port }));
      }));
    }
    return forwarders.get(key);
  }

  async function line(viewer, text) {
    const match = CANDIDATE.exec(text);
    if (!match) return text;
    const [, head, protocol, priority, ip, port, tail] = match;
    // TCP and IPv6 paths cannot be forwarded here, so they are not offered.
    if (protocol.toLowerCase() !== "udp" || ip.includes(":")) return null;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error(`cannot forward ICE candidate address ${ip}`);
    const through = await forwarder(viewer, ip, Number(port));
    return `${head}${protocol}${priority}${ip} ${through.port} ${tail}`;
  }

  return {
    stats,
    /** Rewrite one candidate line or a whole SDP as `viewer` is about to see it. */
    async rewrite(viewer, text) {
      if (!text.includes("\n")) return line(viewer, text);
      const lines = [];
      for (const item of text.split(/\r?\n/)) {
        const next = item.startsWith("a=candidate:") ? await line(viewer, item) : item;
        if (next !== null) lines.push(next);
      }
      return lines.join("\r\n");
    },
    /** A device's own candidate, so traffic towards it can be cut too. */
    own(device, text) {
      const match = CANDIDATE.exec(text);
      if (match) owners.set(`${match[4]}:${match[5]}`, device);
    },
    block: (device) => blocked.add(device),
    unblock: (device) => blocked.delete(device),
    close() {
      for (const socket of sockets) { try { socket.close(); } catch { /* already closed */ } }
    },
  };
}

// Runs in every page before the app. It only wraps browser APIs.
function pageInstrumentation({ name }) {
  try {
    if (!localStorage.getItem("quanta:identity")) {
      localStorage.setItem("quanta:identity", JSON.stringify({ name, color: "#5a67eb" }));
      localStorage.setItem("quanta:identity:named", "true");
      // No demo boards: a new device starts with nothing of its own to sync.
      localStorage.setItem("quanta:demo:seeded", "1000000000");
    }
  } catch { /* about:blank */ }

  const Native = globalThis.RTCPeerConnection;
  if (!Native) return;
  const channels = [];
  class HarnessPeerConnection extends Native {
    #tail = Promise.resolve();
    #busy = 0;
    constructor(config = {}, ...rest) {
      super({ ...config, iceServers: [] }, ...rest);
      this.addEventListener("icecandidate", (event) => {
        if (event.candidate?.candidate) globalThis.__harnessOwn(event.candidate.candidate);
      });
      this.addEventListener("datachannel", (event) => channels.push(event.channel));
    }
    setConfiguration(config) { return super.setConfiguration({ ...config, iceServers: [] }); }
    createDataChannel(...args) {
      const channel = super.createDataChannel(...args);
      channels.push(channel);
      return channel;
    }
    // Rewriting is asynchronous; keep the caller's order of operations.
    #queue(task) {
      this.#busy += 1;
      const run = this.#tail.then(task);
      this.#tail = run.catch(() => {}).then(() => { this.#busy -= 1; });
      return run;
    }
    setRemoteDescription(description) {
      if (!this.#busy && !description?.sdp?.includes("a=candidate:")) return super.setRemoteDescription(description);
      const { type, sdp } = description;
      return this.#queue(async () => super.setRemoteDescription({ type, sdp: sdp && await globalThis.__harnessRewrite(sdp) }));
    }
    addIceCandidate(candidate) {
      if (!candidate?.candidate) return this.#busy ? this.#queue(async () => super.addIceCandidate(candidate)) : super.addIceCandidate(candidate);
      const { sdpMid, sdpMLineIndex, usernameFragment } = candidate;
      const text = candidate.candidate;
      return this.#queue(async () => {
        const next = await globalThis.__harnessRewrite(text);
        if (next !== null) await super.addIceCandidate({ candidate: next, sdpMid, sdpMLineIndex, usernameFragment });
      });
    }
  }
  globalThis.RTCPeerConnection = HarnessPeerConnection;
  globalThis.__harness = {
    /** Put raw data on every open board channel, as a hostile peer would. */
    inject(data) {
      const open = channels.filter((channel) => channel.label === "quanta" && channel.readyState === "open");
      for (const channel of open) channel.send(data);
      return open.length;
    },
  };
}

// ------------------------------------------------------------------ world

class Peer {
  constructor(world, name) {
    this.world = world;
    this.name = name;
    this.errors = [];
    this.sent = []; // WebSocket URLs and frames this device sent
    this.page = null;
  }

  async start() {
    const { world, name } = this;
    this.proxy = await createTcpProxy(() => world.relayPort);
    // Service workers would serve pages past the routes below; a CSP written for
    // real relays must not block the local one.
    const options = { viewport: { width: 1000, height: 700 }, serviceWorkers: "block", bypassCSP: true };
    this.context = await withTimeout(world.browser.newContext(options), 15000, "new browser context");
    this.context.setDefaultTimeout(15000);
    await this.context.route(/^https?:\/\/(?!127\.0\.0\.1|localhost)/, (route) => route.abort());
    // The relay is deployment configuration (5.6, <meta name="quanta-signal">).
    // A ?signal= in a link would wait for the person's approval (7.5).
    await this.context.route(`${world.site.origin}/app/**`, async (route) => {
      if (route.request().resourceType() !== "document") return route.fallback();
      const response = await route.fetch();
      const meta = `<meta name="quanta-signal" content="${this.signalUrl}"><meta name="quanta-ice" content="[]">`;
      const body = (await response.text())
        .replace(/<meta\s+name=["']quanta-(signal|ice)["'][^>]*>/g, "")
        .replace("<head>", `<head>\n  ${meta}`);
      await route.fulfill({ response, body });
    });
    await this.context.exposeFunction("__harnessRewrite", (text) => world.fabric.rewrite(name, text));
    await this.context.exposeFunction("__harnessOwn", (text) => world.fabric.own(name, text));
    await this.context.addInitScript(pageInstrumentation, { name });
    return this;
  }

  get signalUrl() { return `ws://127.0.0.1:${this.proxy.port}/signal`; }

  /** The app URL for this device; an invite link keeps its fragment. */
  url({ link, boardId, query = {} } = {}) {
    const url = new URL("/app/", this.world.site.origin);
    url.searchParams.set("p2ptest", "1");
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    if (boardId) url.searchParams.set("board", boardId);
    if (link) url.hash = new URL(link).hash;
    return url.href;
  }

  async open({ link, boardId, query, hooks = true } = {}) {
    const page = (this.page = await withTimeout(this.context.newPage(), 15000, "new page"));
    page.on("pageerror", (error) => this.errors.push(`uncaught: ${error.stack ?? error.message}`));
    // Outside hosts (fonts) are blocked on purpose; their load errors are noise.
    page.on("console", (message) => {
      const from = message.location().url;
      if (message.type() === "error" && (!from || from.startsWith(this.world.site.origin))) this.errors.push(`console: ${message.text()}`);
    });
    page.on("websocket", (socket) => {
      this.sent.push(socket.url());
      socket.on("framesent", ({ payload }) => this.sent.push(String(payload)));
    });
    await page.goto(this.url({ link, boardId, query }), { waitUntil: "load", timeout: 15000 });
    if (hooks) await this.waitForHooks();
    return this;
  }

  async reload({ hooks = true } = {}) {
    await this.page.reload({ waitUntil: "load", timeout: 15000 });
    if (hooks) await this.waitForHooks();
  }

  async closePage() {
    await withTimeout(this.page.close(), 10000, `closing ${this.name}'s page`);
    this.page = null;
  }

  /** Run a function in the page, with a time limit. */
  run(fn, arg, timeout = 10000, what = "page script") {
    if (!this.page) return Promise.reject(new Error(`${this.name} has no open page`));
    return withTimeout(this.page.evaluate(fn, arg), timeout, `${this.name}: ${what}`);
  }

  async waitForHooks(timeout = 10000) {
    let missing = null;
    try {
      await waitFor(async () => {
        missing = await this.run((names) => {
          const hooks = globalThis.__quantaP2P;
          return hooks ? names.filter((name) => typeof hooks[name] !== "function") : null;
        }, HOOKS);
        return missing !== null && missing.length === 0;
      }, { timeout, what: "test hooks" });
    } catch {
      const problem = missing === null ? "globalThis.__quantaP2P is not defined" : `__quantaP2P lacks: ${missing.join(", ")}`;
      throw new Error(`${this.name}: ${problem} ${timeout / 1000}s after loading /app/?p2ptest=1 (contract section 6)${this.lastErrors()}`);
    }
  }

  lastErrors() {
    return this.errors.length ? ` [page errors: ${[...new Set(this.errors)].slice(-3).join(" | ").slice(0, 600)}]` : "";
  }

  hook(method, ...args) {
    return this.run(async ([method, args]) => {
      const hooks = globalThis.__quantaP2P;
      if (typeof hooks?.[method] !== "function") throw new Error(`__quantaP2P.${method} is not defined (contract section 6)`);
      let value = await hooks[method](...args);
      // The contract leaves the shape of peers() open: accept a list, Map or object.
      if (method === "peers") {
        const entries = value instanceof Map ? [...value] : Array.isArray(value) ? value.map((item) => (typeof item === "string" ? [item, {}] : [item?.id, item])) : Object.entries(value ?? {});
        value = entries.map(([id, info]) => ({ id, name: info?.name ?? null, open: info?.open !== false && info?.ready !== false }));
      } else if (/^(addObject|updateObject|addStroke)$/.test(method)) {
        value = null; // the return value is not part of the contract
      }
      return value ?? null;
    }, [method, args], 10000, `__quantaP2P.${method}()`);
  }

  status() { return this.hook("status"); }
  peers() { return this.hook("peers"); }
  board() { return this.hook("board"); }
  boardId() { return this.hook("boardId"); }
  roomId() { return this.hook("roomId"); }
  inviteLink() { return this.hook("inviteLink"); }
  flush() { return this.hook("flush"); }
  addObject(input) { return this.hook("addObject", input); }
  updateObject(id, patch) { return this.hook("updateObject", id, patch); }
  removeObjects(ids) { return this.hook("removeObjects", ids); }
  addStroke(stroke) { return this.hook("addStroke", stroke); }

  /** One line about this device, for failure messages. */
  async describe() {
    const read = async (method) => {
      try { return await this.hook(method); } catch { return "?"; }
    };
    const peers = await read("peers");
    return `${this.name}: status=${await read("status")} peers=${Array.isArray(peers) ? peers.length : peers} boardId=${await read("boardId")}${this.lastErrors()}`;
  }

  /**
   * Answer what a guest may be asked: their name, "join this board?", or how to
   * handle a board they already have (always as a separate copy, never merge).
   */
  answerPrompts() {
    return this.run((name) => {
      for (const dialog of document.querySelectorAll("dialog[open]")) {
        const buttons = [...dialog.querySelectorAll("button:not(.panel-close)")].filter((button) => !button.disabled);
        const input = dialog.querySelector("input:not([type]), input[type=text]");
        if (input && /your name|name yourself|call you/i.test(dialog.textContent)) {
          input.value = name;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          (dialog.querySelector("button[type=submit], button.primary") ?? buttons.at(-1))?.click();
          return true;
        }
        const says = (pattern) => buttons.find((button) => pattern.test(button.textContent.trim()));
        const choice = says(/separate|keep both|new copy|a copy|as copy/i) ?? says(/^join\b/i);
        if (choice) {
          choice.click();
          return true;
        }
      }
      return false;
    }, this.name);
  }

  /**
   * Wait for the shared board. It is recognised by the `marks` (ids) it holds:
   * a guest's local board id may differ from the one in the link (7.5).
   */
  async waitForBoard({ boardId, marks = [] }, timeout = 20000) {
    try {
      await waitFor(async () => {
        await this.answerPrompts();
        const board = await this.board();
        if (!board) return "board() is null";
        const has = marks.length ? marks.every((id) => board.objects?.[id] ?? board.strokes?.[id]) : board.id === boardId;
        return has || `board() is board ${board.id} without ${marks.join(", ") || boardId}`;
      }, { timeout, what: `${this.name} to show the shared board` });
    } catch (error) {
      throw new Error(`${error.message} (${await this.describe()})`);
    }
  }

  /** Wait until this device sees exactly these others in peers(). */
  async waitForPeers(others, timeout = 20000) {
    const expected = others.filter((other) => other !== this);
    const names = new Set([...this.world.peers].map((peer) => peer.name));
    try {
      await waitFor(async () => {
        await this.answerPrompts();
        const list = (await this.peers()).filter((entry) => entry.open);
        // Use names when the app reports them, else only the count.
        const named = list.filter((entry) => names.has(entry.name) && entry.name !== this.name);
        const ok = named.length
          ? named.length === expected.length && expected.every((peer) => named.some((entry) => entry.name === peer.name))
          : list.length === expected.length;
        return ok || `peers() is [${list.map((entry) => entry.name ?? entry.id).join(", ")}]`;
      }, { timeout, what: `${this.name} to see [${expected.map((peer) => peer.name).join(", ")}]` });
    } catch (error) {
      throw new Error(`${error.message} (${await this.describe()})`);
    }
  }

  /** Cut this device from the relay and from every other device. */
  isolate() {
    this.proxy.block();
    this.world.fabric.block(this.name);
  }

  heal() {
    this.proxy.unblock();
    this.world.fabric.unblock(this.name);
  }

  async goOffline() {
    this.isolate();
    await this.context.setOffline(true);
  }

  async goOnline() {
    this.heal();
    await this.context.setOffline(false);
  }

  async stop() {
    this.page = null;
    if (this.context) await withTimeout(this.context.close(), 10000, "closing a context").catch(() => {});
    await this.proxy?.close();
  }
}

/** Everything one scenario needs, torn down together. */
export async function createWorld({ browser, createRelay, dir = siteDir }) {
  const world = { browser, peers: new Set(), relay: null, fabric: createUdpFabric(), closed: false };
  Object.defineProperty(world, "relayPort", { get: () => world.relay?.port });
  world.site = await startStaticServer(dir);
  world.relay = await startRelay(createRelay);

  world.newPeer = async (name) => {
    if (world.closed) throw new Error("scenario already ended");
    const peer = new Peer(world, name);
    world.peers.add(peer);
    await peer.start();
    return peer;
  };
  world.openPeer = async (name, options) => (await world.newPeer(name)).open(options);
  world.stopRelay = async () => {
    const { relay } = world;
    world.relay = null; // new connections are refused from here on
    for (const peer of world.peers) peer.proxy.drop();
    await relay?.close();
  };
  world.restartRelay = async () => { world.relay = await startRelay(createRelay); };
  world.close = async () => {
    world.closed = true;
    await Promise.allSettled([...world.peers].map((peer) => peer.stop()));
    world.fabric.close();
    await Promise.allSettled([world.relay?.close(), world.site.close()]);
  };
  return world;
}

// ------------------------------------------------------------ convergence

/** What every device must agree on. id (7.5), rev, updatedAt and folderId are per device. */
export function canonicalBoard(board) {
  if (!board) return null;
  return {
    name: board.name,
    objects: board.objects ?? {},
    strokes: board.strokes ?? {},
    deleted: board.deleted ?? {},
    settings: { background: "dots", ...board.settings },
  };
}

const show = (value) => {
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
};

/** Readable differences between two named values, as "path: a=… b=…" lines. */
export function diffValues(a, b, nameA, nameB, path = "", out = []) {
  if (isDeepStrictEqual(a, b)) return out;
  const nested = (value) => value !== null && typeof value === "object";
  if (nested(a) && nested(b) && Array.isArray(a) === Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const next = path ? `${path}.${key}` : key;
      if (!(key in a)) out.push(`${next}: missing on ${nameA}, ${nameB}=${show(b[key])}`);
      else if (!(key in b)) out.push(`${next}: missing on ${nameB}, ${nameA}=${show(a[key])}`);
      else diffValues(a[key], b[key], nameA, nameB, next, out);
    }
  } else out.push(`${path || "board"}: ${nameA}=${show(a)} ${nameB}=${show(b)}`);
  return out;
}

export function diffBoards(entries, ignore = []) {
  const [first, ...rest] = entries;
  const lines = [];
  const pick = (board) => Object.fromEntries(Object.entries(canonicalBoard(board)).filter(([key]) => !ignore.includes(key)));
  for (const other of rest) lines.push(...diffValues(pick(first.board), pick(other.board), first.name, other.name));
  return lines;
}

/**
 * Wait until every device holds a deep-equal board and `expect(board)` returns
 * no problems. Equality alone would accept boards that all lost the edits.
 */
export async function waitConverged(peers, { timeout = 15000, expect = () => [], read = (peer) => peer.board(), what = "boards to converge", ignore = [] } = {}) {
  await waitFor(async () => {
    const entries = await Promise.all(peers.map(async (peer) => ({ name: peer.name, board: await read(peer) })));
    const absent = entries.filter((entry) => !entry.board);
    if (absent.length) return `no board on ${absent.map((entry) => entry.name).join(", ")}`;
    const problems = diffBoards(entries, ignore);
    for (const entry of entries) problems.push(...expect(entry.board).map((line) => `${entry.name}: ${line}`));
    if (!problems.length) return true;
    const more = problems.length > 12 ? `\n      ... and ${problems.length - 12} more` : "";
    return `\n      ${problems.slice(0, 12).join("\n      ")}${more}`;
  }, { timeout, interval: 200, what });
}
