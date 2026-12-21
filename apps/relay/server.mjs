// Quanta signaling relay: introduces the peers of a room to each other so they
// can open WebRTC connections. It only forwards ciphertext, keeps everything in
// memory and never logs payloads. See docs/P2P_PROTOCOL.md, sections 2 and 7.1.
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { BlockList, isIP } from "node:net";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const ROOM_ID = /^[A-Za-z0-9_-]{16,64}$/;
const PEER_ID = /^[A-Za-z0-9_-]{4,64}$/;
const ROOM_SIZE = 16;
const KiB = 1024, MiB = 1024 * KiB;
const FRAME_LIMIT = 64 * KiB;
const RATE = 50, BURST = 100;
const ERROR_RATE = 1, ERROR_BURST = 10;
// Messages refused without a full recovery in between before the socket is closed.
const STRIKES = 100;
const HEARTBEAT = 30000;
// How long a socket that was told to close may keep its place.
const CLOSE_TIMEOUT = 5000;

// Every numeric setting: [environment variable, default, minimum, maximum].
// Those without a variable are fixed for operators and adjustable only in code.
// The byte minimums leave room for one full frame and its envelope.
const SETTINGS = {
  port: ["PORT", 8787, 0, 65535],
  maxRooms: ["SIGNAL_MAX_ROOMS", 10000, 1, 1000000],
  maxConnections: ["SIGNAL_MAX_CONNECTIONS", 256, 1, 10000],
  maxPerSource: ["SIGNAL_MAX_CONNECTIONS_PER_SOURCE", 32, 1, 10000],
  upgradesPerSecond: ["SIGNAL_UPGRADES_PER_SECOND", 5, 1, 10000],
  upgradeBurst: ["SIGNAL_UPGRADE_BURST", 20, 1, 10000],
  newRoomsPerMinute: ["SIGNAL_NEW_ROOMS_PER_MINUTE", 2, 1, 100000],
  newRoomBurst: ["SIGNAL_NEW_ROOM_BURST", 5, 1, 100000],
  senderBytesPerSecond: [null, 256 * KiB, KiB, 1024 * MiB],
  senderByteBurst: [null, 512 * KiB, 2 * FRAME_LIMIT, 1024 * MiB],
  instanceBytesPerSecond: [null, 8 * MiB, KiB, 1024 * MiB],
  instanceByteBurst: [null, 16 * MiB, 2 * FRAME_LIMIT, 1024 * MiB],
  maxQueuedBytes: [null, 32 * MiB, 2 * FRAME_LIMIT, 1024 * MiB],
  maxSocketQueuedBytes: [null, 4 * MiB, 2 * FRAME_LIMIT, 1024 * MiB],
};

function settings(options) {
  return Object.fromEntries(Object.entries(SETTINGS).map(([name, [env, fallback, min, max]]) => {
    const value = options[name] ?? fallback;
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new RangeError(`${env ?? name} must be a whole number from ${min} to ${max}`);
    }
    return [name, value];
  }));
}

const list = (entries) => entries.map((entry) => entry.trim()).filter(Boolean);
const normalizeOrigin = (origin) => origin.trim().replace(/\/+$/, "").toLowerCase();

function allowedOrigins(entries) {
  return new Set(list(entries).map((entry) => {
    // Only a scheme, a host and a port: no credentials, path, query, wildcard or "null".
    const url = /^https?:\/\/[^/\\?#@*\s]+\/?$/i.test(entry) ? URL.parse(entry) : null;
    if (!url || (url.protocol === "http:" && url.hostname !== "localhost")) {
      throw new TypeError(`SIGNAL_ORIGINS: "${entry}" is not https://host[:port] or http://localhost[:port]`);
    }
    return url.origin;
  }));
}

function proxyList(entries) {
  const proxies = new BlockList();
  for (const entry of list(entries)) {
    const [address, prefix, ...rest] = entry.split("/");
    const family = isIP(address), bits = family === 4 ? 32 : 128;
    const valid = family && !rest.length && (prefix === undefined || (/^\d+$/.test(prefix) && prefix >= 1 && prefix <= bits));
    if (!valid) throw new TypeError(`SIGNAL_TRUSTED_PROXIES: "${entry}" is not an IP address or a CIDR range`);
    if (prefix === undefined) proxies.addAddress(address, `ipv${family}`);
    else proxies.addSubnet(address, Number(prefix), `ipv${family}`);
  }
  return proxies;
}

const unmapped = (address) => address.trim().replace(/^::ffff:(?=\d+\.)/i, "");

// The address a request is charged to. Behind trusted proxies it is the last
// X-Forwarded-For entry they did not add themselves; a client can forge the rest.
function sourceAddress(req, proxies) {
  let address = unmapped(req.socket.remoteAddress ?? "");
  const hops = (req.headers["x-forwarded-for"] ?? "").split(",");
  while (isIP(address) && proxies.check(address, `ipv${isIP(address)}`) && hops.length) {
    const hop = unmapped(hops.pop());
    if (!isIP(hop)) break;
    address = hop;
  }
  return address;
}

// Token bucket. spend() may leave it in debt, which later refills pay off.
function bucket(perSecond, burst) {
  let tokens = burst, last = performance.now();
  const level = () => {
    const now = performance.now();
    tokens = Math.min(burst, tokens + (Math.max(0, now - last) * perSecond) / 1000);
    last = now;
    return tokens;
  };
  return {
    level,
    full: () => level() === burst,
    spend: (amount) => { tokens -= amount; },
    take: () => level() >= 1 && (tokens -= 1, true),
  };
}

export function createSignalServer({ host = "0.0.0.0", origins = [], trustedProxies = [], serve, ...options } = {}) {
  const config = settings(options);
  const allowed = allowedOrigins(origins);
  const proxies = proxyList(trustedProxies);
  const rooms = new Map();
  const sources = new Map(); // address -> its sockets and budgets, least recently seen first
  const inbound = bucket(config.instanceBytesPerSecond, config.instanceByteBurst);
  const outbound = bucket(config.instanceBytesPerSecond, config.instanceByteBurst);
  let peers = 0, queued = 0; // kept as they change, never recounted
  const wss = new WebSocketServer({
    noServer: true, maxPayload: FRAME_LIMIT, perMessageDeflate: false, closeTimeout: CLOSE_TIMEOUT,
    // Pongs are sent by hand so that they are counted and limited like anything else.
    autoPong: false,
    // A message split into many tiny pieces costs far more memory than its size.
    maxFragments: 64, maxBufferedChunks: 4096,
  });

  // ---- Output ----

  function release(ws, bytes) {
    const freed = Math.min(bytes, ws.queued);
    ws.queued -= freed;
    queued -= freed;
  }

  function drop(ws) {
    release(ws, ws.queued);
    ws.terminate();
  }

  // Every queued byte passes here: a reader that stopped must not fill the memory.
  function transmit(ws, bytes, write) {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount + bytes > config.maxSocketQueuedBytes) return drop(ws);
    while (queued + bytes > config.maxQueuedBytes) {
      let worst = ws;
      for (const other of wss.clients) if (other.queued > worst.queued) worst = other;
      if (!worst.queued) break;
      drop(worst);
      if (worst === ws) return;
    }
    outbound.spend(bytes);
    ws.queued += bytes;
    queued += bytes;
    write(() => release(ws, bytes));
  }

  function sendText(ws, text) {
    transmit(ws, Buffer.byteLength(text), (done) => ws.send(text, done));
  }

  // Joins, leaves and welcomes are never held back: the peers would disagree about the room.
  const send = (ws, message) => sendText(ws, JSON.stringify(message));

  function broadcast(room, except, message) {
    for (const [id, ws] of room) if (id !== except) send(ws, message);
  }

  // Repeated complaints are dropped, so refused traffic cannot be turned into output.
  function complain(ws, code) {
    if (ws.errors.take()) send(ws, { type: "error", code });
  }

  // ---- Rooms ----

  // ws closes an oversized frame by itself, before any handler runs, so the
  // error message has to go out from inside close().
  function announceTooLarge(ws) {
    const close = ws.close.bind(ws);
    ws.close = (code, reason) => {
      if (code === 1009) send(ws, { type: "error", code: "too-large" });
      close(code, reason);
    };
  }

  function join(ws, roomId, peerId) {
    // Without a listener, one bad frame would take the whole relay down.
    ws.on("error", () => leave());
    announceTooLarge(ws);

    const room = rooms.get(roomId) ?? new Map();
    // Does nothing for a connection that was refused or already removed.
    const leave = () => {
      if (room.get(peerId) !== ws) return;
      room.delete(peerId);
      peers -= 1;
      if (!room.size) rooms.delete(roomId);
      else broadcast(room, peerId, { type: "leave", peer: peerId });
    };

    if (room.size >= ROOM_SIZE) {
      send(ws, { type: "error", code: "room-full" });
      return ws.close(4001);
    }
    rooms.set(roomId, room.set(peerId, ws));
    peers += 1;
    send(ws, { type: "welcome", peers: [...room.keys()].filter((id) => id !== peerId) });
    broadcast(room, peerId, { type: "join", peer: peerId });

    const messages = bucket(RATE, BURST);
    const volume = bucket(config.senderBytesPerSecond, config.senderByteBurst);
    let strikes = 0;
    // Charges one incoming frame to this sender, then to the instance.
    const admit = (size) => {
      if (room.get(peerId) !== ws) return false;
      if (messages.full() && volume.full()) strikes = 0;
      if (messages.level() < 1 || volume.level() < size) {
        complain(ws, "rate-limited");
        if (++strikes >= STRIKES) { leave(); ws.close(4008); }
        return false;
      }
      messages.spend(1);
      volume.spend(size);
      // A busy instance is not this sender's fault: no strike.
      if (inbound.level() < size) { complain(ws, "rate-limited"); return false; }
      inbound.spend(size);
      return true;
    };

    ws.on("close", leave);
    ws.on("ping", (data) => {
      const size = data.length + 2;
      if (admit(size) && outbound.level() >= size) transmit(ws, size, (done) => ws.pong(data, false, done));
    });
    ws.on("pong", (data) => { admit(data.length + 2); });
    ws.on("message", (raw, binary) => {
      if (!admit(raw.length)) return;
      let message = null;
      try { if (!binary) message = JSON.parse(raw); } catch { /* answered as bad-message */ }
      if (message?.type === "ping") {
        if (outbound.level() > 0) send(ws, { type: "pong" });
        return;
      }
      if (message?.type !== "signal" || typeof message.to !== "string" || typeof message.data !== "string") {
        return complain(ws, "bad-message");
      }
      const target = room.get(message.to);
      if (!target) return complain(ws, "unknown-peer");
      const text = JSON.stringify({ type: "signal", from: peerId, data: message.data });
      if (outbound.level() < Buffer.byteLength(text)) return complain(ws, "rate-limited");
      sendText(target, text);
    });
  }

  // ---- Admission ----

  function sourceFor(address) {
    let source = sources.get(address);
    if (source) sources.delete(address);
    else source = {
      sockets: 0,
      upgrades: bucket(config.upgradesPerSecond, config.upgradeBurst),
      newRooms: bucket(config.newRoomsPerMinute / 60, config.newRoomBurst),
    };
    sources.set(address, source);
    // Someone with endless addresses must not grow this without bound.
    if (sources.size > config.maxConnections + 4096) {
      for (const [old, entry] of sources) if (!entry.sockets) { sources.delete(old); break; }
    }
    return source;
  }

  const server = createServer({ connectionsCheckingInterval: 5000 }, (req, res) => {
    if (serve && req.url.split("?")[0] !== "/health") return serve(req, res);
    if (req.method !== "GET" || req.url.split("?")[0] !== "/health") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, peers }));
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
    const url = URL.parse(req.url, "http://relay");
    if (url?.pathname !== "/signal") return refuse("404 Not Found");
    if (allowed.size && !allowed.has(normalizeOrigin(req.headers.origin ?? ""))) return refuse("403 Forbidden");
    // Charged after the Origin check: a foreign page must not spend its visitor's budget.
    const source = sourceFor(sourceAddress(req, proxies));
    if (!source.upgrades.take()) return refuse("429 Too Many Requests");
    // A missing parameter must not be tested as the string "null", which would pass.
    const roomId = url.searchParams.get("room") ?? "", peerId = url.searchParams.get("peer") ?? "";
    if (!ROOM_ID.test(roomId) || !PEER_ID.test(peerId)) return refuse("400 Bad Request");
    if (source.sockets >= config.maxPerSource) return refuse("429 Too Many Requests");
    // wss.clients holds a socket until it has really closed.
    if (wss.clients.size >= config.maxConnections) return refuse("503 Service Unavailable");
    const room = rooms.get(roomId);
    // The peer already there keeps its place: knowing its id proves nothing.
    if (room?.has(peerId)) return refuse("409 Conflict");
    if (!room) {
      if (rooms.size >= config.maxRooms) return refuse("503 Service Unavailable");
      if (source.newRooms.level() < 1) return refuse("429 Too Many Requests");
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!room) source.newRooms.spend(1);
      source.sockets += 1;
      ws.queued = 0;
      ws.missed = 0;
      ws.errors = bucket(ERROR_RATE, ERROR_BURST);
      ws.on("pong", () => { ws.missed = 0; });
      ws.once("close", () => {
        source.sockets -= 1;
        release(ws, ws.queued);
      });
      join(ws, roomId, peerId);
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.missed >= 2) { drop(ws); continue; }
      ws.missed += 1;
      ws.ping();
    }
    // A source with nothing open and nothing spent is the same as an unknown one.
    for (const [address, source] of sources) {
      if (!source.sockets && source.upgrades.full() && source.newRooms.full()) sources.delete(address);
    }
  }, HEARTBEAT);

  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  // TCP connections, including those not (or never) upgraded. The spare ones
  // are for health checks and for answering 503.
  server.maxConnections = config.maxConnections + 128;
  server.listen(config.port, host);

  let closing;
  function close() {
    closing ??= new Promise((resolve) => {
      clearInterval(heartbeat);
      for (const ws of wss.clients) { ws.close(1001); ws.terminate(); }
      server.close(() => resolve());
      server.closeAllConnections();
    });
    return closing;
  }

  return { server, close, address: () => server.address() };
}

// The options createSignalServer takes, from environment variables. Unset or
// empty means the default; anything else must be valid or startup fails.
function fromEnvironment({ HOST, SIGNAL_ORIGINS = "", SIGNAL_TRUSTED_PROXIES = "", ...env }) {
  const options = { host: HOST || "0.0.0.0", origins: SIGNAL_ORIGINS.split(","), trustedProxies: SIGNAL_TRUSTED_PROXIES.split(",") };
  // "," would otherwise quietly allow every origin.
  if (SIGNAL_ORIGINS.trim() && !list(options.origins).length) throw new TypeError("SIGNAL_ORIGINS names no origin");
  for (const [name, [variable]] of Object.entries(SETTINGS)) {
    const value = variable && env[variable];
    if (value) options[name] = /^\d+$/.test(value) ? Number(value) : NaN;
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const relay = createSignalServer(fromEnvironment(process.env));
  relay.server.on("listening", () => console.log(`Quanta signaling relay listening on port ${relay.address().port}`));
  // Node as PID 1 in a container ignores these unless they are handled.
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => relay.close());
}
