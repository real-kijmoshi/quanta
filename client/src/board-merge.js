// How two copies of a board fold together. Shared by the server edition (doc.js)
// and the peer-to-peer edition (p2p-sync.js), so both merge by the same rules.
//
// Each id is a last-writer-wins register: the value with the newest `updatedAt`
// wins, a tombstone in `deleted` beats a value of the same age, and equal ages
// fall back to comparing the values themselves. That last rule matters once
// there is no server to decide: without it, two devices that wrote the same id
// in the same millisecond would each keep their own version forever.
import { documentKind } from "../../shared/document-kind.js";

export function normalize(doc) {
  doc.kind = documentKind(doc);
  doc.objects ??= {};
  doc.strokes ??= {};
  doc.deleted ??= {};
  doc.settings ??= { background: "dots" };
  return doc;
}

export const stamp = (value) => Number(value?.updatedAt) || 0;

/**
 * A total order on versions of one id: > 0 when `a` wins. Ties on `updatedAt`
 * compare the JSON text, which every replica computes the same way, so the
 * winner never depends on which copy arrived first.
 */
export function compareVersions(a, b) {
  const age = stamp(a) - stamp(b);
  if (age) return age;
  if ((a.by ?? "") !== (b.by ?? "")) return (a.by ?? "") > (b.by ?? "") ? 1 : -1;
  const left = JSON.stringify(a), right = JSON.stringify(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

const stamped = (settings) => ({ ...settings, updatedAt: stamp(settings) });

/**
 * Settings carry no timestamp in the server edition, where the server orders
 * writes, so unstamped settings still merge key by key as before. Once either
 * side is stamped (peer-to-peer), the whole object is one register.
 */
export function mergeSettings(mine = {}, theirs = {}) {
  if (!("updatedAt" in mine) && !("updatedAt" in theirs)) return { ...mine, ...theirs };
  const a = stamped(theirs), b = stamped(mine);
  return compareVersions(a, b) > 0 ? a : b;
}

/** Would `value` for `id` replace what `local` holds? */
export function valueWins(local, kind, id, value) {
  if (!value) return false;
  if ((local.deleted[id] ?? -Infinity) >= stamp(value)) return false;
  const mine = local[kind][id];
  return !mine || compareVersions(value, mine) > 0;
}

/** Would a tombstone at `at` for `id` change `local`? */
export function tombstoneWins(local, id, at) {
  const live = [local.objects[id], local.strokes[id]].filter(Boolean);
  // A write newer than the delete (a re-add, an undo) supersedes it.
  if (live.some((value) => stamp(value) > at)) return false;
  return live.length > 0 || at > (local.deleted[id] ?? -Infinity);
}

/**
 * Fold values (a whole board, or a few ids) into a board document.
 * Newest edit per id wins; local tombstones beat older remote values.
 * A tombstone is kept only while it is the newest thing known about its id,
 * so every replica ends with the same `deleted` map, not just the same view.
 */
export function applyChanges(local, remote) {
  const ids = [];
  let ink = false;
  for (const kind of ["objects", "strokes"]) {
    for (const [id, value] of Object.entries(remote[kind] ?? {})) {
      if (!valueWins(local, kind, id, value)) continue;
      local[kind][id] = value;
      if ("updatedAt" in local) local.updatedAt = Math.max(stamp(local), stamp(value));
      delete local.deleted[id];
      if (kind === "objects") ids.push(id);
      else ink = true;
    }
  }
  for (const [id, raw] of Object.entries(remote.deleted ?? {})) {
    const at = Number(raw) || 0;
    if (!tombstoneWins(local, id, at)) continue;
    if ("updatedAt" in local) local.updatedAt = Math.max(stamp(local), at);
    local.deleted[id] = Math.max(at, local.deleted[id] ?? 0);
    if (local.objects[id]) {
      delete local.objects[id];
      ids.push(id);
    }
    if (local.strokes[id]) {
      delete local.strokes[id];
      ink = true;
    }
  }
  if (remote.settings) {
    local.settings = mergeSettings(local.settings, remote.settings);
    if ("updatedAt" in local) local.updatedAt = Math.max(stamp(local), stamp(local.settings));
  }
  return { ids, ink };
}

/**
 * Only the parts of `remote` that would change `local`, or null. Lets a peer
 * skip re-rendering for duplicates and replays, which change nothing.
 */
export function newerChanges(local, remote) {
  const out = { objects: {}, strokes: {}, deleted: {} };
  let count = 0;
  for (const kind of ["objects", "strokes"]) {
    for (const [id, value] of Object.entries(remote[kind] ?? {})) {
      if (valueWins(local, kind, id, value)) { out[kind][id] = value; count += 1; }
    }
  }
  for (const [id, raw] of Object.entries(remote.deleted ?? {})) {
    const at = Number(raw) || 0;
    if (tombstoneWins(local, id, at)) { out.deleted[id] = at; count += 1; }
  }
  if (remote.settings) {
    const merged = mergeSettings(local.settings, remote.settings);
    if (JSON.stringify(merged) !== JSON.stringify(local.settings)) { out.settings = remote.settings; count += 1; }
  }
  return count ? out : null;
}
