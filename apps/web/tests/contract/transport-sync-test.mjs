import assert from "node:assert/strict";
import { contract, syncFiles } from "./harness.mjs";
import { syncPair } from "./sync-pair.mjs";

await contract("transport-sync", syncFiles, async env => {
  const { a, b } = await syncPair(env, { large: true });
  for (const [p, other] of [[a, "bravo"], [b, "alpha"]]) {
    await p.waitForFunction(id => session.board.objects[id] && session.sync.peers().get(id)?.ready, other, { timeout: 65_000 });
    assert.equal(await p.evaluate(id => session.incoming.some(m => m.type === "hello" && m.from === id &&
      m.version === 1 && m.boardId === session.boardId), other), true);
    assert.deepEqual(await p.evaluate(id => {
      const { name, color, ready } = session.sync.peers().get(id);
      return { name, color, ready };
    }, other), { name: other, color: "#123456", ready: true });
  }
  assert(await b.evaluate(() => session.board.objects.alpha.text === "x".repeat(31 * 1024 * 1024) + "✓"));
  const amounts = await a.evaluate(() => session.queued);
  assert.equal(amounts.length, 3);
  assert(amounts.every(amount => amount > 1024 * 1024), "Edits must actually exercise backpressure");
  await a.waitForFunction(() => session.room.bufferedAmount() === 0);
  await b.waitForFunction(() => session.board.objects.revision?.text === "latest");
  assert.deepEqual(await b.evaluate(() => session.incoming.filter(m => m.revision).map(m => m.revision)), ["latest"]);

  await b.evaluate(() => {
    session.edit("reply", "reverse", 5);
    session.sync.sendPresence({ name: "bravo", color: "#123456", x: 43, y: 21 });
    session.sync.sendRename("Updated");
  });
  await a.waitForFunction(() => session.board.objects.reply?.text === "reverse" &&
    session.presence.some(({ id, body }) => id === "bravo" && body.id === id && body.x === 43 && body.y === 21) &&
    session.board.name === "Updated");
  await b.evaluate(() => {
    const old = session.board.objects.reply;
    const stroke = { id: "ink", tool: "pen", points: [[0, 0], [1, 1]], updatedAt: old.updatedAt + 1 };
    const ops = { objects: {}, strokes: { ink: stroke }, deleted: { reply: stroke.updatedAt } };
    session.sync.sendOps(ops);
    // Replay the same wire operations and then the write that predates the deletion.
    for (const replay of [ops, { objects: { reply: old }, strokes: {}, deleted: {} }]) {
      session.room.send(null, { type: "ops", boardId: session.boardId, ops: replay });
    }
    session.room.send(null, { type: "rename", boardId: session.boardId, name: "Stale", at: 1 });
    session.sync.close();
  });
  await a.waitForFunction(() => session.left.includes("bravo") && session.incoming.some(m => m.type === "bye"));
  assert(await a.evaluate(() => !session.board.objects.reply &&
    session.board.strokes.ink?.updatedAt === session.board.deleted.reply && !!session.board.deleted.reply));
  assert.deepEqual(await a.evaluate(() => session.renames), ["Updated"]);
  assert(await a.evaluate(() => session.incoming.every(m => m.boardId === session.boardId)));
});
