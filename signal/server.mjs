// Quanta signaling relay: introduces the peers of a room to each other so they
// can open WebRTC connections. It only forwards ciphertext, keeps everything in
// memory and never logs payloads. See docs/P2P_PROTOCOL.md, section 2.
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const ROOM_ID = /^[A-Za-z0-9_-]{16,64}$/;
const PEER_ID = /^[A-Za-z0-9_-]{4,64}$/;
const ROOM_SIZE = 16;
const FRAME_LIMIT = 64 * 1024;
const RATE = 50, BURST = 100;
// Messages refused without a full recovery in between before the socket is closed.
const STRIKES = 100;
const HEARTBEAT = 30000;
// Unsent bytes a peer may pile up: a reader that stopped must not fill the memory.
const BACKLOG_LIMIT = 4 * 1024 * 1024;

function send(ws, message) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > BACKLOG_LIMIT) return ws.terminate();
  ws.send(JSON.stringify(message));
}

function broadcast(room, except, message) {
  for (const [id, ws] of room) if (id !== except) send(ws, message);
}

// Token bucket. Returns 0 to accept a message, otherwise how many were refused.
function rateLimiter() {
  let tokens = BURST, last = performance.now(), strikes = 0;
  return () => {
    const now = performance.now();
    tokens = Math.min(BURST, tokens + ((now - last) * RATE) / 1000);
    last = now;
    if (tokens === BURST) strikes = 0;
    if (tokens < 1) return ++strikes;
    tokens -= 1;
    return 0;
  };
}

// ws closes an oversized frame by itself, before any handler runs, so the
// error message has to go out from inside close().
function announceTooLarge(ws) {
  const close = ws.close.bind(ws);
  ws.close = (code, reason) => {
    if (code === 1009) send(ws, { type: "error", code: "too-large" });
    close(code, reason);
  };
}

function join(rooms, ws, roomId, peerId) {
  // Without a listener, one bad frame would take the whole relay down.
  ws.on("error", () => leave());
  announceTooLarge(ws);

  const room = rooms.get(roomId) ?? new Map();
  const old = room.get(peerId);
  // Does nothing for a connection that was refused, replaced or already removed.
  const leave = () => {
    if (room.get(peerId) !== ws) return;
    room.delete(peerId);
    if (!room.size) rooms.delete(roomId);
    else broadcast(room, peerId, { type: "leave", peer: peerId });
  };

  if (!old && room.size >= ROOM_SIZE) {
    send(ws, { type: "error", code: "room-full" });
    return ws.close(4001);
  }
  rooms.set(roomId, room.set(peerId, ws));
  old?.close(4000);
  send(ws, { type: "welcome", peers: [...room.keys()].filter((id) => id !== peerId) });
  if (!old) broadcast(room, peerId, { type: "join", peer: peerId });

  const refused = rateLimiter();
  ws.on("close", leave);
  ws.on("message", (raw, binary) => {
    if (room.get(peerId) !== ws) return;
    const strikes = refused();
    if (strikes) {
      send(ws, { type: "error", code: "rate-limited" });
      if (strikes >= STRIKES) { leave(); ws.close(4008); }
      return;
    }
    let message = null;
    try { if (!binary) message = JSON.parse(raw); } catch { /* answered as bad-message */ }
    if (message?.type === "ping") return send(ws, { type: "pong" });
    if (message?.type !== "signal" || typeof message.to !== "string" || typeof message.data !== "string") {
      return send(ws, { type: "error", code: "bad-message" });
    }
    const target = room.get(message.to);
    if (!target) return send(ws, { type: "error", code: "unknown-peer" });
    send(target, { type: "signal", from: peerId, data: message.data });
  });
}

const normalizeOrigin = (origin) => origin.trim().replace(/\/+$/, "").toLowerCase();

export function createSignalServer({ port = 8787, host = "0.0.0.0", origins = [], maxRooms = 10000 } = {}) {
  const rooms = new Map();
  const allowed = new Set(origins.map(normalizeOrigin).filter(Boolean));
  const wss = new WebSocketServer({ noServer: true, maxPayload: FRAME_LIMIT, perMessageDeflate: false });

  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url.split("?")[0] !== "/health") return res.writeHead(404).end();
    const peers = [...rooms.values()].reduce((sum, room) => sum + room.size, 0);
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, peers }));
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
    const url = URL.parse(req.url, "http://relay");
    if (url?.pathname !== "/signal") return refuse("404 Not Found");
    if (allowed.size && !allowed.has(normalizeOrigin(req.headers.origin ?? ""))) return refuse("403 Forbidden");
    // A missing parameter must not be tested as the string "null", which would pass.
    const roomId = url.searchParams.get("room") ?? "", peerId = url.searchParams.get("peer") ?? "";
    if (!ROOM_ID.test(roomId) || !PEER_ID.test(peerId)) return refuse("400 Bad Request");
    if (!rooms.has(roomId) && rooms.size >= maxRooms) return refuse("503 Service Unavailable");
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.missed = 0;
      ws.on("pong", () => { ws.missed = 0; });
      join(rooms, ws, roomId, peerId);
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.missed >= 2) { ws.terminate(); continue; }
      ws.missed += 1;
      ws.ping();
    }
  }, HEARTBEAT);

  server.headersTimeout = 15000;
  server.requestTimeout = 30000;
  server.listen(port, host);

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

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { PORT, HOST, SIGNAL_ORIGINS, SIGNAL_MAX_ROOMS } = process.env;
  const relay = createSignalServer({
    port: Number(PORT || 8787),
    host: HOST || "0.0.0.0",
    origins: (SIGNAL_ORIGINS ?? "").split(","),
    maxRooms: Number(SIGNAL_MAX_ROOMS) || 10000,
  });
  relay.server.on("listening", () => console.log(`Quanta signaling relay listening on port ${relay.address().port}`));
  // Node as PID 1 in a container ignores these unless they are handled.
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => relay.close());
}
