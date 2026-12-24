import { documentKind } from "../../shared/document-kind.js";
import { applyChanges, normalize } from "./board-merge.js";
// The board document: mutations, undo history, autosave, and live sync.
// Every edit in the UI goes through here, and nothing else writes to the board.
//
// Sync model: each object and stroke has an `updatedAt`; the newest write per id
// wins everywhere. We only ever send the ids we touched ("ops"), and the server
// relays them to everyone else on the board over WebSockets.
import { app, demo, emit, identity, prefs, setPrefs, uid, UNNAMED } from "./core.js";
import { cacheBoard, readCachedBoard } from "./local-cache.js";
import { queueChanges, acknowledgeChanges, readOutbox, readRenames, queueRename, settleRename } from "./outbox.js";

/** The shared toolbar asks; every board in this edition is editable. */
export const canEdit = () => true;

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
};

export const board = () => state.board;
export const object = (id) => state.board?.objects[id] ?? null;
const drawOrder = (a, b) => (a.z ?? 0) - (b.z ?? 0) || (demo && a.id !== b.id ? (a.id < b.id ? -1 : 1) : 0);
export const objectList = () =>
  Object.values(state.board?.objects ?? {}).sort(drawOrder);
export const strokeList = () => {
  const values = Object.values(state.board?.strokes ?? {});
  return demo ? values.sort(drawOrder) : values;
};
export const defaultSize = (type) => DEFAULT_SIZE[type] ?? DEFAULT_SIZE.note;

// ----------------------------------------------------------------- history
//
// Undo is scoped to the ids you changed: an entry stores the "before" value of
// each id touched in one gesture, so undoing never reverts someone else's work.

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

export function endGesture() {
  if (gesture === 0) return;
  gesture -= 1;
  if (gesture > 0) return;
  if (pending?.size) {
    undoStack.push(pending);
    if (undoStack.length > 200) undoStack.shift();
    redoStack.length = 0;
    emit("history");
  }
  pending = null;
  scheduleSave();
}

/** Run `fn` as a single undo step. */
export function transact(fn) {
  beginGesture();
  try {
    return fn();
  } finally {
    endGesture();
  }
}

function applyEntry(entry, inverseStack) {
  const inverse = new Map();
  const now = Date.now();
  const ids = [];
  for (const [key, before] of entry) {
    const [kind, id] = key.split(/:(.*)/s);
    const current = state.board[kind][id];
    inverse.set(key, current ? structuredClone(current) : null);
    if (before) {
      state.board[kind][id] = { ...structuredClone(before), updatedAt: now };
      delete state.board.deleted[id];
    } else if (current) {
      delete state.board[kind][id];
      state.board.deleted[id] = now;
    }
    markDirty(kind, id);
    if (kind === "objects") ids.push(id);
  }
  // Complete the history transfer before synchronous UI listeners read it.
  inverseStack.push(inverse);
  emit("doc:changed", { ids, ink: true });
  scheduleSave();
  emit("history");
}

export function undo() {
  const entry = undoStack.pop();
  if (!entry) return false;
  applyEntry(entry, redoStack);
  return true;
}

export function redo() {
  const entry = redoStack.pop();
  if (!entry) return false;
  applyEntry(entry, undoStack);
  return true;
}

export const canUndo = () => undoStack.length > 0;
export const canRedo = () => redoStack.length > 0;

// --------------------------------------------------------------- mutations

const dirty = { objects: new Set(), strokes: new Set(), settings: false };

// The board time persists the largest observed edit across reloads.
function nextLocalTime() {
  const doc = state.board;
  const now = Date.now();
  const last = doc.updatedAt || 0;
  return doc.updatedAt = last > now + 300000 ? now : Math.max(now, last + 1);
}

function markDirty(kind, id) {
  if (demo) {
    const doc = state.board;
    const at = nextLocalTime();
    if (doc[kind][id]) {
      doc[kind][id].updatedAt = at;
      doc[kind][id].by = identity().id;
    } else if (id in doc.deleted) doc.deleted[id] = at;
  }
  renameRefused = false; // a new edit moves the status on from "Rename not saved"
  dirty[kind].add(id);
}

function touch(ids = [], { ink = false } = {}) {
  if (!state.board) return;
  if (!demo) state.board.updatedAt = Date.now();
  if (demo) {
    const ops = takeOps(false);
    if (ops && !queueChanges(state.board.id, ops)) void saveNow();
  }
  emit("doc:changed", { ids, ink });
  scheduleSave();
}

/** Mutations made outside a gesture still get their own undo step when asked. */
function withHistory(history, fn) {
  if (history && gesture === 0) return transact(fn);
  return fn();
}

export function addObject(input) {
  const type = input.type ?? "note";
  const size = defaultSize(type);
  const now = Date.now();
  const objects = Object.values(state.board.objects);
  const topZ = objects.length ? Math.max(0, ...objects.map((o) => o.z ?? 0)) : 0;
  const obj = {
    id: input.id ?? uid(type.slice(0, 2)),
    type,
    x: Math.round(input.x ?? 0),
    y: Math.round(input.y ?? 0),
    w: Math.round(input.w ?? size.w),
    h: Math.round(input.h ?? size.h),
    z: input.z ?? (type === "frame" ? -1000 + objects.filter((o) => o.type === "frame").length : topZ + 1),
    text: input.text ?? "",
    props: input.props ?? {},
    author: input.author ?? identity().name,
    createdAt: now,
    updatedAt: now,
  };
  withHistory(true, () => {
    record("objects", obj.id);
    state.board.objects[obj.id] = obj;
    delete state.board.deleted[obj.id];
    markDirty("objects", obj.id);
  });
  touch([obj.id]);
  emit("object:created", obj);
  return obj;
}

export function updateObject(id, patch, { history = true } = {}) {
  const obj = state.board?.objects[id];
  if (!obj) return null;
  withHistory(history, () => {
    record("objects", id);
    // Replace rather than mutate, so cached renderings can tell it changed.
    state.board.objects[id] = { ...obj, ...patch, updatedAt: Date.now() };
    markDirty("objects", id);
  });
  touch([id]);
  return state.board.objects[id];
}

export function updateObjects(ids, patcher, { history = true } = {}) {
  const touched = [];
  withHistory(history, () => {
    for (const id of ids) {
      const obj = state.board?.objects[id];
      if (!obj) continue;
      const patch = patcher(obj);
      if (Object.keys(patch).every((key) => Object.is(obj[key], patch[key]))) continue;
      record("objects", id);
      state.board.objects[id] = { ...obj, ...patch, updatedAt: Date.now() };
      markDirty("objects", id);
      touched.push(id);
    }
  });
  if (touched.length) touch(touched);
  return touched;
}

export function removeObjects(ids) {
  const list = [...ids].filter((id) => state.board?.objects[id]);
  if (!list.length) return 0;
  const now = Date.now();
  withHistory(true, () => {
    for (const id of list) {
      record("objects", id);
      delete state.board.objects[id];
      state.board.deleted[id] = now;
      markDirty("objects", id);
    }
  });
  touch(list);
  return list.length;
}

export function duplicateObjects(ids, offset = 32) {
  const copies = [];
  const idMap = new Map();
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
  withHistory(history, () => {
    for (const id of ids) {
      const stroke = state.board?.strokes[id];
      if (!stroke) continue;
      record("strokes", id);
      state.board.strokes[id] = { ...stroke, ...patcher(stroke), updatedAt: Date.now() };
      markDirty("strokes", id);
    }
  });
  touch([], { ink: true });
}

export function removeStrokes(ids) {
  const list = [...ids].filter((id) => state.board?.strokes[id]);
  if (!list.length) return 0;
  const now = Date.now();
  withHistory(true, () => {
    for (const id of list) {
      record("strokes", id);
      delete state.board.strokes[id];
      state.board.deleted[id] = now;
      markDirty("strokes", id);
    }
  });
  touch([], { ink: true });
  return list.length;
}

export const boardSettings = () => ({ background: "dots", ...(state.board?.settings ?? {}) });

export function setBoardSettings(patch) {
  if (!state.board) return;
  state.board.settings = { ...boardSettings(), ...patch };
  if (demo) {
    state.board.settings.updatedAt = nextLocalTime();
    state.board.settings.by = identity().id;
    if (!queueChanges(state.board.id, { settings: state.board.settings })) emit("cache:failed");
  }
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

export function receivePeerChanges(id, changes) {
  if (state.board?.id !== id) return;
  mergeRemote(changes);
}

export function receivePeerName(id, name, at) {
  if (state.board?.id !== id) return;
  state.board.renamedAt = at;
  showName(id, name);
  cacheLocally();
}

function mergeRemote(remote) {
  if (!state.board) return;
  if (demo) {
    // A newly created card can still be waiting for its first sync tick.
    // Once an item has been edited, use normal version ordering.
    if (remote.settings && !("updatedAt" in remote.settings)) {
      remote = { ...remote, settings: { ...remote.settings, updatedAt: nextLocalTime() } };
    }
    for (const kind of ["objects", "strokes"]) {
      for (const id of dirty[kind]) {
        const at = Math.max(remote[kind]?.[id]?.updatedAt || 0, remote.deleted?.[id] || 0);
        if (!at || !state.board[kind][id]?.createdAt || undoStack.at(-1)?.get(kind + ":" + id) !== null) continue;
        state.board.updatedAt = Math.max(state.board.updatedAt || 0, at);
        markDirty(kind, id);
      }
    }
  }
  const { ids, ink } = applyChanges(state.board, remote);
  if (demo) {
    // An undo of a local edit must never replace a newer peer edit.
    for (const kind of ["objects", "strokes"]) {
      for (const id of [...Object.keys(remote[kind] ?? {}), ...Object.keys(remote.deleted ?? {})]) {
        const value = state.board[kind][id];
        if (value !== remote[kind]?.[id] && !(id in (remote.deleted ?? {}) && !value)) continue;
        const key = kind + ":" + id;
        for (const entry of [...undoStack, ...redoStack]) entry.delete(key);
        pending?.delete(key);
      }
    }
    const doc = state.board;
    const journal = readOutbox(doc.id);
    cacheBoard(doc).then(ok => {
      if (!ok) emit("cache:failed");
      else if (journal) acknowledgeChanges(doc.id, journal);
    });
  }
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
  const ops = { objects: {}, strokes: {}, deleted: {} };
  let count = 0;
  for (const kind of ["objects", "strokes"]) {
    for (const id of dirty[kind]) {
      const value = doc[kind][id];
      if (value) ops[kind][id] = value;
      else if (doc.deleted[id]) ops.deleted[id] = doc.deleted[id];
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
    if (demo) {
      const ops = takeOps();
      if (ops) emit("peer:edits", { id: state.board.id, ops });
      const doc = state.board;
      const kept = await cacheBoard(doc);
      if (kept && ops) acknowledgeChanges(doc.id, ops);
      if (doc !== state.board) return kept;
      if (!kept) emit("cache:failed");
      setStatus(kept ? "saved" : "unsaved");
      return kept;
    }
    const pending = takeOps(false);
    const kept = !pending || queueChanges(state.board.id, pending);
    if (!kept) emit("cache:failed");
    setStatus(kept ? "offline" : "unsaved");
    return;
  }
  const doc = state.board;
  const ops = takeOps();
  if (!ops) return;
  if (!queueChanges(doc.id, ops)) emit("cache:failed");
  saving = true;
  setStatus("saving");
  try {
    const result = await api(`/api/boards/${doc.id}/ops`, {
      method: "POST",
      body: { ops, clientId: identity().id },
    });
    if (state.board === doc) {
      doc.rev = result.rev;
      if (result.rejected) mergeRemote(result.rejected);
    }
    if (acknowledgeChanges(doc.id, ops) === false) emit("cache:failed");
    flushRenames(); // the server is reachable; includes renames queued by other tabs
    // Edits made while the request was in flight are not saved yet.
    setStatus(dirty.objects.size || dirty.strokes.size || dirty.settings ? "saving" : "saved");
    app.online = true;
    return true;
  } catch (error) {
    if (state.board === doc) restoreDirty(ops);
    app.online = false;
    setStatus(error.status ? "error" : "offline");
    clearTimeout(retryTimer);
    retryTimer = setTimeout(saveNow, 2500);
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
    if (pending && !queueChanges(doc.id, pending)) emit("cache:failed");
  }
  let result = await saveNow();
  // A flush must also include edits made while the previous request was in
  // flight. Stop on failure: the per-board outbox retains them for recovery.
  if (result !== false && state.board === doc && !gesture && (dirty.objects.size || dirty.strokes.size || dirty.settings)) result = await saveNow();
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
  if (demo) {
    const { visibleBoards } = await import("./board-library.js");
    state.workspace.boards = await visibleBoards(state.workspace.boards);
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
  if (cachedFallback && id) doc ??= demo ? await (await import("./local-library.js")).loadBoard(id) : await readCachedBoard(id);
  if (!doc && id) {
    if (demo) return null;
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
  state.board = normalize(doc);
  if (demo) {
    let latest = Math.max(doc.updatedAt || 0, doc.settings.updatedAt || 0);
    for (const kind of ["objects", "strokes"]) {
      for (const value of Object.values(doc[kind])) latest = Math.max(latest, value.updatedAt || 0);
    }
    for (const at of Object.values(doc.deleted)) latest = Math.max(latest, at);
    doc.updatedAt = latest;
  }
  confirmName(doc.id, doc.name);
  state.board.name = nameFor(doc.id, doc.name);
  const row = state.workspace.boards.find((item) => item.id === doc.id);
  if (demo && row) state.board.folderId = row.folderId ?? null;
  if (row && row.kind !== doc.kind) {
    row.kind = doc.kind;
    setPrefs("cache:workspace", state.workspace);
  }
  gesture = 0;
  pending = null;
  dirty.objects.clear();
  dirty.strokes.clear();
  dirty.settings = false;
  const queued = readOutbox(doc.id);
  if (queued) {
    mergeRemote(queued);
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
    state.workspace.boards.unshift({ id: doc.id, name, kind: doc.kind, pages: Object.values(doc.objects).filter((o) => o.type === "frame" && o.props?.page).length, folderId, updatedAt: Date.now(), objects: Object.keys(doc.objects).length, strokes: Object.keys(doc.strokes).length });
    setPrefs("cache:workspace", state.workspace);
    if (!await cacheBoard(doc)) throw new Error("Could not save this board on your device.");
    emit("workspace", state.workspace);
    return doc;
  }
  const doc = await api("/api/boards", { method: "POST", body: { name, folderId, doc: contents ?? undefined } });
  await loadWorkspace();
  return doc;
}

export async function importBoard(name, doc) {
  return createBoard(name, null, {
    kind: documentKind(doc),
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
  if (demo && state.board?.id === id) {
    state.board.renamedAt = Math.max(Date.now(), (state.board.renamedAt ?? 0) + 1);
    emit("peer:name", { id, name, at: state.board.renamedAt });
    cacheLocally();
  }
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
      // Sign-in, timeouts, conflicts and rate limits pass; other 4xx do not.
      if (error.status >= 400 && error.status < 500 && ![401, 408, 409, 425, 429].includes(error.status)) {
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

function saveLibrary() {
  setPrefs("cache:workspace", state.workspace);
  emit("workspace", state.workspace);
}

export async function moveBoard(id, folderId) {
  if (demo) {
    const row = state.workspace.boards.find(item => item.id === id);
    if (!row) return;
    row.folderId = folderId;
    if (state.board?.id === id) state.board.folderId = folderId;
    saveLibrary();
    return;
  }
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
  if (demo) {
    await (await import("./local-library.js")).deleteBoard(id);
    setPrefs("p2p:active:" + id, false);
  }
  state.workspace.boards = state.workspace.boards.filter((b) => b.id !== id);
  setPrefs("cache:workspace", state.workspace);
  emit("workspace", state.workspace);
}

export async function deletedBoards() {
  if (demo) return (await import("./local-library.js")).listTrash();
  return (await api("/api/trash")).boards;
}

export async function restoreBoard(id, key) {
  if (demo) {
    const library = await import("./local-library.js");
    const doc = await library.restoreBoard(id, key);
    const { visibleBoards } = await import("./board-library.js");
    const previous = new Map(state.workspace.boards.map(row => [row.id, row]));
    state.workspace.boards = await visibleBoards((await library.listBoards()).map(row =>
      ({ ...previous.get(row.id), ...row })));
    setPrefs("cache:workspace", state.workspace);
    emit("workspace", state.workspace);
    return doc;
  }
  const restored = await api(`/api/boards/${id}/restore`, { method: "POST" });
  leaving.delete(id);
  await loadWorkspace();
  return restored;
}

export async function createFolder(name = "New folder", parentId = null) {
  if (demo) {
    const folder = { id: uid("f"), name, parentId };
    state.workspace.folders.push(folder);
    saveLibrary();
    return folder;
  }
  if (state.serverless) return null;
  const folder = await api("/api/folders", { method: "POST", body: { name, parentId } });
  await loadWorkspace();
  return folder;
}

export async function renameFolder(id, name, parentId) {
  if (demo) {
    const folders = state.workspace.folders;
    const folder = folders.find(item => item.id === id);
    if (!folder) return;
    for (let cursor = parentId; cursor; cursor = folders.find(item => item.id === cursor)?.parentId) {
      if (cursor === id) throw new Error("A folder cannot contain itself.");
    }
    if (name !== undefined) folder.name = name;
    if (parentId !== undefined) folder.parentId = parentId;
    saveLibrary();
    return;
  }
  if (state.serverless) return;
  await api(`/api/folders/${id}`, { method: "PATCH", body: { name } }).catch(() => {});
}

export async function deleteFolder(id) {
  if (demo) {
    const { folders, boards } = state.workspace;
    const parentId = folders.find(item => item.id === id)?.parentId ?? null;
    for (const folder of folders) if (folder.parentId === id) folder.parentId = parentId;
    for (const board of boards) if (board.folderId === id) board.folderId = parentId;
    if (state.board?.folderId === id) state.board.folderId = parentId;
    state.workspace.folders = folders.filter(item => item.id !== id);
    saveLibrary();
    return;
  }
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
 * Share cursor, viewport, selection, and in-progress ink with collaborators.
 * `inkStroke` is the live stroke object; only its new points go out each time.
 */
export function sendPresence(patch = {}, { urgent = false } = {}) {
  if ((state.serverless && !demo) || !state.board) return;
  presenceState = { ...presenceState, ...patch };
  // WebSocket frames are ordered. Coalesce under backpressure and retain all
  // unsent stroke points instead of growing the browser's output queue.
  if (!demo && (!source || source.readyState !== WebSocket.OPEN)) return;
  if (!demo && source.bufferedAmount > 64 * 1024) {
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
    if (demo) emit("peer:presence", { id: state.board.id, body });
    else source.send(JSON.stringify(body));
    if (inkStroke && inkSent.count < inkStroke.points.length && !presenceTimer) {
      presenceTimer = setTimeout(() => { presenceTimer = null; sendPresence(); }, 45);
    }
  } catch {
    // Retry previews from a complete stroke when this connection is replaced.
    inkSent = { id: null, count: 0, version: 0 };
    source?.close();
  }
}

window.addEventListener("pagehide", () => {
  if (state.board) {
    const pending = takeOps(false);
    if (pending) queueChanges(state.board.id, pending);
    cacheBoard(state.board);
    flushSave();
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushSave();
});

window.addEventListener("online", () => { if (!state.serverless && source?.readyState !== WebSocket.OPEN) connectSync(); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !state.serverless && source?.readyState !== WebSocket.OPEN) connectSync();
});
