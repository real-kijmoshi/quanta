// The board snapshot the app recovers from. It lives in the device's board
// library (IndexedDB), which keeps the localStorage fallback for private mode
// and readable legacy snapshots.
import { loadBoard, saveBoard } from './local-library.js';

export async function readCachedBoard(id) {
  try { return await loadBoard(id); }
  catch { return null; }
}

/** True when a copy of the board is on this device, wherever it ended up. */
export async function cacheBoard(doc) {
  try { await saveBoard(doc); return true; }
  catch (error) { return Boolean(error.kept); }
}
