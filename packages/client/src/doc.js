// The board document: mutations, undo history, autosave, and live sync.
// Every edit in the UI goes through here, and nothing else writes to the board.
//
// Sync model: each object and stroke has an `updatedAt`; the newest write per id
// wins everywhere. We only ever send the ids we touched ("ops"), and the server
// relays them to everyone else on the board over WebSockets. Edits to one card that
// cross on the way are merged here, see rebase.
import { app, demo, emit, identity, prefs, setPrefs, toast, uid, UNNAMED } from "./core.js";
import { cacheBoard, readCachedBoard } from "./local-cache.js";
import { mergeCard, same } from "./merge.js";
import { queueChanges, acknowledgeChanges, readOutbox, readRenames, queueRename, settleRename } from "./outbox.js";

export const state = {
  workspace: { folders: [], boards: [] },
  board: null,
  status: "idle", // idle | saving | saved | offline | error | unsaved
  serverless: false,
};

const DEFAULT_SIZE = {
  note: { w: 220, h: 170 },
  text: { w: 320, h: 90 },
  code: { w: 500, h: 280 },
  math: { w: 420, h: 190 },
  plot: { w: 460, h: 340 },
  shape: { w: 220, h: 150 },
  frame: { w: 900, h: 600 },
  image: { w: 320, h: 240 },
  arrow: { w: 180, h: 2 },
  comment: { w: 30, h: 30 },
  portal: { w: 180, h: 180 },
  kanban: { w: 760, h: 460 },
  table: { w: 560, h: 340 },
  sticker: { w: 140, h: 140 },
  link: { w: 280, h: 140 },
};

export const board = () => state.board;

// A "view" guest (state.workspace.access.readOnly) can look, follow and point, never change.
// An account can also be view-only on some boards: those rows carry their own flag.
export const canEdit = () => state.workspace?.access?.readOnly !== true
  && state.workspace?.boards?.find((b) => b.id === state.board?.id)?.readOnly !== true;
const VIEW_ONLY = "You can view this board but not change it";
let refusedAt = 0;

/** True, with a polite notice, when this person may not edit. Every editing path asks. */
export function refuseEdit() {
  if (canEdit()) return false;
  if (Date.now() - refusedAt > 2000) toast(VIEW_ONLY, "warn");
  refusedAt = Date.now();
  return true;
}
export const object = (id) => state.board?.objects[id] ?? null;
export const objectList = () =>
  Object.values(state.board?.objects ?? {}).sort((a, b) => (a.z ?? 0) - (b.z ?? 0));
export const strokeList = () => Object.values(state.board?.strokes ?? {});
export const defaultSize = (type) => DEFAULT_SIZE[type] ?? DEFAULT_SIZE.note;

// ----------------------------------------------------------------- history
//
// Undo is scoped to the ids you changed: an entry stores the value of each id touched in
// one gesture, before and after. When somebody else changed the same card since, only your
// own part is taken back, so undoing never reverts someone else's work.

const undoStack = [];
const redoStack = [];
let gesture = 0;
let pending = null; // Map("objects:id" -> before value | null)

function record(kind, id) {
  if (!pending || !state.board) return;
  const key = `${kind}:${id}`;
  if (pending.has(key)) return;
  const current = state.board[kind][id];
  pending.set(key, current ? structuredClone(current) : null);
}

/** Group a pointer gesture (drag, resize, stroke, typing) into one undo step. */
export function beginGesture() {
  if (!state.board) return;
  if (gesture === 0) pending = new Map();
  gesture += 1;
}

const split = (key) => key.split(/:(.*)/s);

/** Note what a finished step led to, to tell later changes by other people apart. */
function seal(entry) {
  entry.remoteCount = remoteCount;
  entry.after = new Map([...entry.keys()].map((key) => {
    const [kind, id] = split(key);
    const value = state.board[kind][id];
    return [key, value ? structuredClone(value) : null];
  }));
  return entry;
}

/** Steps with the same `join` value, with nothing in between, are undone together. */
export function endGesture(join = null) {
  if (gesture === 0) return;
  gesture -= 1;
  if (gesture > 0) return;
  if (pending?.size) {
    const last = undoStack.at(-1);
    if (join && last?.join === join) {
      for (const [key, before] of pending) if (!last.has(key)) last.set(key, before);
      seal(last);
    } else {
      undoStack.push(seal(Object.assign(pending, { join })));
    }
    if (undoStack.length > 200) undoStack.shift();
    redoStack.length = 0;
    emit("history");
  }
  pending = null;
  scheduleSave();
}

/** Give up a pointer gesture: what it changed goes back, and no undo step is left. */
export function cancelGesture() {
  if (gesture === 0) return;
  const step = pending;
  gesture = 0;
  pending = null;
  if (step?.size) applyEntry(seal(step), []);
}

/** Run `fn` as a single undo step. */
export function transact(fn, { join = null } = {}) {
  beginGesture();
  try {
    return fn();
  } finally {
    endGesture(join);
  }
}

/**
 * The time of an edit. Never older than the version it changes, so an edit counts even
 * when this device's clock runs behind the one that made the previous version. The random
 * part keeps two people's edits from getting the same time, which would leave it open
 * which one counts.
 */
function stamp(kind, id) {
  const board = state.board;
  return stampAfter(Math.max(board?.[kind][id]?.updatedAt ?? 0, board?.deleted[id] ?? 0));
}
const stampAfter = (previous) => Math.max(Date.now(), previous + 1) + Math.random() * 16;

/** What undoing `key` should leave behind; undefined when somebody else's change has to stay. */
function restored(entry, key, current) {
  const before = entry.get(key);
  const after = entry.after.get(key);
  // Still exactly as this step left it.
  if (current && after && same({ ...current, updatedAt: 0 }, { ...after, updatedAt: 0 })) return before;
  if ((remoteChanges.get(key) ?? 0) <= entry.remoteCount) return before;
  if (!current) return after ? undefined : before;
  if (!before || !after) return undefined;
  const value = withText(mergeCard(after, before, current));
  return same(value, current) ? undefined : value;
}

/**
 * Take over changes the assistant made for this person, already saved by the server, as a
 * step they can undo. `changes` is { id: { before, after, at } }; `at` is when a card was
 * deleted. Changes with the same `join` make one step.
 */
export function adoptStep(changes, join) {
  if (!state.board) return;
  const objects = {};
  const deleted = {};
  for (const [id, { after, at }] of Object.entries(changes)) {
    if (after) objects[id] = after;
    else deleted[id] = at;
  }
  mergeRemote({ objects, deleted });
  let entry = undoStack.find((step) => step.join === join);
  if (!entry) {
    entry = Object.assign(new Map(), { join, after: new Map() });
    undoStack.push(entry);
    if (undoStack.length > 200) undoStack.shift();
    redoStack.length = 0;
  }
  // Below any real count, so undoing always looks at what has happened to a card since.
  entry.remoteCount = -1;
  for (const [id, { before, after }] of Object.entries(changes)) {
    const key = `objects:${id}`;
    if (!entry.has(key)) entry.set(key, before ?? null);
    entry.after.set(key, after ?? null);
  }
  emit("history");
}

/** Undo one step by its `join` name, also when other steps came after it. */
export function undoStep(join) {
  const at = undoStack.findIndex((step) => step.join === join);
  if (at < 0 || refuseEdit()) return false;
  applyEntry(undoStack.splice(at, 1)[0], redoStack);
  return true;
}

function applyEntry(entry, inverseStack) {
  const inverse = new Map();
  const ids = [];
  for (const key of entry.keys()) {
    const [kind, id] = split(key);
    const current = state.board[kind][id];
    const value = restored(entry, key, current);
    if (value === undefined) continue;
    const now = stamp(kind, id);
    inverse.set(key, current ? structuredClone(current) : null);
    if (value) {
      state.board[kind][id] = { ...structuredClone(value), updatedAt: now };
      delete state.board.deleted[id];
    } else if (current) {
      delete state.board[kind][id];
      state.board.deleted[id] = now;
    }
    markDirty(kind, id);
    if (kind === "objects") ids.push(id);
  }
  if (inverse.size < entry.size) toast("Kept what someone else changed since", "warn");
  // Complete the history transfer before synchronous UI listeners read it.
  if (inverse.size) inverseStack.push(seal(inverse));
  emit("doc:changed", { ids, ink: true });
  scheduleSave();
  emit("history");
}

export function undo() {
  if (undoStack.length && refuseEdit()) return false;
  const entry = undoStack.pop();
  if (!entry) return false;
  applyEntry(entry, redoStack);
  return true;
}

export function redo() {
  if (redoStack.length && refuseEdit()) return false;
  const entry = redoStack.pop();
  if (!entry) return false;
  applyEntry(entry, undoStack);
  return true;
}

export const canUndo = () => undoStack.length > 0;
export const canRedo = () => redoStack.length > 0;

// --------------------------------------------------------------- mutations

const dirty = { objects: new Set(), strokes: new Set(), settings: false };

function markDirty(kind, id) {
  renameRefused = false; // a new edit moves the status on from "Rename not saved"
  dirty[kind].add(id);
}

function touch(ids = [], { ink = false } = {}) {
  if (!state.board) return;
  state.board.updatedAt = Date.now();
  emit("doc:changed", { ids, ink });
  scheduleSave();
}

// ------------------------------------------------ edits that cross on the way
//
// Every save says which version of a card it was based on. When the server has a newer one by
// then, it refuses and answers with that version; the edits made here go on top of it and are
// sent again. So no version ever replaces one its author had not seen, however slow the line
// is or however long somebody was offline.

const shared = new Map(); // id -> the server's version of the card that ours is based on
const sentTimes = new Map(); // id -> times of versions sent without an answer yet
let inFlight = null; // ids being saved now
let held = {}; // newer versions of those that came in meanwhile, until we know which came first
const remoteChanges = new Map(); // "objects:id" -> count at the latest change by somebody else
let remoteCount = 0;

/** Cards whose `text` follows from their props: type -> (props) => text. */
export const derivedText = {};
const withText = (card) => (derivedText[card.type] ? { ...card, text: derivedText[card.type](card.props) } : card);

/** The server has `theirs` now: returns what to show here, and queues a save if that differs. */
function rebase(id, mine, theirs) {
  const from = shared.get(id);
  shared.set(id, theirs);
  const own = sentTimes.get(id)?.includes(theirs.updatedAt);
  // A step still in progress must not take back their change when it is undone.
  const before = pending?.get(`objects:${id}`);
  if (before && from && !own) pending.set(`objects:${id}`, withText(mergeCard(from, before, theirs)));
  if (mine === from || !canEdit()) return theirs;
  const resend = (card) => {
    markDirty("objects", id);
    scheduleSave();
    return card;
  };
  // My own earlier save, whose answer got lost.
  if (own) return mine.updatedAt === theirs.updatedAt ? theirs : resend(mine);
  if (!from) return theirs.updatedAt > mine.updatedAt ? theirs : resend(mine);
  const merged = withText(mergeCard(from, mine, theirs));
  if (same(merged, withText(theirs))) return theirs;
  return resend({ ...merged, updatedAt: stampAfter(Math.max(mine.updatedAt, theirs.updatedAt)) });
}

/** Keep unsent changes on this device, with what is needed to merge them after a reload. */
function journal(id, ops) {
  const ids = Object.keys(ops.objects);
  const pick = (map) => Object.fromEntries(ids.filter((key) => map.has(key)).map((key) => [key, map.get(key)]));
  return queueChanges(id, ops, { base: pick(shared), sent: pick(sentTimes) });
}

/** Put changes kept on this device back on a board that was just loaded. */
function unpack(doc, queued, fromServer) {
  for (const [id, mine] of Object.entries(queued.objects ?? {})) {
    const theirs = doc.objects[id];
    if ((doc.deleted[id] ?? 0) >= mine.updatedAt) continue;
    const from = queued.base?.[id];
    if (from) shared.set(id, from);
    else shared.delete(id);
    if (queued.sent?.[id]) sentTimes.set(id, queued.sent[id]);
    doc.objects[id] = mine;
    if (!theirs) continue;
    if (!fromServer) { if (theirs.updatedAt > mine.updatedAt) doc.objects[id] = theirs; }
    else if (from && theirs.updatedAt <= from.updatedAt) shared.set(id, theirs);
    else doc.objects[id] = rebase(id, mine, theirs);
  }
  applyChanges(doc, { strokes: queued.strokes, deleted: queued.deleted, settings: queued.settings });
}

/** Mutations made outside a gesture still get their own undo step when asked. */
function withHistory(history, fn) {
  if (history && gesture === 0) return transact(fn);
  return fn();
}

export function addObjectBatch(build) {
  if (refuseEdit()) return;
  const batch = { top: 0, frames: 0, created: [] };
  for (const obj of Object.values(state.board.objects)) {
    batch.top = Math.max(batch.top, obj.z ?? 0);
    if (obj.type === "frame") batch.frames++;
  }
  transact(() => {
    try {
      build(input => insertObject(input, batch));
    } finally {
      if (batch.created.length) {
        touch(batch.created.map(obj => obj.id));
        for (const obj of batch.created) emit("object:created", obj);
      }
    }
  });
}

export function addObject(input) {
  return insertObject(input, null);
}

function insertObject(input, batch) {
  const type = input.type ?? "note";
  const size = defaultSize(type);
  const now = Date.now();
  let z = input.z;
  if (z == null) {
    if (batch) z = type === "frame" ? -1000 + batch.frames : batch.top + 1;
    else {
      const objects = Object.values(state.board.objects);
      z = type === "frame" ? -1000 + objects.filter(o => o.type === "frame").length
        : objects.reduce((top, o) => Math.max(top, o.z ?? 0), 0) + 1;
    }
  }
  const obj = {
    id: input.id ?? uid(type.slice(0, 2)),
    type,
    x: Math.round(input.x ?? 0),
    y: Math.round(input.y ?? 0),
    w: Math.round(input.w ?? size.w),
    h: Math.round(input.h ?? size.h),
    z,
    text: input.text ?? "",
    props: input.props ?? {},
    author: input.author ?? identity().name,
    createdAt: now,
    updatedAt: now,
  };
  if (refuseEdit()) return obj;
  withHistory(true, () => {
    record("objects", obj.id);
    state.board.objects[obj.id] = obj;
    delete state.board.deleted[obj.id];
    markDirty("objects", obj.id);
  });
  if (batch) {
    batch.top = Math.max(batch.top, obj.z);
    if (type === "frame") batch.frames++;
    batch.created.push(obj);
  } else {
    touch([obj.id]);
    emit("object:created", obj);
  }
  return obj;
}

export function updateObject(id, patch, { history = true } = {}) {
  const obj = state.board?.objects[id];
  if (!obj) return null;
  if (refuseEdit()) return obj;
  withHistory(history, () => {
    record("objects", id);
    // Replace rather than mutate, so cached renderings can tell it changed.
    state.board.objects[id] = { ...obj, ...patch, updatedAt: stamp("objects", id) };
    markDirty("objects", id);
  });
  touch([id]);
  return state.board.objects[id];
}

export function updateObjects(ids, patcher, { history = true } = {}) {
  const touched = [];
  if (refuseEdit()) return touched;
  withHistory(history, () => {
    for (const id of ids) {
      const obj = state.board?.objects[id];
      if (!obj) continue;
      const patch = patcher(obj);
      if (Object.keys(patch).every((key) => Object.is(obj[key], patch[key]))) continue;
      record("objects", id);
      state.board.objects[id] = { ...obj, ...patch, updatedAt: stamp("objects", id) };
      markDirty("objects", id);
      touched.push(id);
    }
  });
  if (touched.length) touch(touched);
  return touched;
}

export function removeObjects(ids) {
  const list = [...ids].filter((id) => state.board?.objects[id]);
  if (!list.length || refuseEdit()) return 0;
  withHistory(true, () => {
    for (const id of list) {
      record("objects", id);
      state.board.deleted[id] = stamp("objects", id);
      delete state.board.objects[id];
      markDirty("objects", id);
    }
  });
  touch(list);
  return list.length;
}

/** Cards copied together stay grouped with each other, not with the originals. */
function regroup(copies) {
  const counts = new Map();
  for (const c of copies) if (c.props?.group) counts.set(c.props.group, (counts.get(c.props.group) ?? 0) + 1);
  const renamed = new Map([...counts].filter(([, n]) => n > 1).map(([gid]) => [gid, uid("g")]));
  for (const c of copies) {
    if (!c.props?.group) continue;
    c.props = { ...c.props };
    if (renamed.has(c.props.group)) c.props.group = renamed.get(c.props.group);
    else delete c.props.group;
  }
}

export function duplicateObjects(ids, offset = 32) {
  const copies = [];
  const idMap = new Map();
  if (refuseEdit()) return copies;
  transact(() => {
    for (const id of ids) {
      const source = object(id);
      if (!source) continue;
      const copy = structuredClone(source);
      copy.id = uid(copy.type.slice(0, 2));
      idMap.set(id, copy.id);
      copy.x += offset;
      copy.y += offset;
      copy.createdAt = copy.updatedAt = Date.now();
      copies.push(copy);
    }
    regroup(copies);
    for (const copy of copies) {
      // Arrows between duplicated cards follow the copies.
      if (copy.type === "arrow") {
        for (const end of ["from", "to"]) {
          if (copy.props?.[end]) copy.props[end] = idMap.get(copy.props[end]) ?? null;
        }
      }
      record("objects", copy.id);
      state.board.objects[copy.id] = copy;
      markDirty("objects", copy.id);
    }
  });
  touch(copies.map((c) => c.id));
  return copies;
}

export function raiseObjects(ids, direction = 1) {
  const all = objectList().filter((o) => o.type !== "frame");
  if (!all.length) return;
  const top = Math.max(...all.map((o) => o.z ?? 0));
  const bottom = Math.min(...all.map((o) => o.z ?? 0));
  updateObjects(ids, (o) => (o.type === "frame" ? {} : { z: direction > 0 ? top + 1 : bottom - 1 }));
}

export function addStroke(stroke) {
  const value = { ...stroke, createdAt: stroke.createdAt ?? Date.now(), updatedAt: Date.now() };
  if (refuseEdit()) return value;
  withHistory(true, () => {
    record("strokes", value.id);
    state.board.strokes[value.id] = value;
    delete state.board.deleted[value.id];
    markDirty("strokes", value.id);
  });
  touch([], { ink: true });
  emit("ink:committed", value);
  return value;
}

export function addStrokes(strokes) {
  if (refuseEdit()) return;
  transact(() => {
    for (const stroke of strokes) {
      const value = { ...stroke, updatedAt: Date.now() };
      record("strokes", value.id);
      state.board.strokes[value.id] = value;
      markDirty("strokes", value.id);
    }
  });
  touch([], { ink: true });
}

export function updateStrokes(ids, patcher, { history = true } = {}) {
  if (refuseEdit()) return;
  withHistory(history, () => {
    for (const id of ids) {
      const stroke = state.board?.strokes[id];
      if (!stroke) continue;
      record("strokes", id);
      state.board.strokes[id] = { ...stroke, ...patcher(stroke), updatedAt: stamp("strokes", id) };
      markDirty("strokes", id);
    }
  });
  touch([], { ink: true });
}

export function removeStrokes(ids) {
  const list = [...ids].filter((id) => state.board?.strokes[id]);
  if (!list.length || refuseEdit()) return 0;
  withHistory(true, () => {
    for (const id of list) {
      record("strokes", id);
      state.board.deleted[id] = stamp("strokes", id);
      delete state.board.strokes[id];
      markDirty("strokes", id);
    }
  });
  touch([], { ink: true });
  return list.length;
}

export const boardSettings = () => ({ background: "dots", ...(state.board?.settings ?? {}) });

export function setBoardSettings(patch) {
  if (!state.board || refuseEdit()) return;
  state.board.settings = { ...boardSettings(), ...patch };
  dirty.settings = true;
  renameRefused = false;
  emit("settings", state.board.settings);
  scheduleSave();
}

// --------------------------------------------------------- load and persist


export async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    const error = new Error(detail.error ?? `${response.status} ${response.statusText}`);
    error.status = response.status;
    throw error;
  }
  return response.status === 204 ? null : response.json();
}

let renameTask = null;
let renameRetry = null;
let renameFailure = null; // "offline" | "error" while a retry is due
let renameRefused = false; // the server rejected a rename for good

function setStatus(status) {
  // Never claim "Saved" over a rename that is still queued or was refused.
  if (status === "saved") {
    if (Object.keys(readRenames()).length) status = renameFailure ?? "saving";
    else if (renameRefused) status = "rename-failed";
  }
  state.status = status;
  emit("status", status);
}

function normalize(doc) {
  doc.objects ??= {};
  doc.strokes ??= {};
  doc.deleted ??= {};
  doc.settings ??= { background: "dots" };
  return doc;
}

/**
 * Fold values (a whole board, or a few ids) into a board document.
 * Newest edit per id wins; local tombstones beat older remote values.
 */
function applyChanges(local, remote) {
  const ids = [];
  let ink = false;
  const open = local === state.board;
  const changed = (kind, id) => { if (open) remoteChanges.set(`${kind}:${id}`, ++remoteCount); };
  for (const kind of ["objects", "strokes"]) {
    for (const [id, value] of Object.entries(remote[kind] ?? {})) {
      if (!value) continue;
      const at = value.updatedAt ?? 0;
      if ((local.deleted[id] ?? 0) >= at) continue;
      const mine = local[kind][id];
      const card = open && kind === "objects";
      if (card && inFlight?.has(id)) {
        if (at > (held[id]?.updatedAt ?? 0)) held[id] = value;
        changed(kind, id); // undo has to know already
        continue;
      }
      const known = card && mine && shared.has(id) ? shared.get(id) : mine;
      if (!mine || at > (known?.updatedAt ?? 0)) {
        local[kind][id] = card && mine ? rebase(id, mine, value) : value;
        if (card && !mine) shared.set(id, value);
        changed(kind, id);
        if (kind === "objects") ids.push(id);
        else ink = true;
      }
    }
  }
  for (const [id, raw] of Object.entries(remote.deleted ?? {})) {
    const at = Number(raw) || 0;
    local.deleted[id] = Math.max(at, local.deleted[id] ?? 0);
    if (local.objects[id] && (local.objects[id].updatedAt ?? 0) <= at) {
      delete local.objects[id];
      if (open) shared.delete(id);
      changed("objects", id);
      ids.push(id);
    }
    if (local.strokes[id] && (local.strokes[id].updatedAt ?? 0) <= at) {
      delete local.strokes[id];
      changed("strokes", id);
      ink = true;
    }
  }
  if (remote.settings) local.settings = { ...local.settings, ...remote.settings };
  return { ids, ink };
}

function mergeRemote(remote) {
  if (!state.board) return;
  const { ids, ink } = applyChanges(state.board, remote);
  if (remote.settings) emit("settings", state.board.settings);
  if (ids.length || ink) emit("doc:changed", { ids, ink, remote: true });
}

/** A board's current contents, including edits still waiting to sync. */
export async function readBoard(id) {
  if (state.board?.id === id) return structuredClone(state.board);
  let doc = null;
  if (!state.serverless) {
    doc = await api(`/api/boards/${id}`).catch((error) => {
      if (error.status) throw error;
      return null;
    });
  }
  doc ??= await readCachedBoard(id);
  if (!doc) throw new Error("Could not read that board");
  doc = normalize(structuredClone(doc));
  const queued = readOutbox(id);
  if (queued) applyChanges(doc, queued);
  return doc;
}

function takeOps(clear = true) {
  const doc = state.board;
  const ops = { objects: {}, strokes: {}, deleted: {}, seen: {} };
  let count = 0;
  for (const kind of ["objects", "strokes"]) {
    for (const id of dirty[kind]) {
      const value = doc[kind][id];
      if (value) ops[kind][id] = value;
      else if (doc.deleted[id]) ops.deleted[id] = doc.deleted[id];
      if (kind === "objects") ops.seen[id] = shared.get(id)?.updatedAt ?? 0;
      count += 1;
    }
    if (clear) dirty[kind].clear();
  }
  if (dirty.settings) {
    ops.settings = doc.settings;
    if (clear) dirty.settings = false;
    count += 1;
  }
  return count ? ops : null;
}

function restoreDirty(ops) {
  for (const kind of ["objects", "strokes"]) for (const id of Object.keys(ops[kind])) dirty[kind].add(id);
  for (const id of Object.keys(ops.deleted)) {
    dirty[state.board.objects[id] || id.startsWith("ink") ? "strokes" : "objects"].add(id);
  }
  if (ops.settings) dirty.settings = true;
}

/** Sign-in, timeouts, conflicts and rate limits pass; other 4xx do not. */
const isFinal = (error) => error.status >= 400 && error.status < 500 && ![401, 408, 409, 425, 429].includes(error.status);

/** The server kept a card deleted here, because it has a version not seen here: bring it back. */
function refuseDelete(id, theirs) {
  if (state.board.objects[id]) return false; // back already
  if (sentTimes.get(id)?.includes(theirs.updatedAt)) { // only my own earlier edit
    shared.set(id, theirs);
    markDirty("objects", id);
    scheduleSave();
    return false;
  }
  delete state.board.deleted[id];
  return true;
}

function releaseHeld() {
  const waiting = held;
  inFlight = null;
  held = {};
  mergeRemote({ objects: waiting });
}

let saving = false;
let saveTask = null;
let again = false;
let retryTimer = null;
let cacheTimer = null;

function cacheLocally() {
  clearTimeout(cacheTimer);
  const doc = state.board;
  cacheTimer = setTimeout(() => {
    if (gesture > 0 && state.board === doc) return cacheLocally();
    if (doc) cacheBoard(doc).then((ok) => { if (!ok) emit("cache:failed"); });
  }, 1200);
}

function saveNow() {
  if (saving) { again = true; return saveTask; }
  saveTask = performSave();
  return saveTask;
}

async function performSave() {
  if (!state.board) return;
  if (gesture > 0 && !app.liveSync) return; // finish the gesture first
  cacheLocally();
  if (state.serverless) {
    const pending = takeOps(false);
    const kept = !pending || journal(state.board.id, pending);
    if (!kept) emit("cache:failed");
    setStatus(kept ? "offline" : "unsaved");
    return;
  }
  const doc = state.board;
  const ops = takeOps();
  if (!ops) return;
  for (const [id, card] of Object.entries(ops.objects)) sentTimes.set(id, [...(sentTimes.get(id) ?? []), card.updatedAt].slice(-50));
  inFlight = new Set(Object.keys(ops.objects));
  if (!journal(doc.id, ops)) emit("cache:failed");
  saving = true;
  setStatus("saving");
  try {
    const result = await api(`/api/boards/${doc.id}/ops`, {
      method: "POST",
      body: { ops, clientId: identity().id },
    });
    if (state.board === doc) {
      doc.rev = result.rev;
      inFlight = null;
      const refused = result.rejected ?? {};
      for (const [id, card] of Object.entries(ops.objects)) {
        if (!refused.objects?.[id]) shared.set(id, card);
      }
      const kept = Object.keys(ops.deleted).filter((id) => refused.objects?.[id] && refuseDelete(id, refused.objects[id]));
      if (kept.length) toast(kept.length === 1 ? "Kept a card someone else just changed" : "Kept cards someone else just changed", "warn");
      mergeRemote(refused);
      for (const id of Object.keys(ops.objects)) sentTimes.delete(id);
      releaseHeld();
    }
    if (acknowledgeChanges(doc.id, ops) === false) emit("cache:failed");
    // What was merged or edited meanwhile is safe on this device before anything else happens.
    const left = state.board === doc ? takeOps(false) : null;
    if (left && !journal(doc.id, left)) emit("cache:failed");
    flushRenames(); // the server is reachable; includes renames queued by other tabs
    // Edits made while the request was in flight are not saved yet.
    setStatus(dirty.objects.size || dirty.strokes.size || dirty.settings ? "saving" : "saved");
    app.online = true;
    return true;
  } catch (error) {
    if (state.board === doc) {
      restoreDirty(ops);
      releaseHeld();
    }
    app.online = false;
    setStatus(error.status ? "error" : "offline");
    clearTimeout(retryTimer);
    // Asking again does not help when the server says no; the next edit or a reload does.
    if (!isFinal(error)) retryTimer = setTimeout(saveNow, 2500);
    return false;
  } finally {
    saving = false;
    if (again) {
      again = false;
      scheduleSave();
    }
  }
}

// Throttled rather than debounced, so collaborators see a drag or a sentence
// arrive a few times a second instead of only when you stop.
let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 140);
}

export async function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const doc = state.board;
  if (doc) {
    const pending = takeOps(false);
    if (pending && !journal(doc.id, pending)) emit("cache:failed");
  }
  let result = await saveNow();
  // A flush must also include edits made while the previous request was in
  // flight, and cards merged because somebody else was first. Stop on failure: the
  // per-board outbox retains them for recovery.
  for (let tries = 0; tries < 5 && result !== false && state.board === doc && !gesture && (dirty.objects.size || dirty.strokes.size || dirty.settings); tries += 1) result = await saveNow();
  return result;
}

/** Ongoing drags and typing stream to peers while the gesture is still open. */
app.liveSync = true;

export async function loadWorkspace() {
  try {
    if (demo) throw new Error("Demo runs without a server");
    const renaming = flushRenames(); // first, so the listing has the new names
    if (renaming) await renaming;
    state.workspace = await api("/api/workspace");
    state.serverless = false;
    setPrefs("cache:workspace", state.workspace);
  } catch (error) {
    if (error.status === 401 || error.status === 403) throw error;
    // A failing server is not the same as no server: without a saved copy of
    // the workspace, say so instead of presenting an empty local one.
    if (error.status >= 500 && !prefs("cache:workspace")) throw error;
    state.serverless = true;
    state.workspace = prefs("cache:workspace", { folders: [], boards: [] });
    setStatus("offline");
  }
  overlayRenames(state.workspace);
  emit("workspace", state.workspace);
  return state.workspace;
}

/**
 * Open a board. Returns null, changing nothing, when `id` names a board that
 * is missing or not shared with this person. Without an id, opens the first
 * board or makes one.
 */
export async function openBoard(id) {
  if (state.board && (saving || dirty.objects.size || dirty.strokes.size || dirty.settings)) {
    await flushSave();
    await cacheBoard(state.board);
  }
  let doc = null;
  let cachedFallback = state.serverless;
  let unreachable = false;
  if (!state.serverless && id) {
    const renaming = flushRenames();
    if (renaming) await renaming;
    doc = await api(`/api/boards/${id}`).catch((error) => {
      if (!error.status) { cachedFallback = unreachable = true; setStatus("offline"); return null; }
      if (error.status === 403 || error.status === 404) return null;
      throw error;
    });
  }
  if (cachedFallback) doc ??= await readCachedBoard(id);
  if (!doc && id) {
    if (unreachable) throw new Error("Can't reach the server, and this board has no copy on this device.");
    // Never swap in, or create, a different board for a link that leads nowhere.
    if (!state.serverless || !state.workspace.boards.some((item) => item.id === id)) return null;
  }
  if (!doc) {
    if (state.serverless) {
      doc = {
        id: id ?? uid("b"),
        name: "Local board",
        folderId: null,
        rev: 1,
        objects: {},
        strokes: {},
        deleted: {},
      };
    } else {
      const first = state.workspace.boards[0];
      if (first) return openBoard(first.id);
      doc = await api("/api/boards", { method: "POST", body: { name: "Untitled board", folderId: state.workspace.access?.folderId ?? null } });
      await loadWorkspace();
    }
  }
  if (state.board) { // edited while the other one was loading
    if (dirty.objects.size || dirty.strokes.size || dirty.settings) await flushSave();
    const left = takeOps(false);
    if (left) journal(state.board.id, left);
  }
  state.board = normalize(doc);
  confirmName(doc.id, doc.name);
  state.board.name = nameFor(doc.id, doc.name);
  gesture = 0;
  pending = null;
  dirty.objects.clear();
  dirty.strokes.clear();
  dirty.settings = false;
  shared.clear();
  for (const [key, card] of Object.entries(state.board.objects)) shared.set(key, card);
  sentTimes.clear();
  inFlight = null;
  held = {};
  remoteChanges.clear();
  const queued = readOutbox(doc.id);
  if (queued) {
    unpack(state.board, queued, !cachedFallback);
    restoreDirty(queued);
    dirty.settings = Boolean(queued.settings);
    if (!state.serverless) scheduleSave();
    emit("recovery:pending");
  }
  setPrefs("lastBoard", doc.id);
  cacheLocally();
  undoStack.length = 0;
  redoStack.length = 0;
  app.selection.clear();
  app.peers.clear();
  app.following = null;
  clearTimeout(presenceTimer);
  presenceTimer = null;
  presenceState = {};
  inkSent = { id: null, count: 0, version: 0 };
  emit("follow", null);
  emit("board:opened", doc);
  emit("settings", state.board.settings);
  emit("history");
  emit("peers");
  connectSync();
  return doc;
}

export async function createBoard(name = "Untitled board", folderId = null, contents = null) {
  if (state.serverless) {
    const doc = normalize({ id: uid("b"), name, folderId, rev: 1, ...(contents ?? {}) });
    state.workspace.boards.unshift({ id: doc.id, name, folderId, updatedAt: Date.now(), objects: Object.keys(doc.objects).length, strokes: Object.keys(doc.strokes).length });
    setPrefs("cache:workspace", state.workspace);
    await cacheBoard(doc);
    emit("workspace", state.workspace);
    return doc;
  }
  const doc = await api("/api/boards", { method: "POST", body: { name, folderId, doc: contents ?? undefined } });
  await loadWorkspace();
  return doc;
}

export async function importBoard(name, doc) {
  return createBoard(name, null, {
    objects: doc.objects ?? {},
    strokes: doc.strokes ?? {},
    deleted: {},
    settings: doc.settings ?? { background: "dots" },
  });
}

// A rename is journaled before it is sent, like any other edit. Until the server
// accepts it, the queued name beats every name the server reports.
const nameFor = (id, name) => readRenames()[id] ?? name;
const confirmedNames = new Map();
const confirmName = (id, name) => { if (id && typeof name === "string") confirmedNames.set(id, name); };

function overlayRenames(workspace) {
  for (const row of workspace.boards) {
    confirmName(row.id, row.name);
    row.name = nameFor(row.id, row.name);
  }
  return workspace;
}

function showName(id, name) {
  const row = state.workspace.boards.find((b) => b.id === id);
  if (row) {
    row.name = name;
    setPrefs("cache:workspace", state.workspace);
  }
  if (!state.board) return; // still starting up: the listing and board load next
  if (state.board.id === id) state.board.name = name;
  emit("board:renamed", { id, name });
  emit("workspace", state.workspace);
}

export async function renameBoard(id, name) {
  renameRefused = false;
  if (!confirmedNames.has(id)) {
    const current = state.board?.id === id ? state.board.name : state.workspace.boards.find((b) => b.id === id)?.name;
    if (current !== undefined) confirmName(id, current);
  }
  // The website demo has no server to send this to, now or later.
  if (!demo && !queueRename(id, name)) emit("cache:failed");
  showName(id, name);
  if (state.serverless) return; // the next successful load sends it
  if (state.status !== "offline") setStatus("saving");
  await flushRenames();
}

/** Send queued renames. Returns null when there is nothing to wait for. */
function flushRenames() {
  if (!renameTask && Object.keys(readRenames()).length) {
    renameTask = sendRenames().finally(() => { renameTask = null; });
  }
  return renameTask;
}

async function sendRenames() {
  clearTimeout(renameRetry);
  const failed = new Map();
  const next = () => Object.entries(readRenames()).find(([id]) => !failed.has(id));
  for (let entry = next(); entry; entry = next()) {
    const [id, name] = entry;
    try {
      await api(`/api/boards/${id}`, { method: "PATCH", body: { name } });
      settleRename(id, name);
      confirmName(id, name);
    } catch (error) {
      if (readRenames()[id] !== name) continue; // replaced or deleted meanwhile
      if (isFinal(error)) {
        settleRename(id, name);
        await refuseRename(id, name, error);
      } else failed.set(id, error.status ? "error" : "offline");
    }
  }
  if (failed.size) {
    renameFailure = [...failed.values()].at(-1);
    setStatus(renameFailure);
    renameRetry = setTimeout(flushRenames, 2500);
    return;
  }
  renameFailure = null;
  if (state.serverless) { setStatus("offline"); return; }
  if (saving || dirty.objects.size || dirty.strokes.size || dirty.settings || Object.keys(readRenames()).length) return;
  setStatus("saved");
}

async function refuseRename(id, name, error) {
  renameRefused = true;
  setStatus("rename-failed");
  emit("rename:failed", { id, name, message: error.message });
  const fresh = await api(`/api/boards/${id}`).catch(() => null);
  if (fresh) confirmName(id, fresh.name);
  const reverted = fresh ? nameFor(id, fresh.name) : confirmedNames.get(id);
  if (reverted !== undefined) showName(id, reverted);
}

export async function moveBoard(id, folderId) {
  if (state.serverless) return;
  const doc = await api(`/api/boards/${id}`, { method: "PATCH", body: { folderId } });
  if (state.board?.id === id) state.board.folderId = doc.folderId;
  await loadWorkspace();
}

// Boards this tab is deleting itself; their "deleted" event is not news.
const leaving = new Set();

export async function deleteBoard(id) {
  if (state.board?.id === id && await flushSave() === false) throw new Error("Save failed. Reconnect before deleting this board.");
  if (!state.serverless) {
    leaving.add(id);
    try { await api(`/api/boards/${id}`, { method: "DELETE" }); }
    catch (error) { leaving.delete(id); throw error; }
    settleRename(id, readRenames()[id]);
  }
  state.workspace.boards = state.workspace.boards.filter((b) => b.id !== id);
  setPrefs("cache:workspace", state.workspace);
  emit("workspace", state.workspace);
}

export async function deletedBoards() {
  return (await api("/api/trash")).boards;
}

export async function restoreBoard(id) {
  const restored = await api(`/api/boards/${id}/restore`, { method: "POST" });
  leaving.delete(id);
  await loadWorkspace();
  return restored;
}

export async function createFolder(name = "New folder", parentId = null) {
  if (state.serverless) return null;
  const folder = await api("/api/folders", { method: "POST", body: { name, parentId } });
  await loadWorkspace();
  return folder;
}

export async function renameFolder(id, name) {
  if (state.serverless) return;
  await api(`/api/folders/${id}`, { method: "PATCH", body: { name } }).catch(() => {});
}

export async function deleteFolder(id) {
  if (state.serverless) return;
  await api(`/api/folders/${id}`, { method: "DELETE" });
}

export async function searchWorkspace(query) {
  if (state.serverless) return [];
  const result = await api(`/api/search?q=${encodeURIComponent(query)}`).catch(() => ({ hits: [] }));
  return result.hits ?? [];
}

export async function health() {
  if (demo) return null;
  return api("/health").catch(() => null);
}

/** Upload a file to the server's asset store; falls back to a data URL offline. */
export async function uploadAsset(blob) {
  if (!state.serverless) {
    try {
      const response = await fetch("/api/assets", {
        method: "POST",
        headers: { "content-type": blob.type || "application/octet-stream" },
        body: blob,
      });
      if (response.ok) return (await response.json()).url;
    } catch {
      /* fall through */
    }
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// -------------------------------------------------------------- live sync

let source = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let reconnectAttempt = 0;

function retrySync(boardId) {
  if (state.serverless || state.board?.id !== boardId || reconnectTimer) return;
  const delay = Math.min(15000, 500 * 2 ** Math.min(reconnectAttempt++, 5));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (state.board?.id === boardId) connectSync();
  }, delay);
}

/** Connect again, so the others see the name this guest just chose. */
export const reconnectLive = () => connectSync();

function connectSync() {
  clearTimeout(reconnectTimer);
  clearTimeout(heartbeatTimer);
  reconnectTimer = heartbeatTimer = null;
  const previous = source;
  source = null;
  previous?.close();
  if (state.serverless || !state.board) return;
  const me = identity();
  const boardId = state.board.id;
  const url = new URL(`/api/events?client=${encodeURIComponent(me.id)}&board=${encodeURIComponent(boardId)}`, location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  // An invited guest's own name goes with the connection; the server ignores later claims.
  if (state.workspace.access?.owner === false && me.name !== UNNAMED) url.searchParams.set("as", me.name);
  let connection;
  try { connection = new WebSocket(url); }
  catch { app.online = false; setStatus("offline"); retrySync(boardId); return; }
  source = connection;
  let metadataVersion = 0;
  const disconnected = () => {
    if (source !== connection) return;
    source = null;
    clearTimeout(heartbeatTimer);
    app.online = false;
    setStatus("offline");
    // Who is here is unknown until the next "hello".
    for (const id of [...app.peers.keys()]) {
      app.peers.delete(id);
      emit("peer:left", id);
    }
    emit("peers");
    connection.close();
    retrySync(boardId);
  };
  const heartbeat = () => {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = setTimeout(disconnected, 60000);
  };
  heartbeat(); // Also bound a handshake that never finishes.
  connection.onclose = disconnected;
  connection.onerror = disconnected;
  connection.onmessage = (event) => {
    if (source !== connection) return;
    heartbeat();
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload.type === "access-revoked") {
      source = null;
      clearTimeout(heartbeatTimer);
      connection.close();
      location.reload();
      return;
    }
    if (state.board?.id !== boardId) return;
    if (payload.type === "hello") {
      app.peers.clear();
      for (const peer of payload.peers ?? []) app.peers.set(peer.id, peer);
      emit("peers");
      recover();
    } else if (payload.type === "ops" && payload.boardId === boardId) {
      if (payload.ops.settings) metadataVersion += 1;
      mergeRemote(payload.ops);
      emit("remote:ops", payload.ops);
    } else if (payload.type === "board" && payload.board?.id === boardId) {
      metadataVersion += 1;
      mergeRemote(payload.board);
      confirmName(boardId, payload.board.name);
      const name = nameFor(boardId, payload.board.name);
      if (name !== state.board.name) {
        state.board.name = name;
        emit("board:renamed", { id: boardId, name });
      }
    } else if (payload.type === "meta" && payload.boardId === boardId) {
      metadataVersion += 1;
      if ("folderId" in payload) state.board.folderId = payload.folderId;
      if (payload.name) confirmName(boardId, payload.name);
      const name = payload.name && nameFor(boardId, payload.name);
      if (name && name !== state.board.name) {
        state.board.name = name;
        emit("board:renamed", { id: boardId, name });
      }
      if (payload.settings) mergeRemote({ settings: payload.settings });
    } else if (payload.type === "workspace") {
      state.workspace = overlayRenames(payload.workspace);
      emit("workspace", state.workspace);
    } else if (payload.type === "board-deleted" && payload.id === boardId) {
      if (!leaving.has(payload.id)) emit("board:gone", payload.id);
    } else if (payload.type === "presence") {
      const previous = app.peers.get(payload.peer.id);
      app.peers.set(payload.peer.id, { ...previous, ...payload.peer });
      emit("peer:update", payload.peer);
      if (!previous) emit("peer:joined", { ...payload.peer });
      if (!previous || previous.name !== payload.peer.name || previous.color !== payload.peer.color) emit("peers");
    } else if (payload.type === "signal") {
      emit("signal", { from: payload.from, name: payload.name, kind: payload.kind, data: payload.data });
    } else if (payload.type === "presence-left") {
      const gone = app.peers.get(payload.id);
      if (gone) emit("peer:departed", { ...gone });
      app.peers.delete(payload.id);
      emit("peer:left", payload.id);
      emit("peers");
    }
  };
  async function recover() {
    // Subscribe before fetching: edits between the initial HTTP load and handshake
    // (and edits made while offline) are recovered without a live-event gap.
    inkSent = { id: null, count: 0, version: 0 };
    lastPresence = 0;
    sendPresence({}, { urgent: true });
    try {
      // Before the snapshot, so that it already carries the new name.
      const renaming = flushRenames();
      if (renaming) await renaming;
      if (source !== connection || state.board?.id !== boardId) return;
      const version = metadataVersion;
      const fresh = await api(`/api/boards/${boardId}`);
      if (source !== connection || state.board?.id !== boardId) return;
      const settings = dirty.settings || readOutbox(boardId)?.settings ? state.board.settings : null;
      if (version !== metadataVersion) delete fresh.settings;
      mergeRemote(fresh);
      if (version === metadataVersion) {
        state.board.folderId = fresh.folderId;
        const name = nameFor(boardId, fresh.name);
        if (state.board.name !== name) {
          state.board.name = name;
          emit("board:renamed", { id: boardId, name });
        }
      }
      state.board.rev = Math.max(state.board.rev ?? 0, fresh.rev ?? 0);
      if (settings) { state.board.settings = settings; emit("settings", settings); }
      if (await flushSave() === false || source !== connection) return;
      reconnectAttempt = 0;
      app.online = true;
      setStatus("saved");
    } catch (error) {
      if (source !== connection) return;
      if (error.status === 401 || error.status === 403) { source = null; clearTimeout(heartbeatTimer); connection.close(); location.reload(); }
      else if (error.status === 404) { source = null; clearTimeout(heartbeatTimer); connection.close(); if (!leaving.has(boardId)) emit("board:gone", boardId); }
      else disconnected();
    }
  }
}

// A heartbeat keeps us listed for people who join while we sit still.
setInterval(() => {
  if (Date.now() - lastPresence > 8000) sendPresence({}, { urgent: true });
}, 4000);

let lastPresence = 0;
let presenceTimer = null;
let presenceState = {};
let inkSent = { id: null, count: 0, version: 0 };

/**
 * Send a small live message (a laser dot, a reaction, a timer tick) to everyone else
 * on this board. Nothing is stored. Returns false when there is no live connection.
 * `kind` is a lowercase slug such as "laser"; `data` must stay under about 8 KB.
 */
export function sendSignal(kind, data = {}) {
  if (state.serverless || !state.board) return false;
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(String(kind))) return false;
  if (!source || source.readyState !== WebSocket.OPEN) return false;
  const message = JSON.stringify({ type: "signal", kind, data });
  if (message.length > 8000) return false;
  source.send(message);
  return true;
}

/**
 * Share cursor, viewport, selection, and in-progress ink with collaborators.
 * `inkStroke` is the live stroke object; only its new points go out each time.
 */
export function sendPresence(patch = {}, { urgent = false } = {}) {
  if (state.serverless || !state.board) return;
  presenceState = { ...presenceState, ...patch };
  // WebSocket frames are ordered. Coalesce under backpressure and retain all
  // unsent stroke points instead of growing the browser's output queue.
  if (!source || source.readyState !== WebSocket.OPEN) return;
  if (source.bufferedAmount > 64 * 1024) {
    if (!presenceTimer) presenceTimer = setTimeout(() => { presenceTimer = null; sendPresence(); }, 90);
    return;
  }
  const now = Date.now();
  const gap = urgent || presenceState.inkStroke ? 45 : 90;
  if (now - lastPresence < gap) {
    if (!presenceTimer) {
      presenceTimer = setTimeout(() => {
        presenceTimer = null;
        sendPresence();
      }, gap - (now - lastPresence));
    }
    return;
  }
  lastPresence = now;
  const me = identity();
  const { inkStroke, ...rest } = presenceState;
  const body = { ...rest, type: "presence", name: me.name, color: me.color };
  if (inkStroke) {
    const version = inkStroke.version ?? 0;
    if (inkSent.id !== inkStroke.id || inkSent.version !== version) inkSent = { id: inkStroke.id, count: 0, version };
    body.ink = {
      id: inkStroke.id,
      tool: inkStroke.tool,
      color: inkStroke.color,
      size: inkStroke.size,
      style: inkStroke.style,
      captureZoom: inkStroke.captureZoom,
      sim: inkStroke.sim,
      shape: inkStroke.shape,
      from: inkSent.count,
      points: inkStroke.points.slice(inkSent.count, inkSent.count + 2048),
    };
    inkSent.count += body.ink.points.length;
  } else if (inkSent.id) {
    body.ink = { id: inkSent.id, done: true };
    inkSent = { id: null, count: 0, version: 0 };
  }
  try {
    source.send(JSON.stringify(body));
    if (inkStroke && inkSent.count < inkStroke.points.length && !presenceTimer) {
      presenceTimer = setTimeout(() => { presenceTimer = null; sendPresence(); }, 45);
    }
  } catch {
    // Retry previews from a complete stroke when this connection is replaced.
    inkSent = { id: null, count: 0, version: 0 };
    source?.close();
  }
}

window.addEventListener("pagehide", (event) => {
  if (state.board) {
    const pending = takeOps(false);
    if (pending) journal(state.board.id, pending);
    cacheBoard(state.board);
    flushSave();
  }
  // A page kept for the Back button would otherwise stay in everyone's list of people.
  if (event?.persisted && source) {
    clearTimeout(reconnectTimer);
    clearTimeout(heartbeatTimer);
    const previous = source;
    source = null;
    previous.close();
  }
});
window.addEventListener("pageshow", (event) => { if (event.persisted) connectSync(); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushSave();
});

window.addEventListener("online", () => { if (!state.serverless && source?.readyState !== WebSocket.OPEN) connectSync(); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !state.serverless && source?.readyState !== WebSocket.OPEN) connectSync();
});
