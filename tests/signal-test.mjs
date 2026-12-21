import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mock } from "node:test";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { createSignalServer } from "../signal/server.mjs";
import { stopServer } from "./stop-server.mjs";

const ROOM = "room-0123456789abcdef";
const sockets = [], relays = [];

async function start(options) {
  const relay = createSignalServer({ port: 0, host: "127.0.0.1", ...options });
  relays.push(relay);
  await once(relay.server, "listening");
  const url = `127.0.0.1:${relay.address().port}`;
  return { relay, ws: `ws://${url}`, health: async () => (await fetch(`http://${url}/health`)).json() };
}

function within(promise, what) {
  let timer;
  const limit = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${what}`)), 5000); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Messages are consumed in order, so anything unexpected shows up as the next one.
async function connect(base, peer, { room = ROOM, ...options } = {}) {
  const ws = new WebSocket(`${base}/signal?room=${room}&peer=${peer}`, { handshakeTimeout: 5000, ...options });
  sockets.push(ws);
  const queue = [];
  let wake;
  ws.on("message", (data) => { queue.push(JSON.parse(data.toString())); wake?.(); });
  const closed = new Promise((resolve) => ws.once("close", resolve));
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.on("error", reject); // stays attached: a refused oversized upload may error later
    ws.once("unexpected-response", (_req, res) => { res.resume(); ws.terminate(); reject(new Error(`HTTP ${res.statusCode}`)); });
  });
  const next = async () => {
    while (!queue.length) await within(new Promise((resolve) => { wake = resolve; }), `message for ${peer}`);
    return queue.shift();
  };
  const send = (message) => ws.send(typeof message === "string" || Buffer.isBuffer(message) ? message : JSON.stringify(message));
  // A round trip that proves nothing else was waiting.
  const quiet = async () => { send({ type: "ping" }); assert.deepEqual(await next(), { type: "pong" }); };
  return { ws, next, send, quiet, closed: () => within(closed, `close of ${peer}`), close: () => { ws.close(); return within(closed, `close of ${peer}`); } };
}

async function eventually(check, what) {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const error = (code) => ({ type: "error", code });
const step = (text) => console.log(`ok ${text}`);
let child;
try {
  const main = await start();
  assert.deepEqual(await main.health(), { ok: true, rooms: 0, peers: 0 });
  assert.equal((await fetch(`${main.ws.replace("ws", "http")}/nope`)).status, 404);
  step("/health JSON on an empty relay, unknown route 404");

  const alice = await connect(main.ws, "alice");
  assert.deepEqual(await alice.next(), { type: "welcome", peers: [] });
  const bob = await connect(main.ws, "bobby");
  assert.deepEqual(await bob.next(), { type: "welcome", peers: ["alice"] });
  assert.deepEqual(await alice.next(), { type: "join", peer: "bobby" });
  const carol = await connect(main.ws, "carol");
  assert.deepEqual(await carol.next(), { type: "welcome", peers: ["alice", "bobby"] });
  assert.deepEqual(await alice.next(), { type: "join", peer: "carol" });
  assert.deepEqual(await bob.next(), { type: "join", peer: "carol" });
  const elsewhere = await connect(main.ws, "alice", { room: "another-room-0123456" });
  assert.deepEqual(await elsewhere.next(), { type: "welcome", peers: [] });
  assert.deepEqual(await main.health(), { ok: true, rooms: 2, peers: 4 });
  step("welcome lists existing peers, join is broadcast, rooms are separate, health counts");

  alice.send({ type: "signal", to: "bobby", data: "cipher", from: "carol" });
  assert.deepEqual(await bob.next(), { type: "signal", from: "alice", data: "cipher" });
  await carol.quiet();
  await elsewhere.quiet();
  await alice.quiet();
  step("signal reaches only its target, with the real sender");

  alice.send({ type: "signal", to: "nobody", data: "x" });
  assert.deepEqual(await alice.next(), error("unknown-peer"));
  for (const bad of ["{broken", "null", "[]", { type: "join" }, { type: "signal", to: "bobby" }, { type: "signal", to: 1, data: "x" }, Buffer.from('{"type":"ping"}')]) {
    alice.send(bad);
    assert.deepEqual(await alice.next(), error("bad-message"), String(bad));
  }
  await alice.quiet();
  await bob.quiet();
  step("unknown-peer, bad-message (also binary), ping/pong, connection stays open");

  await carol.close();
  assert.deepEqual(await alice.next(), { type: "leave", peer: "carol" });
  assert.deepEqual(await bob.next(), { type: "leave", peer: "carol" });
  step("leave is broadcast");

  const alice2 = await connect(main.ws, "alice");
  assert.deepEqual(await alice2.next(), { type: "welcome", peers: ["bobby"] });
  assert.equal(await alice.closed(), 4000);
  await new Promise((resolve) => setTimeout(resolve, 50)); // let the relay see the old socket close
  await bob.quiet();
  bob.send({ type: "signal", to: "alice", data: "again" });
  assert.deepEqual(await alice2.next(), { type: "signal", from: "bobby", data: "again" });
  assert.deepEqual(await main.health(), { ok: true, rooms: 2, peers: 3 });
  step("duplicate peerId replaces the old connection (4000) without join or leave");

  await alice2.close();
  assert.deepEqual(await bob.next(), { type: "leave", peer: "alice" });
  await bob.close();
  await elsewhere.close();
  await eventually(async () => (await main.health()).rooms === 0, "empty rooms are removed");
  assert.deepEqual(await main.health(), { ok: true, rooms: 0, peers: 0 });
  step("empty rooms are removed");

  for (const query of [
    "", `room=${ROOM}`, "peer=alice", `room=${"r".repeat(15)}&peer=alice`, `room=${"r".repeat(65)}&peer=alice`,
    `room=${ROOM}&peer=abc`, `room=${ROOM}&peer=${"p".repeat(65)}`, `room=${ROOM}%21&peer=alice`, `room=${ROOM}&peer=al%20ce`,
  ]) {
    const probe = new WebSocket(`${main.ws}/signal?${query}`);
    sockets.push(probe);
    const status = await within(new Promise((resolve, reject) => {
      probe.once("unexpected-response", (_req, res) => { res.resume(); probe.terminate(); resolve(res.statusCode); });
      probe.once("open", () => reject(new Error(`accepted ${query}`)));
      probe.on("error", reject);
    }), query);
    assert.equal(status, 400, query);
  }
  const edge = await connect(main.ws, "p".repeat(4), { room: "r".repeat(16) });
  await edge.close();
  step("invalid or missing room/peer get HTTP 400 before the upgrade");

  const crowd = [];
  for (let i = 0; i < 16; i += 1) {
    const peer = await connect(main.ws, `peer-${i}`);
    assert.equal((await peer.next()).peers.length, i);
    for (const other of crowd) assert.deepEqual(await other.next(), { type: "join", peer: `peer-${i}` });
    crowd.push(peer);
  }
  const extra = await connect(main.ws, "peer-16");
  assert.deepEqual(await extra.next(), error("room-full"));
  assert.equal(await extra.closed(), 4001);
  for (const peer of crowd) await peer.quiet();
  const back = await connect(main.ws, "peer-0");
  assert.equal((await back.next()).peers.length, 15, "a peer can still replace itself in a full room");
  assert.equal(await crowd[0].closed(), 4000);
  crowd[0] = back;
  assert.equal((await main.health()).peers, 16);
  for (const peer of crowd) peer.ws.terminate();
  await eventually(async () => (await main.health()).rooms === 0, "full room is removed");
  step("17th peer gets room-full and 4001; the others never hear of it");

  const small = await connect(main.ws, "small");
  await small.next();
  const frame = (size) => {
    const empty = JSON.stringify({ type: "signal", to: "small", data: "" });
    return JSON.stringify({ type: "signal", to: "small", data: "x".repeat(size - empty.length) });
  };
  for (const size of [64 * 1024 + 1, 1024 * 1024]) {
    const big = await connect(main.ws, "large");
    await big.next();
    await small.next();
    big.send(frame(64 * 1024));
    assert.equal((await small.next()).from, "large", "exactly 64 KiB is allowed");
    big.send(frame(size));
    assert.deepEqual(await big.next(), error("too-large"), `${size} bytes`);
    assert.equal(await big.closed(), 1009);
    assert.deepEqual(await small.next(), { type: "leave", peer: "large" });
  }
  await small.quiet();
  step("frames over 64 KiB get too-large and 1009");

  const chatty = await connect(main.ws, "chatty");
  await chatty.next();
  await small.next();
  for (let i = 0; i < 130; i += 1) chatty.send({ type: "ping" });
  const replies = [];
  for (let i = 0; i < 130; i += 1) replies.push(await chatty.next());
  assert.ok(replies.filter((reply) => reply.type === "pong").length >= 100, "the burst is allowed");
  assert.ok(replies.some((reply) => reply.code === "rate-limited"), "then limited");
  assert.equal(chatty.ws.readyState, WebSocket.OPEN);
  for (let i = 0; i < 400; i += 1) chatty.send({ type: "ping" });
  assert.equal(await chatty.closed(), 4008);
  assert.deepEqual(await small.next(), { type: "leave", peer: "chatty" });
  step("rate limit answers rate-limited and persistent abuse closes with 4008");

  const stuck = await connect(main.ws, "stuck");
  await stuck.next();
  await small.next();
  stuck.ws.pause();
  const senders = [small];
  for (let i = 0; i < 3; i += 1) {
    const sender = await connect(main.ws, `flood-${i}`);
    await sender.next();
    for (const other of senders) await other.next();
    senders.push(sender);
  }
  const data = "x".repeat(60 * 1024);
  for (const sender of senders) for (let i = 0; i < 90; i += 1) sender.send({ type: "signal", to: "stuck", data });
  let message;
  do message = await small.next(); while (message.type !== "leave");
  assert.equal(message.peer, "stuck");
  for (const socket of [stuck, ...senders]) socket.ws.terminate();
  await eventually(async () => (await main.health()).rooms === 0, "flooded room is removed");
  step("a peer that stops reading is dropped before its backlog grows without bound");

  const guarded = await start({ origins: [" https://app.example/ ", ""] });
  await (await connect(guarded.ws, "friend", { origin: "https://app.example" })).close();
  for (const origin of ["https://evil.example", "https://app.example.evil.example", "null", undefined]) {
    await assert.rejects(connect(guarded.ws, "stranger", { origin }), /HTTP 403/, String(origin));
  }
  assert.equal((await guarded.health()).ok, true);
  step("origin allowlist rejects foreign and missing Origin");

  const tight = await start({ maxRooms: 1 });
  const first = await connect(tight.ws, "first");
  await first.next();
  await assert.rejects(connect(tight.ws, "second", { room: "another-room-0123456" }), /HTTP 503/);
  await (await connect(tight.ws, "second")).close();
  step("maxRooms refuses new rooms, not joins to existing ones");

  mock.timers.enable({ apis: ["setInterval"] });
  const timed = await start();
  const live = await connect(timed.ws, "live");
  const dead = await connect(timed.ws, "dead", { autoPong: false });
  await live.next();
  await dead.next();
  await live.next();
  for (let beat = 0; beat < 2; beat += 1) {
    const pinged = Promise.all([once(live.ws, "ping"), once(dead.ws, "ping")]);
    mock.timers.tick(30000);
    await within(pinged, "heartbeat ping");
    await live.quiet(); // the pong has reached the relay once this returns
  }
  assert.equal(dead.ws.readyState, WebSocket.OPEN, "one missed ping is tolerated");
  mock.timers.tick(30000);
  assert.equal(await dead.closed(), 1006);
  assert.deepEqual(await live.next(), { type: "leave", peer: "dead" });
  await live.quiet();
  mock.timers.reset();
  step("a connection that misses two pings is dropped, one that answers stays");

  child = spawn(process.execPath, [fileURLToPath(new URL("../signal/server.mjs", import.meta.url))], {
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", SIGNAL_ORIGINS: "https://app.example", SIGNAL_MAX_ROOMS: "" },
  });
  const exited = new Promise((resolve) => child.once("close", resolve));
  const [line] = await within(once(child.stdout, "data"), "startup line");
  const port = /port (\d+)/.exec(line)[1];
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/health`)).json(), { ok: true, rooms: 0, peers: 0 });
  await assert.rejects(connect(`ws://127.0.0.1:${port}`, "stranger", { origin: "https://evil.example" }), /HTTP 403/);
  const served = await connect(`ws://127.0.0.1:${port}`, "friend", { origin: "https://app.example" });
  await served.next();
  const code = await stopServer(child, exited);
  child = null;
  if (process.platform !== "win32") assert.equal(code, 0, "graceful shutdown");
  assert.equal(await served.closed(), 1001);
  step("run directly: reads the environment, serves, and shuts down cleanly on SIGTERM");

  console.log("Signal relay tests passed");
} finally {
  mock.timers.reset();
  for (const ws of sockets) ws.terminate();
  await Promise.all(relays.map((relay) => relay.close()));
  child?.kill("SIGKILL");
}
