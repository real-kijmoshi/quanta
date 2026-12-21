// Board sync over the peer mesh (docs/P2P_PROTOCOL.md section 4).
//
// There is no server to order writes, so every peer keeps a full copy and the
// copies converge by board-merge.js: per id, the newest `updatedAt` wins. Two
// things here keep that rule honest across devices whose clocks disagree:
//
// - A local write never goes out older than a version this peer has already
//   seen for the same id. doc.js stamps edits with Date.now(); if a peer with a
//   fast clock wrote the id at a later time, the edit is re-stamped just past
//   it (a Lamport step), applied locally too, so it wins everywhere as the user
//   expects instead of losing on every device but this one.
// - Settings get a stamp of their own, since doc.js does not give them one.
//
// `hello` carries the whole board, so a peer that missed ops while it was away
// catches up when the channel opens again.
import { applyChanges, newerChanges, normalize, stamp } from "./board-merge.js";

const PROTOCOL = 1;
const HIGH_WATER = 1024 * 1024; // section 5.2: coalesce above 1 MiB buffered
const DRAIN_POLL = 50;
const GUEST_WAIT = 30000;
const TYPES = new Set(["hello", "ops", "presence", "rename", "bye", "ack", "resync"]);

const emptyOps = () => ({ objects: {}, strokes: {}, deleted: {} });
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function createBoardSync({
  room,
  boardId,
  me = () => ({}),
  getBoard,
  applyRemote,
  onBoard = () => {},
  onError = () => {},
  onPresence = () => {},
  onPeerLeft = () => {},
  onRename = () => {},
  validate = (message) => message,
  // Not in the contract: lets tests run on virtual time and skewed clocks.
  clock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
}) {
  const peers = new Map();
  const known = new Map(); // id -> newest stamp seen, to keep local writes ahead
  let settingsAt = 0;
  let rename = { name: null, at: 0 };
  let queue = null; // ops held back while the channels are full
  let drainTimer = null;
  let guestDoc = null; // the board handed to onBoard, until getBoard() returns it
  let early = null; // updates a guest got before any board: kept, not dropped
  let guestTimer = null;
  const greetedEmpty = new Set(); // peers we said hello to before we had the board
  let closed = false;

  function learn(changes) {
    for (const kind of ["objects", "strokes"]) {
      for (const [id, value] of Object.entries(changes?.[kind] ?? {})) {
        if (record(value)) known.set(id, Math.max(known.get(id) ?? 0, stamp(value)));
      }
    }
    for (const [id, at] of Object.entries(changes?.deleted ?? {})) {
      known.set(id, Math.max(known.get(id) ?? 0, Number(at) || 0));
    }
    if (record(changes?.settings)) settingsAt = Math.max(settingsAt, stamp(changes.settings));
  }

  function peer(id) {
    if (!peers.has(id)) peers.set(id, { name: null, color: null, ready: false });
    return peers.get(id);
  }

  function send(to, type, payload) {
    if (closed && type !== "bye") return false;
    if (type === "ops" && to == null && peers.size) {
      for (const [id, entry] of peers) {
        const seq = entry.sent = (entry.sent ?? 0) + 1;
        const accepted = room.send(id, { ...payload, type, boardId, seq });
        if (!entry.repair) {
          entry.repair = clock.setTimeout(() => {
            entry.repair = null;
            if (!closed && peers.get(id) === entry && entry.acked !== entry.sent) sendHello(id);
          }, accepted ? 400 : 150);
        }
      }
      return true;
    }
    return room.send(to, { ...payload, type, boardId });
  }

  /** The board as a peer should see it: settings always stamped. */
  function wireBoard(doc) {
    if (!doc) return null;
    return { ...doc, settings: { ...doc.settings, updatedAt: stamp(doc.settings) } };
  }

  function sendHello(to) {
    const { name, color } = me() ?? {};
    const board = wireBoard(local());
    if (board) greetedEmpty.delete(to);
    else greetedEmpty.add(to);
    const payload = { name, color, board, version: PROTOCOL, seq: peer(to).sent ?? 0 };
    if (!send(to, "hello", payload)) onError("Could not send this board. Check your connection and the 32 MiB transfer limit.");
  }

  // While a guest's board is being opened, keep folding updates into our copy.
  function local() {
    const doc = getBoard();
    if (doc) {
      if (guestDoc) settleGuest(doc);
      return doc;
    }
    return guestDoc;
  }

  function settleGuest(doc) {
    const pending = guestDoc;
    guestDoc = null;
    clock.clearTimeout(guestTimer);
    const changes = newerChanges(doc, pending);
    if (changes) applyRemote(changes);
  }

  function watchGuest(started = clock.now()) {
    clock.clearTimeout(guestTimer);
    guestTimer = clock.setTimeout(() => {
      if (closed || !guestDoc) return;
      if (getBoard()) local();
      else if (clock.now() - started < GUEST_WAIT) watchGuest(started);
    }, DRAIN_POLL);
  }

  /** Merge remote changes into whichever copy we hold; replays change nothing. */
  function merge(changes) {
    learn(changes);
    const doc = getBoard();
    if (doc) {
      if (guestDoc) settleGuest(doc);
      const fresh = newerChanges(doc, changes);
      if (fresh) applyRemote(fresh);
    } else {
      // Ordered channels deliver hello first, but another peer's ops may beat it.
      applyChanges(guestDoc ?? (early ??= emptyOps()), structuredClone(changes));
    }
  }

  function receiveHello(from, message) {
    const entry = peer(from);
    if (typeof message.name === "string") entry.name = message.name;
    if (typeof message.color === "string") entry.color = message.color;
    entry.ready = true;
    if (message.version !== PROTOCOL || !record(message.board)) return;
    if (message.board.renamedAt) receiveRename({ name: message.board.name, at: message.board.renamedAt });
    if (!getBoard() && !guestDoc) {
      // A guest opening an invite: this is the board, stored by whoever listens.
      guestDoc = normalize(structuredClone(message.board));
      guestDoc.id = boardId;
      if (rename.at) Object.assign(guestDoc, { name: rename.name, renamedAt: rename.at });
      if (early) applyChanges(guestDoc, early);
      early = null;
      learn(guestDoc);
      onBoard(structuredClone(guestDoc));
      if (!getBoard()) watchGuest();
      else local();
      // Another guest we met first may still be waiting, and the host may leave.
      for (const id of [...greetedEmpty]) if (room.peers?.get(id)?.open) sendHello(id);
      greetedEmpty.clear();
      return;
    }
    merge(message.board);
  }

  function receiveRename(message) {
    const at = Number(message.at) || 0;
    if (typeof message.name !== "string") return;
    // Newest wins; equal times fall back to the name, so both sides agree.
    if (at < rename.at || (at === rename.at && message.name <= (rename.name ?? ""))) return;
    rename = { name: message.name, at };
    onRename(message.name, at);
  }

  function left(id) {
    greetedEmpty.delete(id);
    if (!peers.delete(id)) return;
    onPeerLeft(id);
  }

  function receive({ from, message: raw }) {
    if (closed || from === room.self || !record(raw)) return;
    const message = validate(raw);
    if (!record(message) || message.boardId !== boardId || !TYPES.has(message.type)) return;
    const entry = peer(from);
    if (message.type === "ack") {
      if (message.seq === entry.sent) entry.acked = message.seq;
      return;
    }
    if (message.type === "resync") return sendHello(from);
    if (message.type === "hello" && Number.isSafeInteger(message.seq)) entry.received = message.seq;
    if (message.type === "ops" && Number.isSafeInteger(message.seq)) {
      if (message.seq !== (entry.received ?? 0) + 1) return send(from, "resync", {});
      entry.received = message.seq;
      send(from, "ack", { seq: message.seq });
    }
    if (message.type === "hello") receiveHello(from, message);
    else if (message.type === "ops") { if (record(message.ops)) merge(message.ops); }
    else if (message.type === "presence") {
      const entry = peer(from);
      if (typeof message.name === "string") entry.name = message.name;
      if (typeof message.color === "string") entry.color = message.color;
      const { type, boardId: _, ...body } = message;
      onPresence(from, { ...body, id: from }); // the channel, not the claim, says who
    } else if (message.type === "rename") receiveRename(message);
    else if (message.type === "bye") left(from);
  }

  /**
   * Stamp local writes past anything already seen for their id, and apply the
   * new stamps locally first, so this copy holds exactly what the peers get.
   */
  function stampLocal(ops) {
    const out = emptyOps();
    const bumped = emptyOps();
    let moved = false;
    for (const kind of ["objects", "strokes"]) {
      for (const [id, value] of Object.entries(ops[kind] ?? {})) {
        if (!record(value)) continue;
        const floor = known.get(id);
        let next = value;
        if (floor !== undefined && stamp(value) <= floor) {
          next = { ...value, updatedAt: floor + 1 };
          bumped[kind][id] = next;
          moved = true;
        }
        out[kind][id] = next;
        known.set(id, stamp(next));
      }
    }
    for (const [id, raw] of Object.entries(ops.deleted ?? {})) {
      const floor = known.get(id);
      let at = Number(raw) || 0;
      if (floor !== undefined && at <= floor) {
        at = floor + 1;
        bumped.deleted[id] = at;
        moved = true;
      }
      out.deleted[id] = at;
      known.set(id, at);
    }
    if (record(ops.settings)) {
      // doc.js copies the previous stamp into new settings, so always step past it.
      settingsAt = Math.max(stamp(ops.settings), clock.now(), settingsAt + 1);
      out.settings = { ...ops.settings, updatedAt: settingsAt };
      bumped.settings = out.settings;
      moved = true;
    }
    if (moved && getBoard()) applyRemote(bumped);
    return out;
  }

  function flushQueue() {
    clock.clearTimeout(drainTimer);
    drainTimer = null;
    if (!queue) return;
    if (!closed && room.bufferedAmount() > HIGH_WATER) {
      drainTimer = clock.setTimeout(flushQueue, DRAIN_POLL);
      return;
    }
    const ops = queue;
    queue = null;
    send(null, "ops", { ops });
  }

  const stampedOps = new WeakMap();
  function sendOps(ops) {
    if (closed || !record(ops)) return;
    const out = stampedOps.get(ops) ?? stampLocal(ops);
    stampedOps.set(ops, out);
    if (queue || room.bufferedAmount() > HIGH_WATER) {
      // Fold by the merge rules themselves: per id, only the newest survives.
      queue ??= emptyOps();
      applyChanges(queue, out);
      if (!drainTimer) drainTimer = clock.setTimeout(flushQueue, DRAIN_POLL);
      return;
    }
    send(null, "ops", { ops: out });
  }

  function sendPresence(body = {}) {
    if (closed) return;
    send(null, "presence", { ...body, id: room.self });
  }

  function sendRename(name) {
    const at = getBoard()?.renamedAt || clock.now();
    if (closed || typeof name !== "string") return;
    rename = { name, at: Math.max(at, rename.at + 1) };
    send(null, "rename", { name, at: rename.at });
  }

  // Seed what this copy already knows, so the first local write is stamped right.
  const initial = getBoard();
  if (initial) {
    learn(initial);
    if (initial.renamedAt) rename = { name: initial.name, at: initial.renamedAt };
    // Unstamped settings merge key by key, which only converges with a server
    // deciding; stamping them (as 0, older than any real write) makes them one
    // register like everything else, and every copy ends up with the same shape.
    if (record(initial.settings) && !("updatedAt" in initial.settings)) {
      applyRemote({ ...emptyOps(), settings: { ...initial.settings, updatedAt: 0 } });
    }
  }

  const unsubscribe = [
    room.on("peer:open", (id) => { peer(id); sendHello(id); }),
    room.on("peer:close", left),
    room.on("message", receive),
  ];
  for (const [id, state] of room.peers ?? []) {
    if (state?.open) { peer(id); sendHello(id); }
  }

  return {
    sendOps,
    sendPresence,
    sendRename,
    peers: () => new Map([...peers].map(([id, entry]) => [id, { name: entry.name, color: entry.color, ready: entry.ready }])),
    close() {
      if (closed) return;
      // Whatever is still queued goes out now; the local copy has it regardless.
      if (queue) { const ops = queue; queue = null; send(null, "ops", { ops }); }
      closed = true;
      clock.clearTimeout(drainTimer);
      clock.clearTimeout(guestTimer);
      for (const off of unsubscribe) off?.();
      send(null, "bye", {});
      for (const entry of peers.values()) clock.clearTimeout(entry.repair);
      peers.clear();
    },
  };
}
