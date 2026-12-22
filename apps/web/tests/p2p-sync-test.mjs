// Peer-to-peer board sync: message handling and convergence.
// node tests/p2p-sync-test.mjs [seeds] [firstSeed]
import assert from "node:assert/strict";
import { applyChanges, mergeSettings, newerChanges, normalize } from "../dist/site/app/src/board-merge.js";
import { createBoardSync } from "../dist/site/app/src/p2p-sync.js";

const BOARD = "b_test";
const MiB = 1024 * 1024;

// ------------------------------------------------------------------ fakes

/** A Room (protocol section 3) that records what it sends. */
class FakeRoom {
  constructor(self = "peer-self") {
    this.self = self;
    this.id = "room";
    this.peers = new Map();
    this.handlers = new Map();
    this.sent = [];
    this.buffered = 0;
  }
  on(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(fn);
    return () => this.handlers.get(event).delete(fn);
  }
  emit(event, ...args) { for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args); }
  send(to, message) { this.sent.push({ to, message: JSON.parse(JSON.stringify(message)) }); return true; }
  bufferedAmount() { return this.buffered; }
  open(peer) { this.peers.set(peer, { open: true }); this.emit("peer:open", peer); }
  deliver(from, message) { this.emit("message", { from, message: JSON.parse(JSON.stringify(message)) }); }
  ofType(type) { return this.sent.filter((entry) => entry.message.type === type); }
}

const doc = (contents = {}) => normalize({ id: BOARD, name: "Test", objects: {}, strokes: {}, deleted: {}, settings: { background: "dots" }, ...contents });
const note = (id, updatedAt, text = id) => ({ id, type: "note", x: 0, y: 0, text, updatedAt });

/** A sync engine over a FakeRoom with a plain local board, as integration wires it. */
function harness({ board = doc(), self = "peer-self", ...options } = {}) {
  const room = new FakeRoom(self);
  const calls = { applyRemote: [], onBoard: [], onPresence: [], onPeerLeft: [], onRename: [] };
  const local = { board };
  const sync = createBoardSync({
    room,
    boardId: BOARD,
    me: () => ({ name: "Sam", color: "#123456" }),
    getBoard: () => local.board,
    applyRemote: (changes) => { calls.applyRemote.push(structuredClone(changes)); applyChanges(local.board, structuredClone(changes)); },
    onBoard: (value) => { calls.onBoard.push(value); },
    onPresence: (peer, presence) => calls.onPresence.push([peer, presence]),
    onPeerLeft: (peer) => calls.onPeerLeft.push(peer),
    onRename: (name) => calls.onRename.push(name),
    ...options,
  });
  calls.applyRemote.length = 0; // creation stamps unstamped settings; tested below
  return { room, sync, calls, local };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------ merge rules

test("equal updatedAt resolves the same way in either order", () => {
  const a = note("n", 5, "from a"), b = note("n", 5, "from b");
  const left = doc({ objects: { n: a } }), right = doc({ objects: { n: b } });
  applyChanges(left, { objects: { n: structuredClone(b) } });
  applyChanges(right, { objects: { n: structuredClone(a) } });
  assert.deepEqual(left, right);
});

test("a delete beats an update of the same age, in either order", () => {
  const left = doc({ objects: { n: note("n", 5) } }), right = doc({ objects: { n: note("n", 4) } });
  applyChanges(left, { deleted: { n: 5 } });
  applyChanges(right, { deleted: { n: 5 } });
  applyChanges(right, { objects: { n: note("n", 5) } });
  assert.deepEqual(left, right);
  assert.equal(left.objects.n, undefined);
});

test("a re-add after a delete drops the tombstone, and a stale tombstone stays out", () => {
  const board = doc({ objects: { n: note("n", 1) } });
  applyChanges(board, { deleted: { n: 2 } });
  applyChanges(board, { objects: { n: note("n", 3) } });
  assert.equal(board.deleted.n, undefined);
  applyChanges(board, { deleted: { n: 2 } });
  assert.equal(board.deleted.n, undefined, "a replayed older delete is not recorded");
  assert.ok(board.objects.n);
});

test("unstamped settings still merge key by key (server edition)", () => {
  assert.deepEqual(mergeSettings({ background: "dots", grid: 8 }, { background: "ruled" }), { background: "ruled", grid: 8 });
  assert.deepEqual(mergeSettings({ background: "grid", updatedAt: 9 }, { background: "ruled", updatedAt: 3 }), { background: "grid", updatedAt: 9 });
  assert.deepEqual(mergeSettings({ background: "grid" }, { background: "ruled", updatedAt: 3 }), { background: "ruled", updatedAt: 3 });
});

test("newerChanges keeps only what would change the board", () => {
  const board = doc({ objects: { a: note("a", 5), b: note("b", 5) }, deleted: { c: 9 } });
  const changes = newerChanges(board, { objects: { a: note("a", 4), b: note("b", 6), c: note("c", 8) }, deleted: { a: 3 } });
  assert.deepEqual(Object.keys(changes.objects), ["b"]);
  assert.deepEqual(changes.deleted, {});
  assert.equal(newerChanges(board, { objects: { a: note("a", 5) } }), null);
});

// ---------------------------------------------------------------- messages

test("hello goes to each peer on peer:open, and to peers already open", () => {
  const room = new FakeRoom();
  room.peers.set("early", { open: true });
  room.peers.set("closed", { open: false });
  const board = doc({ objects: { a: note("a", 1) } });
  createBoardSync({ room, boardId: BOARD, me: () => ({ name: "Sam", color: "#111111" }), getBoard: () => board, applyRemote: (c) => applyChanges(board, c) });
  room.open("late");
  const hellos = room.ofType("hello");
  assert.deepEqual(hellos.map((entry) => entry.to), ["early", "late"]);
  const { message } = hellos[0];
  assert.equal(message.boardId, BOARD);
  assert.equal(message.version, 1);
  assert.equal(message.name, "Sam");
  assert.equal(message.color, "#111111");
  assert.deepEqual(message.board.objects, board.objects);
});

test("a hello board merges in, and both sides converge", () => {
  const left = harness({ self: "aaaa", board: doc({ objects: { a: note("a", 5), shared: note("shared", 1, "old") } }) });
  const right = harness({ self: "bbbb", board: doc({ objects: { b: note("b", 5), shared: note("shared", 2, "new") } }) });
  left.room.open("bbbb");
  right.room.open("aaaa");
  right.room.deliver("aaaa", left.room.ofType("hello")[0].message);
  left.room.deliver("bbbb", right.room.ofType("hello")[0].message);
  assert.deepEqual(left.local.board, right.local.board);
  assert.equal(left.local.board.objects.shared.text, "new");
  assert.deepEqual(left.sync.peers().get("bbbb"), { name: "Sam", color: "#123456", ready: true });
});

test("ops apply once; duplicates and replays change nothing", () => {
  const { room, calls, local } = harness();
  const ops = { type: "ops", boardId: BOARD, ops: { objects: { n: note("n", 10, "v1") }, strokes: {}, deleted: {} } };
  room.deliver("other", ops);
  room.deliver("other", ops);
  assert.equal(calls.applyRemote.length, 1);
  room.deliver("other", { type: "ops", boardId: BOARD, ops: { objects: { n: note("n", 11, "v2") } } });
  room.deliver("other", ops); // replayed late
  assert.equal(local.board.objects.n.text, "v2");
  assert.equal(calls.applyRemote.length, 2);
  room.deliver("other", { type: "ops", boardId: BOARD, ops: { deleted: { n: 12 } } });
  room.deliver("other", { type: "ops", boardId: BOARD, ops: { deleted: { n: 12 } } });
  assert.equal(local.board.objects.n, undefined);
  assert.equal(calls.applyRemote.length, 3);
});

test("messages for another board, from self, of unknown type or refused by validate are ignored", () => {
  const { room, calls, local } = harness({ validate: (message) => (message.ops?.objects?.evil ? null : message) });
  const before = structuredClone(local.board);
  const foreign = { boardId: "b_other" };
  room.deliver("other", { ...foreign, type: "ops", ops: { objects: { x: note("x", 9) } } });
  room.deliver("other", { ...foreign, type: "hello", version: 1, name: "X", board: doc({ id: "b_other", objects: { x: note("x", 9) } }) });
  room.deliver("other", { ...foreign, type: "presence", x: 1 });
  room.deliver("other", { ...foreign, type: "rename", name: "Hijack", at: 1e15 });
  room.deliver("other", { ...foreign, type: "bye" });
  room.deliver("other", { type: "ops", ops: { objects: { x: note("x", 9) } } });
  room.deliver("other", { type: "teleport", boardId: BOARD });
  room.deliver("peer-self", { type: "ops", boardId: BOARD, ops: { objects: { x: note("x", 9) } } });
  room.deliver("other", { type: "ops", boardId: BOARD, ops: { objects: { evil: note("evil", 9) } } });
  room.deliver("other", null);
  room.deliver("other", { type: "ops", boardId: BOARD, ops: "nope" });
  assert.deepEqual(local.board, before);
  for (const list of Object.values(calls)) assert.equal(list.length, 0);
});

test("presence reaches onPresence with the channel's peer id", () => {
  const { room, sync, calls } = harness();
  room.deliver("other", { type: "presence", boardId: BOARD, id: "spoofed", name: "Ana", color: "#00ff00", x: 4, y: 5 });
  assert.deepEqual(calls.onPresence, [["other", { id: "other", name: "Ana", color: "#00ff00", x: 4, y: 5 }]]);
  assert.equal(sync.peers().get("other").name, "Ana");
  sync.sendPresence({ type: "presence", x: 1, name: "Sam", color: "#123456" });
  assert.deepEqual(room.ofType("presence").at(-1).message, { type: "presence", boardId: BOARD, x: 1, name: "Sam", color: "#123456", id: "peer-self" });
});

test("rename: newest at wins, ties go to the name, replays do nothing", () => {
  const { room, sync, calls } = harness({ clock: { now: () => 100, setTimeout, clearTimeout } });
  room.deliver("other", { type: "rename", boardId: BOARD, name: "Plans", at: 50 });
  room.deliver("other", { type: "rename", boardId: BOARD, name: "Plans", at: 50 });
  room.deliver("other", { type: "rename", boardId: BOARD, name: "Older", at: 40 });
  room.deliver("other", { type: "rename", boardId: BOARD, name: "Alpha", at: 50 });
  room.deliver("other", { type: "rename", boardId: BOARD, name: "Zed", at: 50 });
  assert.deepEqual(calls.onRename, ["Plans", "Zed"]);
  sync.sendRename("Mine");
  assert.deepEqual(room.ofType("rename").at(-1).message, { type: "rename", boardId: BOARD, name: "Mine", at: 100 });
  room.deliver("other", { type: "rename", boardId: BOARD, name: "Late", at: 99 });
  assert.deepEqual(calls.onRename, ["Plans", "Zed"], "an older remote rename loses to ours");
  sync.sendRename("Again");
  assert.equal(room.ofType("rename").at(-1).message.at, 101, "a rename in the same millisecond still moves forward");
});

test("bye and peer:close report a departure once", () => {
  const { room, sync, calls } = harness();
  room.open("other");
  room.deliver("other", { type: "hello", boardId: BOARD, version: 1, name: "Ana", color: "#00ff00", board: doc() });
  room.deliver("other", { type: "bye", boardId: BOARD });
  room.emit("peer:close", "other");
  assert.deepEqual(calls.onPeerLeft, ["other"]);
  assert.equal(sync.peers().size, 0);
  room.open("third");
  room.emit("peer:close", "third");
  assert.deepEqual(calls.onPeerLeft, ["other", "third"]);
});

test("a guest without the board gets it from the first hello, then later updates", async () => {
  const { room, calls, local } = harness({ board: null });
  room.open("host");
  assert.equal(room.ofType("hello")[0].message.board, null, "a guest has no board to offer yet");
  room.deliver("second", { type: "ops", boardId: BOARD, ops: { objects: { early: note("early", 4) } } });
  const board = doc({ objects: { a: note("a", 5) }, settings: { background: "grid", updatedAt: 0 } });
  room.deliver("host", { type: "hello", boardId: BOARD, version: 1, name: "Host", color: "#000000", board });
  assert.equal(calls.onBoard.length, 1);
  assert.deepEqual(Object.keys(calls.onBoard[0].objects).sort(), ["a", "early"], "updates that beat the hello are kept");
  // The app stores and opens it asynchronously; edits keep arriving meanwhile.
  room.deliver("host", { type: "ops", boardId: BOARD, ops: { objects: { b: note("b", 6) } } });
  room.deliver("second", { type: "hello", boardId: BOARD, version: 1, name: "Other", color: "#000000", board: doc({ objects: { c: note("c", 7) } }) });
  assert.equal(calls.onBoard.length, 1, "only the first hello opens the board");
  assert.ok(room.ofType("hello").at(-1).message.board, "the peer greeted with no board now gets one");
  local.board = structuredClone(calls.onBoard[0]);
  await wait(120);
  assert.deepEqual(Object.keys(local.board.objects).sort(), ["a", "b", "c", "early"]);
  assert.equal(local.board.settings.background, "grid");
  room.open("late");
  assert.ok(room.ofType("hello").at(-1).message.board.objects.c, "it now offers the board");
});

test("a local write older than one already seen is stamped past it", () => {
  // A peer whose clock runs an hour fast wrote this note; ours says it is earlier.
  const { room, sync, local } = harness({ board: doc({ objects: { n: note("n", 1000) } }) });
  room.deliver("fast", { type: "ops", boardId: BOARD, ops: { objects: { n: note("n", 3_600_000, "fast clock") } } });
  local.board.objects.n = { ...local.board.objects.n, text: "my later edit", updatedAt: 2000 };
  sync.sendOps({ objects: { n: local.board.objects.n }, strokes: {}, deleted: {} });
  const sent = room.ofType("ops").at(-1).message.ops.objects.n;
  assert.equal(sent.text, "my later edit");
  assert.equal(sent.updatedAt, 3_600_001);
  assert.deepEqual(local.board.objects.n, sent, "the local copy holds what peers got");
  delete local.board.objects.n;
  local.board.deleted.n = 2500;
  sync.sendOps({ objects: {}, strokes: {}, deleted: { n: 2500 } });
  assert.equal(room.ofType("ops").at(-1).message.ops.deleted.n, 3_600_002);
  assert.equal(local.board.deleted.n, 3_600_002);
});

test("settings carry a stamp and the newest wins", () => {
  let now = 500;
  const { room, sync, local } = harness({ clock: { now: () => now, setTimeout, clearTimeout } });
  assert.equal(local.board.settings.updatedAt, 0, "unstamped settings are stamped as oldest");
  local.board.settings = { ...local.board.settings, background: "grid" };
  sync.sendOps({ objects: {}, strokes: {}, deleted: {}, settings: local.board.settings });
  assert.deepEqual(room.ofType("ops").at(-1).message.ops.settings, { background: "grid", updatedAt: 500 });
  room.deliver("other", { type: "ops", boardId: BOARD, ops: { settings: { background: "ruled", updatedAt: 400 } } });
  assert.equal(local.board.settings.background, "grid");
  room.deliver("other", { type: "ops", boardId: BOARD, ops: { settings: { background: "ruled", updatedAt: 900 } } });
  assert.equal(local.board.settings.background, "ruled");
  now = 600; // our clock is behind theirs, but this change came after
  local.board.settings = { ...local.board.settings, background: "plain" };
  sync.sendOps({ objects: {}, strokes: {}, deleted: {}, settings: local.board.settings });
  assert.equal(room.ofType("ops").at(-1).message.ops.settings.updatedAt, 901);
  assert.equal(local.board.settings.background, "plain");
});

test("backpressure coalesces queued ops per id until the buffer drains", async () => {
  const { room, sync } = harness();
  room.buffered = 2 * MiB;
  for (let i = 1; i <= 50; i++) sync.sendOps({ objects: { n: note("n", i, `v${i}`), [`o${i % 3}`]: note(`o${i % 3}`, i) }, strokes: {}, deleted: {} });
  sync.sendOps({ objects: {}, strokes: {}, deleted: { o0: 100 } });
  sync.sendOps({ objects: {}, strokes: {}, deleted: {}, settings: { background: "grid" } });
  await wait(120);
  assert.equal(room.ofType("ops").length, 0, "nothing goes out while the buffer is full");
  room.buffered = 0;
  await wait(120);
  const sent = room.ofType("ops");
  assert.equal(sent.length, 1, "one combined message");
  const { ops } = sent[0].message;
  assert.equal(ops.objects.n.text, "v50");
  assert.deepEqual(Object.keys(ops.objects).sort(), ["n", "o1", "o2"]);
  assert.equal(ops.deleted.o0, 100);
  assert.equal(ops.settings.background, "grid");
  sync.sendOps({ objects: { m: note("m", 1) }, strokes: {}, deleted: {} });
  assert.equal(room.ofType("ops").length, 2, "sends directly again once drained");
});

test("close flushes queued ops, says bye, and stops", () => {
  const { room, sync } = harness();
  room.buffered = 2 * MiB;
  sync.sendOps({ objects: { n: note("n", 1) }, strokes: {}, deleted: {} });
  sync.close();
  assert.deepEqual(room.sent.slice(-2).map((entry) => entry.message.type), ["ops", "bye"]);
  sync.sendOps({ objects: { m: note("m", 2) }, strokes: {}, deleted: {} });
  room.open("late");
  room.deliver("other", { type: "ops", boardId: BOARD, ops: { objects: { x: note("x", 3) } } });
  assert.equal(room.sent.length, 2);
});

// ---------------------------------------------------------- convergence

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Virtual time: events run in time order, ties in the order scheduled. */
class Scheduler {
  constructor() { this.time = 0; this.queue = []; this.seq = 0; }
  at(delay, fn) {
    const event = { time: this.time + delay, seq: this.seq++, fn, cancelled: false };
    let i = this.queue.length;
    while (i > 0 && (this.queue[i - 1].time > event.time || (this.queue[i - 1].time === event.time && this.queue[i - 1].seq > event.seq))) i--;
    this.queue.splice(i, 0, event);
    return event;
  }
  step() {
    const event = this.queue.shift();
    if (!event) return false;
    this.time = Math.max(this.time, event.time);
    if (!event.cancelled) event.fn();
    return true;
  }
}

function simulate(seed) {
  const random = rng(seed);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const chance = (p) => random() < p;
  const clock = new Scheduler();
  clock.time = 1_766_000_000_000; // a real epoch time: clocks never read below zero
  const count = 3 + Math.floor(random() * 3);
  const objectIds = Array.from({ length: 10 }, (_, i) => `no${i}`);
  const strokeIds = Array.from({ length: 6 }, (_, i) => `ink${i}`);
  const links = new Map(); // "a|b" -> session number while open
  const sessions = { next: 1 };
  const history = []; // delivered messages, for late replays
  const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

  const seedBoard = doc({ objects: { no0: note("no0", 1, "seed") } });
  const replicas = Array.from({ length: count }, (_, index) => {
    const id = `peer${index}`;
    // Skewed clocks: some agree exactly (more ties), some are far apart.
    const skew = pick([0, 0, 3, -7, 60_000, -3_600_000, 3_600_000, Math.floor(random() * 10_000)]);
    const room = new FakeRoom(id);
    room.send = (to, message) => {
      const raw = JSON.stringify(message);
      for (const other of replicas) {
        if (other.id === id || (to && to !== other.id)) continue;
        const session = links.get(key(id, other.id));
        if (!session) continue;
        transmit(id, other, raw, session);
      }
      return true;
    };
    return { id, skew, room, board: index === 0 || chance(0.3) ? structuredClone(seedBoard) : null, online: true, sync: null };
  });

  function transmit(from, to, raw, session) {
    const copies = chance(0.1) ? 2 : 1; // duplicated frames
    for (let i = 0; i < copies; i++) {
      clock.at(Math.floor(random() * 40), () => {
        if (links.get(key(from, to.id)) !== session) return; // the channel closed under it
        history.push({ from, to, raw });
        to.room.emit("message", { from, message: JSON.parse(raw) });
      });
    }
  }

  function start(replica) {
    replica.sync = createBoardSync({
      room: replica.room,
      boardId: BOARD,
      me: () => ({ name: replica.id, color: "#123456" }),
      getBoard: () => replica.board,
      applyRemote: (changes) => applyChanges(replica.board, structuredClone(changes)),
      onBoard: (value) => {
        // Sometimes the app opens the board right away, sometimes a little later.
        if (chance(0.5)) replica.board = value;
        else clock.at(1 + Math.floor(random() * 30), () => { replica.board ??= value; });
      },
      clock: {
        now: () => clock.time + replica.skew,
        setTimeout: (fn, ms) => clock.at(ms, fn),
        clearTimeout: (event) => { if (event) event.cancelled = true; },
      },
    });
  }

  function connect(a, b) {
    if (links.has(key(a.id, b.id))) return;
    links.set(key(a.id, b.id), sessions.next++);
    for (const [self, other] of [[a, b], [b, a]]) {
      self.room.peers.set(other.id, { open: true });
      clock.at(Math.floor(random() * 5), () => {
        if (links.has(key(a.id, b.id))) self.room.emit("peer:open", other.id);
      });
    }
  }

  function disconnect(replica) {
    replica.online = false;
    for (const other of replicas) {
      if (!links.delete(key(replica.id, other.id))) continue;
      for (const [self, peer] of [[replica, other], [other, replica]]) {
        self.room.peers.delete(peer.id);
        self.room.emit("peer:close", peer.id);
      }
    }
  }

  function rejoin(replica) {
    replica.online = true;
    for (const other of replicas) if (other !== replica && other.online) connect(replica, other);
  }

  // The edits doc.js makes, then its save tick handing the ops to sync.
  function edit(replica) {
    const board = replica.board;
    const now = clock.time + replica.skew;
    const ops = { objects: {}, strokes: {}, deleted: {} };
    const roll = random();
    if (roll < 0.3) {
      const id = pick(objectIds);
      const before = board.objects[id];
      board.objects[id] = before
        ? { ...before, x: Math.floor(random() * 500), text: `${replica.id}@${now}`, updatedAt: now }
        : { ...note(id, now, `${replica.id} made`), createdAt: now };
      delete board.deleted[id];
      ops.objects[id] = board.objects[id];
    } else if (roll < 0.45) {
      const id = pick(objectIds);
      if (!board.objects[id]) return;
      delete board.objects[id];
      board.deleted[id] = now;
      ops.deleted[id] = now;
    } else if (roll < 0.65) {
      const id = pick(strokeIds); // also re-adds a deleted stroke, as undo does
      board.strokes[id] = { id, tool: "pen", points: [[random(), random()]], color: replica.id, createdAt: now, updatedAt: now };
      delete board.deleted[id];
      ops.strokes[id] = board.strokes[id];
    } else if (roll < 0.8) {
      const id = pick(strokeIds);
      if (!board.strokes[id]) return;
      delete board.strokes[id];
      board.deleted[id] = now;
      ops.deleted[id] = now;
    } else {
      board.settings = { background: "dots", ...board.settings, background: pick(["dots", "grid", "ruled", "plain"]), by: replica.id };
      ops.settings = board.settings;
    }
    replica.sync.sendOps(ops);
  }

  for (const replica of replicas) start(replica);
  for (let i = 0; i < count; i++) for (let j = i + 1; j < count; j++) connect(replicas[i], replicas[j]);

  const steps = 80 + Math.floor(random() * 120);
  for (let step = 0; step < steps; step++) {
    // Let the network run a little; time advances in coarse steps, so writes collide.
    for (let n = Math.floor(random() * 6); n > 0 && clock.step(); n--);
    if (chance(0.3)) clock.time += Math.floor(random() * 3);
    const replica = pick(replicas);
    if (chance(0.05)) (replica.online ? disconnect : rejoin)(replica);
    else if (chance(0.03) && history.length) {
      const old = pick(history); // a stale frame replayed long after
      if (links.has(key(old.from, old.to.id))) old.to.room.emit("message", { from: old.from, message: JSON.parse(old.raw) });
    } else if (replica.board) edit(replica);
  }

  // Quiescence: everyone back online, every frame and timer delivered.
  for (const replica of replicas) if (!replica.online) rejoin(replica);
  let guard = 0;
  while (clock.step()) if (++guard > 1e6) throw new Error("did not settle");

  const first = replicas[0].board;
  for (const replica of replicas) {
    assert.ok(replica.board, `${replica.id} has the board`);
    assert.deepStrictEqual(replica.board, first, `${replica.id} matches ${replicas[0].id}`);
    for (const id of Object.keys(replica.board.deleted)) {
      assert.ok(!replica.board.objects[id] && !replica.board.strokes[id], `${id} is not both live and deleted`);
    }
  }
}

// ------------------------------------------------------------------- run

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n${error.stack}`);
  }
}

const seeds = Number(process.argv[2]) || 600;
const firstSeed = Number(process.argv[3]) || 1;
let diverged = 0;
for (let seed = firstSeed; seed < firstSeed + seeds; seed++) {
  try {
    simulate(seed);
  } catch (error) {
    diverged += 1;
    if (diverged <= 3) console.error(`FAIL convergence seed ${seed} (rerun: node tests/p2p-sync-test.mjs 1 ${seed})\n${error.message}`);
  }
}
if (diverged) console.error(`${diverged}/${seeds} seeds diverged`);

if (failed || diverged) process.exit(1);
console.log(`PASS: ${tests.length} sync tests (hello, ops, presence, rename, bye, foreign boards, replays, guests, clock skew, settings, backpressure) and convergence over ${seeds} seeds`);
