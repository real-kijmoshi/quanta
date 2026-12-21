import assert from "node:assert/strict";
import { contract, syncFiles } from "./harness.mjs";
import { syncPair } from "./sync-pair.mjs";

await contract("validate-sync", [...syncFiles, "p2p-validate"], async env => {
  const { a, b } = await syncPair(env, { validate: true });
  await Promise.all([a, b].map(p => p.waitForFunction(() => session.board.objects.alpha && session.board.objects.bravo)));
  const before = await b.evaluate(() => structuredClone(session.board.objects));
  const count = await a.evaluate(() => {
    const { boardId, room, board } = session;
    const invalid = { ...board.objects.alpha, id: "bad", type: "unsupported-object" };
    const messages = [
      { type: "unknown", boardId },
      { type: "rename", boardId, name: "Invalid timestamp", at: "not-a-number" },
      { type: "ops", boardId, ops: null },
      { type: "ops", boardId, ops: { objects: { bad: invalid }, strokes: {}, deleted: {} } },
      { type: "rename", boardId: "different-board", name: "Wrong board", at: Date.now() },
      { type: "bye", boardId: "different-board" },
    ];
    for (const msg of messages) {
      if (!room.send("bravo", msg)) throw Error("Failed to deliver fixture " + msg.type);
    }
    // This valid edit is an ordered barrier after all malformed messages.
    session.edit("after", "still connected", 7);
    return messages.length;
  });
  await b.waitForFunction(() => session.board.objects.after?.text === "still connected");
  const result = await b.evaluate(() => {
    const { after, ...objects } = session.board.objects;
    return { objects, rejected: session.rejected, left: session.left, renames: session.renames,
      incoming: session.incoming.length, ready: session.sync.peers().get("alpha")?.ready };
  });
  assert(result.incoming >= count + 2, "Expected hello, every hostile message and the final ops");
  assert(result.rejected.includes("ops"), "Malformed ops never reached the validator or were accepted");
  assert.deepEqual(result.objects, before);
  assert.deepEqual(result.renames, []);
  assert.deepEqual(result.left, []);
  assert.equal(result.ready, true);
  await b.evaluate(() => session.sync.sendRename("Healthy"));
  await a.waitForFunction(() => session.board.name === "Healthy");
});
