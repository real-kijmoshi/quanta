import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mock } from "node:test";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { createSignalServer } from "../../relay/server.mjs";
import { stopServer } from "./stop-server.mjs";

const ROOM = "room-0123456789abcdef";
const SERVER = fileURLToPath(new URL("../../relay/server.mjs", import.meta.url));
const KiB = 1024, MiB = 1024 * KiB;
// Steps that are not about admission or byte budgets must not run into them.
const ROOMY = { maxPerSource: 1000, upgradeBurst: 1000, newRoomBurst: 1000 };
const UNMETERED = { senderByteBurst: 512 * MiB, instanceByteBurst: 512 * MiB };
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
const welcome = (...peers) => ({ type: "welcome", peers });

async function join(base, peer, options) {
  const client = await connect(base, peer, options);
  assert.equal((await client.next()).type, "welcome", `${peer} joins`);
  return client;
}
const refused = (status, base, peer, options) => assert.rejects(connect(base, peer, options), new RegExp(`HTTP ${status}`), `${peer}: ${status}`);
const from = (address) => ({ headers: { "x-forwarded-for": address } });
const room = (n) => `room-number-${String(n).padStart(8, "0")}`;

// Stops the clock the budgets refill by, so a step decides how much time passes.
function freeze() {
  let now = Math.ceil(performance.now()); // whole milliseconds, so refills come out exact
  const clock = mock.method(performance, "now", () => now);
  return { advance: (ms) => { now += ms; }, restore: () => clock.mock.restore() };
}

// A valid frame of exactly this many bytes.
function padded(message, size) {
  const empty = JSON.stringify({ ...message, data: "" });
  return JSON.stringify({ ...message, data: "x".repeat(size - empty.length) });
}
const step = (text) => console.log(`ok ${text}`);
let child;
try {
  const main = await start(ROOMY);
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

  await refused(409, main.ws, "alice");
  await bob.quiet(); // neither join nor leave
  await alice.quiet(); // still open
  bob.send({ type: "signal", to: "alice", data: "again" });
  assert.deepEqual(await alice.next(), { type: "signal", from: "bobby", data: "again" });
  assert.deepEqual(await main.health(), { ok: true, rooms: 2, peers: 3 });
  step("a connected peerId is refused with 409; the first connection keeps its place and routing");

  await alice.close();
  assert.deepEqual(await bob.next(), { type: "leave", peer: "alice" });
  const returned = await join(main.ws, "alice");
  assert.deepEqual(await bob.next(), { type: "join", peer: "alice" });
  await returned.close();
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
  await refused(409, main.ws, "peer-0");
  await crowd[0].quiet();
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

  let time = freeze();
  const chatty = await join(main.ws, "chatty");
  await small.next();
  for (let i = 0; i < 130; i += 1) chatty.send({ type: "ping" });
  for (let i = 0; i < 100; i += 1) assert.deepEqual(await chatty.next(), { type: "pong" }, "the burst is allowed");
  for (let i = 0; i < 10; i += 1) assert.deepEqual(await chatty.next(), error("rate-limited"), "then limited");
  time.advance(20);
  await chatty.quiet(); // one token back, and the 20 other refusals were not answered
  for (let i = 0; i < 400; i += 1) chatty.send({ type: "ping" });
  assert.equal(await chatty.closed(), 4008);
  assert.deepEqual(await small.next(), { type: "leave", peer: "chatty" });
  time.restore();
  step("rate limit answers rate-limited and persistent abuse closes with 4008");

  const noisy = await join(main.ws, "noisy");
  await small.next();
  time = freeze();
  for (let i = 0; i < 50; i += 1) noisy.send("{broken");
  for (let i = 0; i < 10; i += 1) assert.deepEqual(await noisy.next(), error("bad-message"));
  await noisy.quiet();
  time.advance(1000);
  noisy.send("{broken");
  noisy.send("{broken");
  assert.deepEqual(await noisy.next(), error("bad-message"));
  await noisy.quiet();
  await noisy.close();
  assert.deepEqual(await small.next(), { type: "leave", peer: "noisy" });
  time.restore();
  step("repeated errors: a burst of 10, then one a second");

  for (const kind of ["ping", "pong"]) {
    time = freeze();
    const control = await join(main.ws, "control");
    await small.next();
    let pongs = 0;
    control.ws.on("pong", () => { pongs += 1; });
    for (let i = 0; i < 100; i += 1) control.ws[kind]();
    control.send({ type: "ping" });
    assert.deepEqual(await control.next(), error("rate-limited"), `${kind} frames use the message budget`);
    if (kind === "ping") await eventually(() => pongs === 100, "a pong for each ping within the burst");
    for (let i = 0; i < 100; i += 1) control.ws[kind]();
    assert.equal(await control.closed(), 4008);
    assert.equal(pongs, kind === "ping" ? 100 : 0, "no pong beyond the burst");
    assert.deepEqual(await small.next(), { type: "leave", peer: "control" });
    time.restore();
  }
  step("WebSocket ping and pong frames are rate limited");
  await small.close();

  // A generous byte budget, so only the queues can stop this flood.
  const flooded = await start({ ...ROOMY, ...UNMETERED });
  const stuck = await connect(flooded.ws, "stuck");
  await stuck.next();
  const watcher = await join(flooded.ws, "watcher");
  await stuck.next();
  stuck.ws.pause();
  const senders = [watcher];
  for (let i = 0; i < 3; i += 1) {
    const sender = await connect(flooded.ws, `flood-${i}`);
    await sender.next();
    for (const other of senders) await other.next();
    senders.push(sender);
  }
  const data = "x".repeat(60 * 1024);
  for (const sender of senders) for (let i = 0; i < 90; i += 1) sender.send({ type: "signal", to: "stuck", data });
  let message;
  do message = await watcher.next(); while (message.type !== "leave");
  assert.equal(message.peer, "stuck");
  for (const socket of [stuck, ...senders]) socket.ws.terminate();
  await eventually(async () => (await flooded.health()).rooms === 0, "flooded room is removed");
  step("a peer that stops reading is dropped before its backlog grows without bound");

  // Only the limit for all queues together can act here.
  const crowded = await start({ ...ROOMY, ...UNMETERED, maxQueuedBytes: MiB, maxSocketQueuedBytes: 512 * MiB });
  const idle = await join(crowded.ws, "idle");
  const healthy = await join(crowded.ws, "healthy");
  const source = await join(crowded.ws, "source");
  await idle.next();
  await idle.next();
  await healthy.next();
  idle.ws.pause();
  for (let i = 0; i < 90; i += 1) source.send({ type: "signal", to: "idle", data });
  assert.deepEqual(await healthy.next(), { type: "leave", peer: "idle" });
  assert.deepEqual(await source.next(), { type: "leave", peer: "idle" });
  for (let i = 0; i < 5; i += 1) assert.deepEqual(await source.next(), error("unknown-peer"));
  // The dropped backlog is given back: far more than the limit still gets through.
  time = freeze();
  time.advance(2000);
  for (let i = 0; i < 40; i += 1) {
    source.send({ type: "signal", to: "healthy", data });
    assert.equal((await healthy.next()).data.length, data.length);
  }
  time.restore();
  idle.ws.terminate();
  step("queued output is capped across all sockets, and the largest backlog is dropped first");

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

  // ---- Admission, contract section 7.1 ----

  const full = await start(ROOMY);
  const seats = [];
  for (let i = 0; i < 256; i += 1) seats.push(await join(full.ws, `seat-${i}`, { room: room(Math.floor(i / 16)) }));
  await refused(503, full.ws, "one-more", { room: room(99) });
  await seats[255].close();
  await eventually(async () => (await full.health()).peers === 255, "a seat is freed");
  await join(full.ws, "one-more", { room: room(99) });
  for (const seat of seats) seat.ws.terminate();
  step("256 sockets by default, then 503");

  const narrow = await start({ maxConnections: 2 });
  const stays = await join(narrow.ws, "stays");
  const lingers = await join(narrow.ws, "lingers");
  await stays.next();
  lingers.send("x".repeat(64 * KiB + 1));
  lingers.ws.pause(); // never answers the close
  assert.deepEqual(await stays.next(), { type: "leave", peer: "lingers" });
  await refused(503, narrow.ws, "waiting");
  lingers.ws.terminate();
  await eventually(async () => {
    try { await join(narrow.ws, "waiting"); return true; } catch { return false; }
  }, "the seat is free once the socket is really closed");
  step("a socket that is still closing counts against maxConnections");

  const shared = await start({ upgradeBurst: 1000 });
  const mine = [];
  for (let i = 0; i < 32; i += 1) mine.push(await join(shared.ws, `tab-${i}`, { room: room(i % 3) }));
  await refused(429, shared.ws, "tab-32", { room: room(2) });
  await mine[0].close();
  await eventually(async () => (await shared.health()).peers === 31, "a socket is freed");
  await join(shared.ws, "tab-32", { room: room(2) });
  step("32 sockets per source address, then 429");

  time = freeze();
  const eager = await start();
  for (let i = 0; i < 20; i += 1) await join(eager.ws, `try-${i}`, { room: room(i % 2) });
  await refused(429, eager.ws, "try-20", { room: room(1) });
  time.advance(200);
  await join(eager.ws, "try-20", { room: room(1) });
  await refused(429, eager.ws, "try-21", { room: room(1) });
  time.advance(1000);
  // A refused upgrade is an upgrade too.
  for (let i = 0; i < 5; i += 1) await refused(409, eager.ws, "try-0", { room: room(0) });
  await refused(429, eager.ws, "try-21", { room: room(1) });
  time.restore();
  step("upgrades per source: burst 20, then 5 a second, then 429");

  time = freeze();
  const nomad = await start();
  for (let i = 0; i < 5; i += 1) await join(nomad.ws, "first", { room: room(i) });
  await refused(429, nomad.ws, "first", { room: room(5) });
  await join(nomad.ws, "second", { room: room(0) }); // an existing room is not a new one
  time.advance(29000);
  await refused(429, nomad.ws, "first", { room: room(5) });
  time.advance(1100);
  await join(nomad.ws, "first", { room: room(5) });
  await refused(429, nomad.ws, "first", { room: room(6) });
  time.restore();
  step("new rooms per source: burst 5, then 2 a minute, then 429");

  const direct = await start({ newRoomBurst: 1 });
  await join(direct.ws, "first", { room: room(1), ...from("203.0.113.1") });
  await refused(429, direct.ws, "first", { room: room(2), ...from("203.0.113.2") });
  for (const trustedProxies of [["127.0.0.1", "10.0.0.0/8"], [" 127.0.0.0/8 ", "10.0.0.0/8", ""]]) {
    const proxied = await start({ newRoomBurst: 1, trustedProxies });
    let n = 0;
    const open = (address) => join(proxied.ws, "first", { room: room((n += 1)), ...from(address) });
    const limited = (address) => refused(429, proxied.ws, "first", { room: room((n += 1)), ...from(address) });
    await open("203.0.113.1");
    await open("203.0.113.2");
    await limited("203.0.113.1");
    await limited("198.51.100.7, 203.0.113.1"); // the left part is the client's own claim
    await limited("203.0.113.2, 10.1.2.3"); // through two trusted proxies
    await limited("::ffff:203.0.113.2");
    await open("2001:db8::1");
    await open("not-an-address"); // charged to the proxy itself
    await limited("");
    await limited("203.0.113.9, unknown");
  }
  step("X-Forwarded-For counts only from trusted proxies, read from the right");

  // ---- Byte budgets ----

  time = freeze();
  const metered = await start();
  const heavy = await join(metered.ws, "heavy");
  const sink = await join(metered.ws, "sinks");
  await heavy.next();
  const chunk = padded({ type: "signal", to: "sinks" }, 64 * KiB);
  for (let i = 0; i < 8; i += 1) heavy.send(chunk);
  for (let i = 0; i < 8; i += 1) assert.equal((await sink.next()).from, "heavy", "512 KiB burst");
  heavy.send(chunk);
  assert.deepEqual(await heavy.next(), error("rate-limited"));
  await sink.quiet();
  time.advance(250);
  heavy.send(chunk);
  assert.equal((await sink.next()).from, "heavy", "256 KiB a second");
  for (let i = 0; i < 100; i += 1) heavy.send(chunk);
  assert.equal(await heavy.closed(), 4008);
  assert.deepEqual(await sink.next(), { type: "leave", peer: "heavy" });
  time.restore();
  step("each sender has 256 KiB a second with a burst of 512 KiB");

  time = freeze();
  const busy = await start(ROOMY);
  const bulk = padded({ type: "ping" }, 64 * KiB);
  const bulkSenders = [];
  for (let i = 0; i < 33; i += 1) bulkSenders.push(await join(busy.ws, `bulk-${i}`, { room: room(i) }));
  for (const sender of bulkSenders.slice(0, 32)) {
    for (let i = 0; i < 8; i += 1) sender.send(bulk);
    for (let i = 0; i < 8; i += 1) assert.deepEqual(await sender.next(), { type: "pong" });
  }
  const late = bulkSenders[32];
  // Its own budget is untouched: only the shared one is spent.
  for (let i = 0; i < 4; i += 1) late.send(bulk);
  for (let i = 0; i < 4; i += 1) assert.deepEqual(await late.next(), error("rate-limited"));
  time.advance(8);
  late.send(bulk);
  assert.deepEqual(await late.next(), { type: "pong" }, "8 MiB a second");
  time.restore();
  step("the instance takes 8 MiB a second with a burst of 16 MiB");

  time = freeze();
  const narrowOut = await start({ instanceByteBurst: 128 * KiB });
  const giver = await join(narrowOut.ws, "giver");
  const taker = await join(narrowOut.ws, "taker");
  await giver.next();
  for (let i = 0; i < 2; i += 1) giver.send(padded({ type: "signal", to: "taker" }, 64 * KiB));
  assert.equal((await taker.next()).from, "giver");
  assert.deepEqual(await giver.next(), error("rate-limited"));
  time.advance(1); // both frames also emptied the inbound budget
  await taker.quiet();
  time.restore();
  step("outbound bytes have their own instance budget");

  // ---- Settings ----

  for (const options of [
    { port: -1 }, { port: 65536 }, { maxRooms: 0 }, { maxRooms: 1.5 }, { maxConnections: 0 }, { maxConnections: "10" },
    { maxConnections: NaN }, { maxConnections: Infinity }, { maxPerSource: 0 }, { upgradesPerSecond: 0 }, { upgradeBurst: 0 },
    { newRoomsPerMinute: 0 }, { newRoomBurst: 0 }, { senderByteBurst: 64 * KiB }, { maxQueuedBytes: 0 },
  ]) assert.throws(() => createSignalServer(options), /must be a whole number/, Object.keys(options)[0]);
  for (const origin of [
    "null", "*", "https://*.example", "app.example", "http://app.example", "http://127.0.0.1", "wss://app.example",
    "https://user@app.example", "https://user:pass@app.example", "https://app.example/path", "https://app.example?x=1",
    "https://app.example#x", "https://app.example//", "https://app.example:70000", "https://", "https://a.example https://b.example",
  ]) assert.throws(() => createSignalServer({ origins: [origin] }), /SIGNAL_ORIGINS/, origin);
  for (const proxy of ["proxy.example", "10.0.0.0/33", "10.0.0.0/0", "10.0.0.0/", "10.0.0.0/8/8", "::1/129", "*"]) {
    assert.throws(() => createSignalServer({ trustedProxies: [proxy] }), /SIGNAL_TRUSTED_PROXIES/, proxy);
  }
  const spelled = await start({ origins: ["https://App.Example:443", "http://localhost:3000", "http://localhost"] });
  for (const origin of ["https://app.example", "http://localhost:3000", "http://localhost"]) {
    await (await join(spelled.ws, "friend", { origin })).close();
    await eventually(async () => (await spelled.health()).peers === 0, "friend has left");
  }
  step("options are bounded whole numbers; origins and proxies are parsed strictly");

  for (const [variable, value] of [
    ["PORT", "http"], ["SIGNAL_MAX_ROOMS", "0"], ["SIGNAL_MAX_CONNECTIONS", "1e3"], ["SIGNAL_MAX_CONNECTIONS", "-1"],
    ["SIGNAL_MAX_CONNECTIONS_PER_SOURCE", "many"], ["SIGNAL_UPGRADES_PER_SECOND", "0"], ["SIGNAL_UPGRADE_BURST", "2.5"],
    ["SIGNAL_NEW_ROOMS_PER_MINUTE", " 2"], ["SIGNAL_NEW_ROOM_BURST", "999999999"], ["SIGNAL_ORIGINS", ","],
    ["SIGNAL_ORIGINS", "http://app.example"], ["SIGNAL_TRUSTED_PROXIES", "localhost"],
  ]) {
    const run = spawnSync(process.execPath, [SERVER], {
      encoding: "utf8", timeout: 5000, windowsHide: true, env: { ...process.env, PORT: "0", HOST: "127.0.0.1", [variable]: value },
    });
    assert.equal(run.status, 1, `${variable}=${value} stops the start`);
    assert.match(run.stderr, new RegExp(variable), `${variable}=${value}`);
  }
  step("invalid environment settings stop the start and name the variable");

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

  child = spawn(process.execPath, [SERVER], {
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", SIGNAL_ORIGINS: "https://app.example", SIGNAL_MAX_ROOMS: "",
      SIGNAL_MAX_CONNECTIONS: "1", SIGNAL_TRUSTED_PROXIES: "127.0.0.1, ::1" },
  });
  const exited = new Promise((resolve) => child.once("close", resolve));
  const [line] = await within(once(child.stdout, "data"), "startup line");
  const port = /port (\d+)/.exec(line)[1];
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/health`)).json(), { ok: true, rooms: 0, peers: 0 });
  await assert.rejects(connect(`ws://127.0.0.1:${port}`, "stranger", { origin: "https://evil.example" }), /HTTP 403/);
  const served = await connect(`ws://127.0.0.1:${port}`, "friend", { origin: "https://app.example" });
  await served.next();
  await refused(503, `ws://127.0.0.1:${port}`, "other", { origin: "https://app.example" });
  const code = await stopServer(child, exited);
  child = null;
  if (process.platform !== "win32") assert.equal(code, 0, "graceful shutdown");
  assert.equal(await served.closed(), 1001);
  step("run directly: reads the environment, serves, and shuts down cleanly on SIGTERM");

  console.log("Signal relay tests passed");
} finally {
  mock.timers.reset();
  mock.restoreAll();
  for (const ws of sockets) ws.terminate();
  await Promise.all(relays.map((relay) => relay.close()));
  child?.kill("SIGKILL");
}
