// The boards kept on this device: an IndexedDB library with a small index for
// listing, a 30-day trash, and a single-file backup.
//
// Every write to a board and to its index entry shares one transaction, so two
// tabs can never leave the index describing something that is not there.
import { documentKind } from '../../shared/document-kind.js';
import { prefs, storageKey } from './core.js';

const VERSION = 2;
const FORMAT = 'quanta-library';
const TRASH_MS = 30 * 24 * 60 * 60 * 1000;
const BLOCKED_MS = 4000;
const INDEX = 'board:';

// Keep the storage revision out of board exports and wire messages.
const revisions = new WeakMap();
const MESSAGES = {
  conflict: 'This board changed in another tab. Export your changes before reloading.',
  blocked: 'Close the other Quanta tabs so this device\'s board storage can be updated.',
  quota: 'This device is out of storage space. Export your boards, then free some space.',
  outdated: 'Your boards were saved by a newer Quanta. Reload the page.',
  unavailable: 'This browser is not letting Quanta store boards. Export a copy before closing.',
  trashed: 'This board is in the trash. Restore it to keep editing it.',
  missing: 'That board is not on this device.',
  failed: 'Board storage failed. Export a copy to be safe.',
};

// The UI shows `message`; `code` lets it decide what to offer.
function failure(code, cause) {
  return Object.assign(new Error(MESSAGES[code], { cause }), { code });
}

function storageFailure(cause) {
  if (cause?.code && MESSAGES[cause.code]) return cause;
  const code = {
    QuotaExceededError: 'quota',
    VersionError: 'outdated',
    SecurityError: 'unavailable',
    InvalidStateError: 'unavailable',
    UnknownError: 'unavailable',
  }[cause?.name];
  return failure(code ?? 'failed', cause);
}

// ------------------------------------------------------------------ database

let connection = null;

const databaseName = () => globalThis.quantaAccountId ? `quanta-local-${globalThis.quantaAccountId}` : 'quanta-local';

function openDatabase() {
  const name = databaseName();
  if (connection?.name !== name) connection = connect(name);
  if (connection.ready) return connection.opened;
  // `stalled` only ever rejects, and only while an older tab blocks the upgrade.
  return Promise.race([connection.opened, connection.stalled]);
}

function connect(name) {
  const entry = { name };
  const forget = () => { if (connection === entry) connection = null; };
  let stall;
  let timer;
  entry.stalled = new Promise((_, reject) => { stall = reject; });
  entry.opened = new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) return reject(failure('unavailable'));
    const request = indexedDB.open(name, VERSION);
    request.onupgradeneeded = (event) => upgrade(request.result, request.transaction, event.oldVersion);
    // The request stays queued, so keep it: it succeeds once the old tab goes.
    request.onblocked = () => { timer = setTimeout(() => stall(failure('blocked')), BLOCKED_MS); };
    request.onerror = () => reject(request.error);
    request.onsuccess = async () => {
      clearTimeout(timer);
      const db = request.result;
      // Another tab is upgrading or deleting: holding on would block it.
      db.onversionchange = () => { forget(); db.close(); };
      db.onclose = forget;
      await tidy(db);
      entry.ready = true;
      resolve(db);
    };
  }).catch((error) => {
    forget(); // try again next time
    throw storageFailure(error);
  });
  entry.opened.catch(() => {});
  return entry;
}

function upgrade(db, transaction, oldVersion) {
  const stores = db.objectStoreNames;
  if (!stores.contains('boards')) db.createObjectStore('boards');
  if (!stores.contains('meta')) db.createObjectStore('meta');
  if (!stores.contains('trash')) {
    const trash = db.createObjectStore('trash', { autoIncrement: true });
    trash.createIndex('id', 'id');
    trash.createIndex('deletedAt', 'deletedAt');
  }
  if (oldVersion === 1) indexVersion1(transaction);
}

// Version 1 kept bare documents. A board renamed while closed has its real name
// only in the rename journal or the cached listing, so take it from there.
function indexVersion1(transaction) {
  const renames = prefs('renames', {}) ?? {};
  const rows = new Map((prefs('cache:workspace')?.boards ?? []).map((row) => [row.id, row]));
  const meta = transaction.objectStore('meta');
  const cursorRequest = transaction.objectStore('boards').openCursor();
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (!cursor) return;
    const doc = cursor.value;
    if (doc && typeof doc === 'object') {
      const row = rows.get(cursor.key);
      const next = {
        ...doc,
        id: cursor.key,
        name: renames[cursor.key] ?? row?.name ?? doc.name ?? 'Untitled board',
        updatedAt: stamp(doc) || row?.updatedAt || Date.now(),
      };
      cursor.update(next);
      meta.put(entryFor(next), INDEX + cursor.key);
    }
    cursor.continue();
  };
}

// Housekeeping on open. Failing at it must not make the boards unreadable.
async function tidy(db) {
  await purgeTrash(db).catch(() => {});
  await adoptFallbacks(db).catch(() => {});
}

const done = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function run(db, stores, mode, work) {
  const transaction = db.transaction(stores, mode);
  const committed = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error);
  });
  committed.catch(() => {});
  try {
    const result = await work(transaction);
    await committed;
    return result;
  } catch (error) {
    try { transaction.abort(); } catch { /* already finished */ }
    throw transaction.error ?? error;
  }
}

async function transact(stores, mode, work) {
  try { return await run(await openDatabase(), stores, mode, work); }
  catch (error) { throw storageFailure(error); }
}

const ALL = ['boards', 'meta', 'trash'];

// ----------------------------------------------------------------- documents

const isMap = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// When a board last changed. Some older documents carry no time of their own.
function stamp(doc) {
  if (Number.isFinite(doc.updatedAt)) return doc.updatedAt;
  let latest = 0;
  for (const kind of ['objects', 'strokes']) {
    for (const value of Object.values(doc[kind] ?? {})) latest = Math.max(latest, value?.updatedAt || 0);
  }
  for (const at of Object.values(doc.deleted ?? {})) latest = Math.max(latest, Number(at) || 0);
  return latest;
}

// Roughly the size as JSON, without building a copy of a board full of images.
function sizeOf(value) {
  if (typeof value === 'string') return value.length + 2;
  if (!value || typeof value !== 'object') return String(value).length;
  let total = 2;
  if (Array.isArray(value)) for (const item of value) total += sizeOf(item) + 1;
  else for (const key in value) total += key.length + 4 + sizeOf(value[key]);
  return total;
}

function entryFor(doc) {
  return {
    id: doc.id,
    name: typeof doc.name === 'string' && doc.name ? doc.name : 'Untitled board',
    kind: documentKind(doc),
    updatedAt: stamp(doc),
    bytes: sizeOf(doc),
    renamedAt: doc.renamedAt ?? 0,
  };
}

const row = ({ id, name, kind, updatedAt, bytes }) => ({ id, name, kind, updatedAt, bytes });

// Two copies are the same board state whatever order their keys are in.
const fingerprint = (doc) => JSON.stringify(doc, (_, value) =>
  isMap(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value);

function write(transaction, doc, revision = crypto.randomUUID()) {
  const entry = { ...entryFor(doc), revision };
  transaction.objectStore('boards').put(doc, doc.id);
  transaction.objectStore('meta').put(entry, INDEX + doc.id);
  return entry;
}

function remove(transaction, id) {
  transaction.objectStore('boards').delete(id);
  transaction.objectStore('meta').delete(INDEX + id);
}

// `reason` is "deleted" for a board the user removed, "replaced" for the losing
// copy of a board that lives on.
function discard(transaction, doc, reason) {
  transaction.objectStore('trash').add({ id: doc.id, reason, deletedAt: Date.now(), board: doc });
}

/** Trash entries for one board, newest first, with their store keys. */
async function trashed(transaction, id) {
  const index = transaction.objectStore('trash').index('id');
  const [keys, values] = await Promise.all([done(index.getAllKeys(id)), done(index.getAll(id))]);
  return values.map((value, i) => ({ ...value, key: keys[i] }))
    .sort((a, b) => b.deletedAt - a.deletedAt || b.key - a.key);
}

async function purgeTrash(db) {
  await run(db, ['trash'], 'readwrite', async (transaction) => {
    const store = transaction.objectStore('trash');
    const expired = IDBKeyRange.upperBound(Date.now() - TRASH_MS);
    for (const key of await done(store.index('deletedAt').getAllKeys(expired))) store.delete(key);
  });
}

// ----------------------------------------------------- localStorage fallback
//
// When IndexedDB refuses a write, the board goes to localStorage instead, under
// the key earlier versions used. It moves back the next time the database opens.

const fallbackKey = (id) => storageKey(`cache:board:${id}`);

function readFallback(id) {
  try {
    const doc = JSON.parse(localStorage.getItem(fallbackKey(id)) ?? 'null');
    return isMap(doc) ? doc : null;
  } catch { return null; }
}

function writeFallback(doc) {
  try { localStorage.setItem(fallbackKey(doc.id), JSON.stringify(doc)); return true; }
  catch { return false; }
}

function dropFallback(id) {
  try { localStorage.removeItem(fallbackKey(id)); } catch { /* private mode */ }
}

function fallbackIds() {
  const prefix = fallbackKey('');
  try {
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
      .filter((key) => key?.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
  } catch { return []; }
}

// A fallback copy exists only because a later write failed, so it wins a tie.
const newest = (stored, fallback) =>
  !stored ? fallback : fallback && stamp(fallback) >= stamp(stored) ? fallback : stored;

// True if `next` lacks something `doc` holds without ever having deleted it.
const wouldErase = (doc, next) => ['objects', 'strokes'].some((kind) =>
  Object.keys(doc[kind] ?? {}).some((id) => !next[kind]?.[id] && !next.deleted?.[id]));

async function adoptFallbacks(db) {
  for (const id of fallbackIds()) {
    const copy = readFallback(id);
    if (!copy || copy.id !== id) continue;
    await run(db, ALL, 'readwrite', async (transaction) => {
      const stored = await done(transaction.objectStore('boards').get(id));
      // Not a later state of the stored board (made while it could not be read):
      // keep what it is about to replace.
      if (stored && newest(stored, copy) === copy && wouldErase(stored, copy)) discard(transaction, stored, 'replaced');
      if (stored && newest(stored, copy) === stored) discard(transaction, copy, 'replaced');
      else await put(transaction, copy, { onlyNewer: true });
    });
    dropFallback(id);
  }
}

// ------------------------------------------------------------------- boards

// Saves a board unless the user deleted it; then only the trashed copy moves on,
// so a tab that still has it open neither revives it nor loses its edits.
async function put(transaction, doc, { onlyNewer = false } = {}) {
  const known = await done(transaction.objectStore('meta').get(INDEX + doc.id));
  if (known && revisions.has(doc) && revisions.get(doc) !== known.revision) {
    return { conflict: true };
  }
  if (!known) {
    const gone = (await trashed(transaction, doc.id)).find((item) => item.reason === 'deleted');
    if (gone) {
      if (stamp(doc) >= stamp(gone.board)) {
        const { key, ...value } = gone;
        transaction.objectStore('trash').put({ ...value, board: doc }, key);
        return { trashed: true, kept: true };
      }
      return { trashed: true };
    }
  }
  if (onlyNewer && known && stamp(doc) < known.updatedAt) return { entry: known };
  const value = { ...doc };
  // A tab that loaded the board before a rename must not put the old name back.
  if (known && (known.renamedAt > (doc.renamedAt ?? 0) || (known.renamedAt && known.renamedAt === doc.renamedAt && known.name > doc.name))) Object.assign(value, { name: known.name, renamedAt: known.renamedAt });
  value.updatedAt = stamp(doc) || known?.updatedAt || Date.now();
  return { entry: write(transaction, value) };
}

/** The index only: listing never loads a board. Newest first. */
export async function listBoards() {
  const entries = await transact(['meta'], 'readonly', (transaction) =>
    done(transaction.objectStore('meta').getAll(IDBKeyRange.bound(INDEX, `${INDEX}\uffff`))));
  return entries.map(row).sort((a, b) => b.updatedAt - a.updatedAt);
}

/** The board, or null if there is none. Throws if storage cannot tell. */
export async function loadBoard(id) {
  if (!id) return null;
  let stored;
  try {
    stored = await transact(['boards', 'meta'], 'readonly', async transaction => {
      const [doc, entry] = await Promise.all([
        done(transaction.objectStore('boards').get(id)),
        done(transaction.objectStore('meta').get(INDEX + id)),
      ]);
      if (doc) revisions.set(doc, entry?.revision);
      return doc;
    });
  } catch (error) {
    const fallback = readFallback(id);
    if (fallback) return fallback;
    throw error;
  }
  return newest(stored, readFallback(id)) ?? null;
}

/**
 * Store a whole board. A rejection has `code`, and `kept` says whether a copy
 * still reached this device, so the caller never loses a board unknowingly.
 */
export async function saveBoard(doc) {
  if (!doc?.id) throw failure('failed', new TypeError('A board needs an id'));
  let result;
  try {
    result = await transact(ALL, 'readwrite', (transaction) => put(transaction, doc));
  } catch (error) {
    // A new object: one failed open is shared by every caller waiting on it.
    throw Object.assign(failure(error.code, error.cause), { kept: writeFallback(doc) });
  }
  if (result.conflict) throw failure('conflict');
  if (result.trashed) throw Object.assign(failure('trashed'), { kept: Boolean(result.kept) });
  revisions.set(doc, result.entry.revision);
  dropFallback(doc.id);
  return row(result.entry);
}

export async function renameBoard(id, name) {
  const entry = await transact(ALL, 'readwrite', async (transaction) => {
    const stored = await done(transaction.objectStore('boards').get(id));
    const doc = newest(stored, readFallback(id));
    if (!doc) throw failure('missing');
    const now = Date.now();
    const entry = await done(transaction.objectStore('meta').get(INDEX + id));
    return write(transaction, { ...doc, name: String(name).trim() || 'Untitled board', renamedAt: now, updatedAt: now }, entry?.revision);
  });
  dropFallback(id);
  return row(entry);
}

/** Move a board to the trash. False if there was no such board. */
export async function deleteBoard(id) {
  const found = await transact(ALL, 'readwrite', async (transaction) => {
    const stored = await done(transaction.objectStore('boards').get(id));
    const doc = newest(stored, readFallback(id));
    if (!doc) return false;
    discard(transaction, doc, 'deleted');
    remove(transaction, id);
    return true;
  });
  dropFallback(id);
  return found;
}

/** Newest first. A board can appear twice if two different copies were replaced. */
export async function listTrash() {
  const [keys, items] = await transact(['trash'], 'readonly', (transaction) => {
    const store = transaction.objectStore('trash');
    return Promise.all([done(store.getAllKeys()), done(store.getAll())]);
  });
  const cutoff = Date.now() - TRASH_MS;
  return items
    .map((item, i) => ({ ...row(entryFor(item.board)), key: keys[i], deletedAt: item.deletedAt }))
    .filter((item) => item.deletedAt > cutoff)
    .sort((a, b) => b.deletedAt - a.deletedAt || b.key - a.key);
}

/**
 * Bring back the latest trashed copy of a board, or the one with `key` from
 * listTrash(). A live board with that id changes places with it.
 */
export async function restoreBoard(id, key) {
  const doc = await transact(ALL, 'readwrite', async (transaction) => {
    const items = await trashed(transaction, id);
    const item = key == null ? items[0] : items.find((candidate) => candidate.key === key);
    if (!item) throw failure('missing');
    const live = newest(await done(transaction.objectStore('boards').get(id)), readFallback(id));
    if (live) discard(transaction, live, 'replaced');
    transaction.objectStore('trash').delete(item.key);
    transaction.objectStore("meta").delete("p2p:grant:" + id);
    write(transaction, item.board);
    return item.board;
  });
  dropFallback(id);
  return doc;
}

// ------------------------------------------------------------------- backup

export async function exportLibrary() {
  const stored = await transact(['boards'], 'readonly', (transaction) => done(transaction.objectStore('boards').getAll()));
  const boards = new Map(stored.map((doc) => [doc.id, doc]));
  for (const id of fallbackIds()) {
    const copy = readFallback(id);
    if (copy?.id === id) boards.set(id, newest(boards.get(id), copy));
  }
  // One part per board, so a large library is never a single giant string.
  const parts = [`{"format":"${FORMAT}","version":1,"exportedAt":${Date.now()},"boards":[`];
  [...boards.values()].forEach((doc, i) => parts.push(`${i ? ',' : ''}${JSON.stringify(doc)}`));
  parts.push(']}');
  return new Blob(parts, { type: 'application/json' });
}

async function readLibrary(file) {
  let library;
  try { library = JSON.parse(await file.text()); }
  catch (cause) { throw new Error('This file is not a Quanta library: it is not readable JSON.', { cause }); }
  if (library?.format !== FORMAT || !Array.isArray(library.boards)) throw new Error('This file is not a Quanta library.');
  if (library.version !== 1) throw new Error('This Quanta library was made by a newer version. Update Quanta, then import it.');
  return library.boards;
}

const isBoard = (doc) => isMap(doc) && typeof doc.id === 'string' && doc.id !== ''
  && ['objects', 'strokes', 'deleted'].every((key) => doc[key] === undefined || isMap(doc[key]));

// Merge one imported board. Newer wins; whatever loses is kept in the trash.
async function importOne(transaction, incoming) {
  const { id } = incoming;
  const stored = await done(transaction.objectStore('boards').get(id));
  const local = newest(stored, readFallback(id));
  // A fallback copy is about to be dropped, so it has to be in the library.
  if (local && local !== stored) write(transaction, local);
  const print = fingerprint(incoming);
  if (local && fingerprint(local) === print) return 'skipped';
  const copies = await trashed(transaction, id);
  if (!local) {
    for (const item of copies) {
      if (fingerprint(item.board) === print) transaction.objectStore('trash').delete(item.key);
    }
    transaction.objectStore("meta").delete("p2p:grant:" + id);
    write(transaction, incoming);
    return 'added';
  }
  if (stamp(incoming) > stamp(local)) {
    discard(transaction, local, 'replaced');
    transaction.objectStore("meta").delete("p2p:grant:" + id);
    write(transaction, incoming);
    return 'updated';
  }
  // Importing the same old backup again must not fill the trash with copies.
  if (!copies.some((item) => fingerprint(item.board) === print)) discard(transaction, incoming, 'replaced');
  return 'skipped';
}

/** All or nothing: a failed import leaves the library as it was. */
export async function importLibrary(file) {
  const boards = await readLibrary(file);
  const counts = { added: 0, updated: 0, skipped: 0 };
  await transact(ALL, 'readwrite', async (transaction) => {
    for (const doc of boards) {
      if (!isBoard(doc)) { counts.skipped += 1; continue; }
      const incoming = { ...doc, objects: doc.objects ?? {}, strokes: doc.strokes ?? {}, deleted: doc.deleted ?? {} };
      counts[await importOne(transaction, incoming)] += 1;
    }
  });
  for (const doc of boards) if (isBoard(doc)) dropFallback(doc.id);
  return counts;
}

// ------------------------------------------------------------------- device

/** Ask the browser not to evict the boards when space runs low. */
export async function requestPersistence() {
  try {
    const storage = globalThis.navigator?.storage;
    if (await storage?.persisted?.()) return { persisted: true };
    return { persisted: Boolean(await storage?.persist?.()) };
  } catch { return { persisted: false }; }
}

/** Nulls where the browser will not say. */
export async function storageEstimate() {
  try {
    const { usage = null, quota = null } = await globalThis.navigator.storage.estimate();
    return { usage, quota };
  } catch { return { usage: null, quota: null }; }
}
