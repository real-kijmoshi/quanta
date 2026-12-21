// Old releases preloaded sample boards. Keep the originals in IndexedDB and
// backups, but omit unmodified copies from the working library.
import { prefs } from "./core.js";
import { loadBoard } from "./local-library.js";

import { sampleSignature } from "./sample-signature.js";

export async function visibleBoards(rows) {
  if (!rows.some(row => row.id.startsWith("b_demo_"))) return rows;
  const samples = await fetch("demo/signatures.json").then(r => r.json()).catch(() => null);
  if (!samples?.boards || !globalThis.crypto?.subtle) return rows;
  const hidden = new Set();
  for (const sample of samples.boards) {
    const row = rows.find(row => row.id === sample.id);
    if (!row || row.folderId || row.name !== sample.name || prefs("starredBoards", []).includes(row.id)
        || prefs("p2p:active:" + row.id)) continue;
    const saved = await loadBoard(row.id).catch(() => null);
    if (saved && await sampleSignature(saved) === sample.signature) hidden.add(row.id);
  }
  return rows.filter(row => !hidden.has(row.id));
}
