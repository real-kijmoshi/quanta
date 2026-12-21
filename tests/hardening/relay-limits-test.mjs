import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket from "ws";
import { createSignalServer } from "../../signal/server.mjs";

const ROOM = "a".repeat(43), OTHER = "b".repeat(43);
const PING = JSON.stringify({ type: "ping" });
const error = (code) => ({ type: "error", code });

function check(name, options, run) {
  test(name, { timeout: 8000 }, async (t) => {
    const relay = createSignalServer({ host: "127.0.0.1", port: 0, ...options });
    const sockets = [];
    t.after(async () => {
      for (const ws of sockets) ws.terminate();
      await relay.close();
    });
    await once(relay.server, "listening");
    const host = `127.0.0.1:${relay.address().port}`;
    const health = async () => (await fetch(`http://${host}/health`)).json();

    async function connect(peer, room = ROOM, origin) {
      const ws = new WebSocket(`ws://${host}/signal?room=${room}&peer=${peer}`, { origin, handshakeTimeout: 3000 });
      sockets.push(ws);
      // Welcome and close can arrive before the test resumes after open.
      const queue = [];
      let wake, failure, closeCode;
      ws.on("message", (data) => { queue.push(data); wake?.(); });
      const closed = new Promise((resolve) => ws.once("close", (code) => {
        closeCode = code;
        wake?.();
        resolve(code);
      }));
      await new Promise((resolve, reject) => {
        ws.once("open", resolve);
        ws.on("error", (e) => { failure = e; wake?.(); reject(e); });
        ws.once("unexpected-response", (_request, response) => {
          response.resume();
          reject(new Error(`HTTP ${response.statusCode}`));
          ws.terminate();
        });
      });
      async function next() {
        while (!queue.length) {
          if (failure) throw failure;
          assert.equal(closeCode, undefined, `${peer} closed with ${closeCode} before expected reply`);
          await new Promise((resolve) => { wake = resolve; });
        }
        return JSON.parse(queue.shift());
      }
      return { ws, next, closed };
    }
    async function join(...args) {
      const peer = await connect(...args);
      const welcome = await peer.next();
      assert.equal(welcome.type, "welcome", `join failed: ${JSON.stringify(welcome)}`);
      return peer;
    }
    await run({ connect, join, health, t });
  });
}

check("maxRooms rejects only new rooms and releases empty ones", { maxRooms: 1 }, async ({ join, connect, health }) => {
  const first = await join("first");
  await assert.rejects(connect("other", OTHER), /HTTP 503/);
  const second = await join("second");
  assert.deepEqual(await health(), { ok: true, rooms: 1, peers: 2 });
  first.ws.close();
  assert.deepEqual(await second.next(), { type: "leave", peer: "first" });
  second.ws.close();
  await second.closed;
  // Server-side close processing can trail the client's close event.
  for (let i = 0; i < 20 && (await health()).rooms; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await health(), { ok: true, rooms: 0, peers: 0 });
  await join("other", OTHER);
});

check("room refuses the 17th peer without disturbing members", {}, async ({ join, connect, health }) => {
  let last;
  for (let i = 0; i < 16; i++) last = await join(`peer${i}`);
  const extra = await connect("extra");
  assert.deepEqual(await extra.next(), error("room-full"));
  assert.equal(await extra.closed, 4001);
  last.ws.send(PING);
  assert.deepEqual(await last.next(), { type: "pong" });
  assert.equal((await health()).peers, 16);
});

// Proposed admission option, independent of maxRooms and room membership.
check("maxConnections limits simultaneous upgrades across rooms", { maxConnections: 2 }, async ({ join, connect }) => {
  await join("first");
  await join("second", OTHER);
  await assert.rejects(connect("third"), /HTTP 503/, "maxConnections=2 must refuse a third live socket before upgrade");
});

check("an unauthenticated duplicate cannot evict a live peer or divert its signals", {}, async ({ join, connect }) => {
  const original = await join("first");
  const witness = await join("second");
  assert.deepEqual(await original.next(), { type: "join", peer: "second" });
  await assert.rejects(connect("first"), /HTTP 409/, "reject the newcomer with HTTP 409 instead of replacing the incumbent");
  witness.ws.send(JSON.stringify({ type: "signal", to: "first", data: "test" }));
  assert.deepEqual(await original.next(), { type: "signal", from: "second", data: "test" });
  witness.ws.send(PING);
  assert.deepEqual(await witness.next(), { type: "pong" }, "no spurious join/leave");
});

check("Origin matches configured scheme, host and port before upgrade", { origins: [" https://APP.example/ ", "https://two.example:8443"] }, async ({ join, connect, health }) => {
  await join("first", ROOM, "https://app.example");
  await join("second", ROOM, "https://two.example:8443");
  for (const origin of [undefined, "null", "http://app.example", "https://app.example:8443", "https://app.example.invalid", "https://two.example"]) {
    await assert.rejects(connect("guest", ROOM, origin), /HTTP 403/, String(origin));
  }
  assert.equal((await health()).peers, 2);
});

for (const fragmented of [false, true]) {
  check(`64 KiB inclusive UTF-8 limit (${fragmented ? "fragmented" : "single frame"})`, {}, async ({ join }) => {
    const { ws, next, closed } = await join("first");
    const exact = PING + " ".repeat(65536 - Buffer.byteLength(PING));
    ws.send(exact);
    assert.deepEqual(await next(), { type: "pong" });
    const oversized = JSON.stringify({ type: "ping", pad: "é".repeat(32768) });
    assert.ok(oversized.length < 65536 && Buffer.byteLength(oversized) > 65536);
    if (fragmented) {
      ws.send(oversized.slice(0, 16000), { fin: false });
      ws.send(oversized.slice(16000), { fin: true });
    } else ws.send(oversized);
    assert.deepEqual(await next(), error("too-large"));
    assert.equal(await closed, 1009);
  });
}

check("100 burst, 50/s refill, per-socket isolation and 4008 on sustained excess", {}, async ({ t, join }) => {
  // Only the limiter's clock is controlled. Handshakes and traffic use real sockets.
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const other = await join("other");
  const { ws, next, closed } = await join("first");
  await other.next();
  for (let i = 0; i < 101; i++) ws.send(PING);
  for (let i = 0; i < 100; i++) assert.deepEqual(await next(), { type: "pong" });
  assert.deepEqual(await next(), error("rate-limited"));
  now += 20;
  ws.send(PING);
  assert.deepEqual(await next(), { type: "pong" });
  ws.send(PING);
  assert.deepEqual(await next(), error("rate-limited"));
  other.ws.send(PING);
  assert.deepEqual(await other.next(), { type: "pong" });
  for (let i = 0; i < 100; i++) ws.send(PING);
  assert.equal(await closed, 4008);
  assert.deepEqual(await other.next(), { type: "leave", peer: "first" });
});
