import { randomBytes } from "node:crypto";

// Start sync before either data channel opens. Keep board payloads in the
// renderer, and record inbound messages independently of sync's callbacks.
export async function syncPair({ page, signalUrl }, { guest = false, large = false, validate = false, persist = false } = {}) {
  const secret = randomBytes(16).toString("base64url");
  async function start(peerId) {
    const p = await page();
    await p.evaluate(async ({ signalUrl, secret, peerId, guest, large, validate, persist }) => {
      const { joinRoom } = await import("/src/p2p.js");
      const { normalize, applyChanges } = await import("/src/board-merge.js");
      const { createBoardSync } = await import("/src/p2p-sync.js");
      const validator = validate && await import("/src/p2p-validate.js");
      const library = persist && peerId === "bravo" && await import("/src/local-library.js");
      const boardId = "contract-board";
      const at = Date.now() - 10_000;
      const card = (id, text, updatedAt = at) => ({
        id, type: "text", x: 10, y: 10, w: 200, h: 60, z: 1, props: {}, text, createdAt: at, updatedAt,
      });
      const me = () => ({ name: peerId, color: "#123456" });
      const initial = card(peerId, large && peerId === "alpha" ? "x".repeat(31 * 1024 * 1024) + "✓" : peerId);
      const board = guest && peerId === "bravo" ? null : normalize({
        id: boardId, name: "Shared", kind: "board", createdAt: at, updatedAt: at, objects: { [peerId]: initial },
      });
      const room = joinRoom({ signalUrl, secret, peerId, iceServers: [] });
      const s = window.session = {
        board, boardId, room, incoming: [], presence: [], left: [], renames: [], rejected: [], boards: 0,
        saved: Promise.resolve(), peak: 0, queued: [], at,
      };
      function save() {
        if (!library) return;
        const snapshot = structuredClone(s.board);
        s.saved = s.saved.then(() => library.saveBoard(snapshot));
      }
      room.on("message", ({ from, message }) => {
        s.incoming.push({ from, type: message.type, boardId: message.boardId, version: message.version,
          revision: message.ops?.objects?.revision?.text });
      });
      s.edit = (id, text, delta) => {
        const ops = { objects: { [id]: card(id, text, at + delta) }, strokes: {}, deleted: {} };
        applyChanges(s.board, ops);
        s.sync.sendOps(ops);
      };
      if (large && peerId === "alpha") {
        // Queue three revisions in the same turn as the 31 MiB hello, before
        // Chromium has a chance to drain the real bufferedAmount.
        const send = room.send.bind(room);
        room.send = (to, message) => {
          const sent = send(to, message);
          if (message.type === "hello" && sent && !s.peak) {
            s.peak = room.bufferedAmount();
            queueMicrotask(() => {
              for (const [text, delta] of [["first", 1], ["middle", 2], ["latest", 3]]) {
                s.queued.push(room.bufferedAmount());
                s.edit("revision", text, delta);
              }
            });
          }
          return sent;
        };
      }
      s.sync = createBoardSync({
        room, boardId, me, getBoard: () => s.board,
        applyRemote: changes => {
          applyChanges(s.board, changes);
          s.board.updatedAt = Date.now();
          save();
        },
        onBoard: doc => { s.boards++; s.board = normalize(doc); save(); },
        onPresence: (id, body) => s.presence.push({ id, body }),
        onPeerLeft: id => s.left.push(id),
        onRename: name => { s.renames.push(name); s.board.name = name; save(); },
        ...(validator && { validate: message => {
          const clean = validator.validateMessage(message, { boardId });
          if (!clean) s.rejected.push(message.type);
          return clean;
        } }),
      });
      await room.ready;
    }, { signalUrl, secret, peerId, guest, large, validate, persist });
    return p;
  }
  const a = await start("alpha");
  const b = await start("bravo");
  return { a, b };
}
