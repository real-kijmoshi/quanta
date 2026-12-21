// Small per-board change journal; unlike full snapshots, writing this before
// transmission also survives reloads and switching boards during a failure.
import { prefs, storageKey } from './core.js';
const key = id => storageKey(`outbox:${id}`);
export const readOutbox = id => prefs(`outbox:${id}`, null);
// For each card, `base` is the version it was changed from and `sent` the times of versions
// sent without an answer: what it takes to merge the change with newer ones later.
export function queueChanges(id, ops, { base = {}, sent = {} } = {}) {
  const queued = readOutbox(id) ?? { objects: {}, strokes: {}, deleted: {} };
  for (const kind of ['objects', 'strokes', 'deleted']) Object.assign(queued[kind], ops[kind]);
  if (ops.settings) queued.settings = ops.settings;
  queued.base ??= {};
  queued.sent ??= {};
  for (const card of Object.keys(ops.objects ?? {})) {
    for (const [kept, now] of [[queued.base, base], [queued.sent, sent]]) {
      if (now[card]) kept[card] = now[card];
      else delete kept[card];
    }
  }
  try { localStorage.setItem(key(id), JSON.stringify(queued)); return true; }
  catch { return false; }
}
export function acknowledgeChanges(id, sent) {
  const queued = readOutbox(id);
  if (!queued) return;
  for (const kind of ['objects', 'strokes', 'deleted']) {
    for (const [id, value] of Object.entries(sent[kind] ?? {})) {
      // Anything else is newer, perhaps from another tab, and keeps what it was based on.
      if (JSON.stringify(queued[kind][id]) !== JSON.stringify(value)) continue;
      delete queued[kind][id];
      if (kind !== 'objects') continue;
      delete queued.base?.[id];
      delete queued.sent?.[id];
    }
  }
  if (sent.settings && JSON.stringify(queued.settings) === JSON.stringify(sent.settings)) delete queued.settings;
  try {
    if (!queued.settings && ['objects', 'strokes', 'deleted'].every(kind => !Object.keys(queued[kind]).length)) localStorage.removeItem(key(id));
    else localStorage.setItem(key(id), JSON.stringify(queued));
    return true;
  } catch { return false; }
}

// Board names are not part of /ops, so unsent renames are journaled on their
// own, for every board at once: { boardId: name }.
let unsavedRenames = null; // holds the journal if storage refuses a write
export const readRenames = () => unsavedRenames ?? prefs('renames', {});
function writeRenames(renames) {
  try { localStorage.setItem(storageKey('renames'), JSON.stringify(renames)); unsavedRenames = null; return true; }
  catch { unsavedRenames = renames; return false; }
}
export const queueRename = (id, name) => writeRenames({ ...readRenames(), [id]: name });
// Only the name that was sent is cleared; a newer one stays queued.
export function settleRename(id, sent) {
  const { [id]: queued, ...rest } = readRenames();
  return queued === sent ? writeRenames(rest) : true;
}
