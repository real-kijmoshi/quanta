import assert from "node:assert/strict";
import { contract, syncFiles } from "./harness.mjs";
import { syncPair } from "./sync-pair.mjs";

await contract("library-sync", [...syncFiles, "local-library"], async env => {
  const { a, b } = await syncPair(env, { guest: true, persist: true });
  await b.waitForFunction(() => session.boards === 1 && session.board?.objects.alpha?.text === "alpha");
  const id = await b.evaluate(async () => {
    await session.saved;
    const { loadBoard } = await import("/src/local-library.js");
    const doc = await loadBoard(session.boardId);
    if (doc.objects.alpha.text !== "alpha") throw Error("First hello was not saved");
    return doc.id;
  });
  await a.evaluate(() => session.edit("alpha", "after live edit", 9));
  await b.waitForFunction(() => session.board.objects.alpha.text === "after live edit");
  const saved = await b.evaluate(async () => {
    await session.saved;
    return { count: session.boards, board: session.board };
  });
  assert.equal(saved.count, 1);
  await a.close();
  await b.reload();
  const { reloaded, json, db } = await b.evaluate(async id => {
    const { exportLibrary, loadBoard } = await import("/src/local-library.js");
    const reloaded = await loadBoard(id);
    const blob = await exportLibrary();
    if (!(blob instanceof Blob)) throw Error("exportLibrary must return a Blob");
    const db = (await indexedDB.databases()).find(db => db.name === "quanta-local");
    return { reloaded, json: await blob.text(), db };
  }, id);
  assert.equal(db?.version, 2);
  assert.deepEqual(reloaded, saved.board);
  const archive = JSON.parse(json);
  assert.equal(archive.format, "quanta-library");
  assert.equal(archive.version, 1);
  assert.deepEqual(archive.boards, [reloaded]);

  // A fresh browser context cannot accidentally read the sending peer's cache.
  const fresh = await env.page();
  const restored = await fresh.evaluate(async ({ json, id }) => {
    const lib = await import("/src/local-library.js");
    const before = await lib.listBoards();
    const counts = await lib.importLibrary(new File([json], "quanta.json", { type: "application/json" }));
    return { before, counts, doc: await lib.loadBoard(id) };
  }, { json, id });
  assert.deepEqual(restored, { before: [], counts: { added: 1, updated: 0, skipped: 0 }, doc: reloaded });
});
