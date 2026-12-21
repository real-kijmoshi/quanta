// A minimal signaling relay for the transport test (docs/P2P_PROTOCOL.md section 2), so
// tests/p2p-transport-test.mjs does not depend on the real relay. It records every frame
// it relays, so the test can prove the relay only ever sees ciphertext.
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const ROOM = /^[A-Za-z0-9_-]{16,64}$/;
const PEER = /^[A-Za-z0-9_-]{4,64}$/;
const MAX_FRAME = 64 * 1024;
const RATE = 50;
const BURST = 100;

export async function startRelay({ port = 0, host = "127.0.0.1", maxPeers = 16 } = {}) {
  const rooms = new Map(); // roomId -> Map<peerId, socket>
  const frames = []; // every client-to-relay frame, as text
  const stats = { connections: 0, rateLimited: 0, maxPerSecond: 0, attempts: new Map() };

  const http = createServer((req, res) => {
    if (req.url === "/health") {
      const peers = [...rooms.values()].reduce((sum, room) => sum + room.size, 0);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, rooms: rooms.size, peers }));
    } else res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  http.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://relay");
    const room = url.searchParams.get("room") ?? "";
    const peer = url.searchParams.get("peer") ?? "";
    if (url.pathname !== "/signal" || !ROOM.test(room) || !PEER.test(peer)) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
    stats.attempts.set(peer, (stats.attempts.get(peer) ?? 0) + 1);
    wss.handleUpgrade(req, socket, head, (ws) => joinRoom(ws, room, peer));
  });

  const send = (ws, message) => { if (ws.readyState === 1) ws.send(JSON.stringify(message)); };

  function joinRoom(ws, roomId, peer) {
    stats.connections += 1;
    const room = rooms.get(roomId) ?? new Map();
    const previous = room.get(peer);
    if (!previous && room.size >= maxPeers) {
      send(ws, { type: "error", code: "room-full" });
      ws.close(4001);
      return;
    }
    rooms.set(roomId, room);
    if (previous) {
      previous.replaced = true;
      previous.close(4000);
    } else for (const other of room.values()) send(other, { type: "join", peer });
    room.set(peer, ws);
    send(ws, { type: "welcome", peers: [...room.keys()].filter((id) => id !== peer) });

    let tokens = BURST;
    let refilled = Date.now();
    let second = Math.floor(Date.now() / 1000);
    let inSecond = 0;
    ws.on("message", (data, isBinary) => {
      const now = Date.now();
      if (Math.floor(now / 1000) !== second) { second = Math.floor(now / 1000); inSecond = 0; }
      stats.maxPerSecond = Math.max(stats.maxPerSecond, ++inSecond);
      tokens = Math.min(BURST, tokens + ((now - refilled) / 1000) * RATE);
      refilled = now;
      if (data.length > MAX_FRAME) { send(ws, { type: "error", code: "too-large" }); ws.close(1009); return; }
      if (tokens < 1) { stats.rateLimited += 1; send(ws, { type: "error", code: "rate-limited" }); return; }
      tokens -= 1;
      const text = isBinary ? "" : data.toString();
      frames.push(text);
      let msg;
      try { msg = JSON.parse(text); } catch { send(ws, { type: "error", code: "bad-message" }); return; }
      if (msg.type === "ping") send(ws, { type: "pong" });
      else if (msg.type === "signal" && typeof msg.to === "string" && typeof msg.data === "string") {
        const target = room.get(msg.to);
        if (target) send(target, { type: "signal", from: peer, data: msg.data });
        else send(ws, { type: "error", code: "unknown-peer" });
      } else send(ws, { type: "error", code: "bad-message" });
    });
    ws.on("close", () => {
      if (room.get(peer) !== ws) return; // replaced: the others see no leave
      room.delete(peer);
      if (!room.size) rooms.delete(roomId);
      for (const other of room.values()) send(other, { type: "leave", peer });
    });
  }

  await new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, host, resolve);
  });
  const actualPort = http.address().port;
  return {
    port: actualPort,
    url: `ws://${host}:${actualPort}/signal`,
    frames,
    stats,
    rooms,
    /** Drops every client at once, as a crashed relay would. */
    async close() {
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}
