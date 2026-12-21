// Local sharing grants (contract section 7.5): which room a board on this device
// is shared through. One record per local board, in the library's `meta` store:
//   { localId, wireBoardId, roomId, secret, active, relay, createdAt }
// `localId` is the board on this device; `wireBoardId` is the id the room uses.
// The owner's two ids match; a guest's differ unless they chose to merge.
//
// Grants never leave the device: the meta store is not exported, replicated or
// sent as presence. This module only borrows the library's database; the
// library creates and upgrades it (so callers open the library first, which
// listBoards() does). When the persistence rewrite gains a meta API, these four
// functions can move there unchanged.
import * as library from "./local-library.js";

const PREFIX = "p2p:grant:";
let opened = null;

const databaseName = () => (globalThis.quantaAccountId ? `quanta-local-${globalThis.quantaAccountId}` : "quanta-local");

function database() {
  const name = databaseName();
  if (opened?.name === name) return opened.db;
  const entry = { name };
  entry.db = library.listBoards().then(() => new Promise((resolve, reject) => {
    // No version: open whatever the library made, and never upgrade it ourselves.
    const request = indexedDB.open(name);
    request.onupgradeneeded = () => request.transaction.abort();
    request.onerror = () => reject(request.error ?? new Error("Board storage is unavailable"));
    request.onsuccess = () => {
      const db = request.result;
      // Let the library upgrade later: never hold the database open against it.
      db.onversionchange = () => { db.close(); if (opened === entry) opened = null; };
      db.onclose = () => { if (opened === entry) opened = null; };
      resolve(db);
    };
  }));
  entry.db.catch(() => { if (opened === entry) opened = null; });
  opened = entry;
  return entry.db;
}

async function run(mode, work) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(["meta"], mode);
    let result;
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error("Board storage failed"));
    const request = work(transaction.objectStore("meta"));
    request.onsuccess = () => { result = request.result; };
  });
}

const clean = (grant) => (grant && typeof grant === "object" && typeof grant.localId === "string" ? grant : null);

export async function readGrant(localId) {
  if (!localId) return null;
  return clean(await run("readonly", (store) => store.get(PREFIX + localId)));
}

export async function listGrants() {
  const all = await run("readonly", (store) => store.getAll(IDBKeyRange.bound(PREFIX, `${PREFIX}\uffff`)));
  return (all ?? []).map(clean).filter(Boolean);
}

export async function grantForRoom(roomId) {
  return (await listGrants()).find((grant) => grant.roomId === roomId) ?? null;
}

export async function writeGrant(grant) {
  const value = { ...grant, updatedAt: Date.now() };
  await run("readwrite", (store) => store.put(value, PREFIX + grant.localId));
  return value;
}

export async function deleteGrant(localId) {
  await run("readwrite", (store) => store.delete(PREFIX + localId));
}
