import assert from "node:assert/strict";
import { contract } from "./harness.mjs";

const signatures = {
  p2p: { newSecret: 0, roomIdFor: 1, joinRoom: 1 },
  "board-merge": { applyChanges: 2, normalize: 1 },
  "p2p-sync": { createBoardSync: 1 },
  "local-library": {
    listBoards: 0, loadBoard: 1, saveBoard: 1, renameBoard: 2, deleteBoard: 1,
    listTrash: 0, restoreBoard: 2, // (id, key?) per contract 5.3 as amended
    exportLibrary: 0, importLibrary: 1,
    requestPersistence: 0, storageEstimate: 0,
  },
  "p2p-share": { openP2PShareDialog: 2, createStatusPill: 2, showGuestWaiting: 1, askGuestName: 1 },
  "p2p-validate": { validateMessage: 2, sanitizeBoard: 2, LIMITS: "object" },
  "p2p-config": { relayUrl: 1, iceServers: 1, probeConnectivity: 2, watchNetwork: 1 },
};

await contract("api-shape", Object.keys(signatures), async ({ page, available, signalUrl }) => {
  const p = await page();
  const failures = await p.evaluate(async ({ signatures, available, signalUrl }) => {
    const failures = [];
    // Function.length omits defaulted arguments. Count top-level formal
    // parameters too, so e.g. ({ location, document, stored } = {}) counts as one.
    function arity(fn) {
      const source = Function.prototype.toString.call(fn).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
      if (/^(?:async\s+)?[\w$]+\s*=>/.test(source)) return 1;
      let depth = 0, count = 0, value = false;
      for (const c of source.slice(source.indexOf("(") + 1)) {
        if (depth === 0 && c === ")") return count + Number(value);
        if (depth === 0 && c === ",") { count++; value = false; continue; }
        if ("({[".includes(c)) depth++;
        if (")}]".includes(c)) depth--;
        if (!/\s/.test(c)) value = true;
      }
      return fn.length;
    }
    function check(label, object, spec) {
      for (const [key, expected] of Object.entries(spec)) {
        const value = object[key];
        const actual = typeof value === "function" ? arity(value) : value === null ? "null" : typeof value;
        if (actual !== expected) failures.push(`${label}.${key}: expected ${expected}, got ${actual}`);
      }
    }
    for (const file of available) {
      try {
        const mod = await import("/src/" + file + ".js");
        check(file, mod, signatures[file]);
        if (file === "p2p") {
          const secret = mod.newSecret();
          const ids = new Set();
          for (let i = 0; i < 2; i++) {
            const room = mod.joinRoom({ signalUrl, secret, iceServers: [] });
            check("Room", room, { send: 2, bufferedAmount: 1, on: 2, leave: 0, status: "string", self: "string" });
            if (!(room.ready instanceof Promise) || !(room.peers instanceof Map)) failures.push("Room.ready or peers");
            if (!/^[\w-]{12}$/.test(room.self) || ids.has(room.self)) failures.push("expected a fresh default peerId");
            ids.add(room.self);
            for (const event of ["error", "status", "peer:open", "peer:close", "message"]) room.on(event, () => {})();
            await room.ready;
            if (room.id !== await mod.roomIdFor(secret) || room.bufferedAmount() !== 0) failures.push("Room initial state");
            room.leave();
          }
        }
        if (file === "p2p-sync") {
          const sync = mod.createBoardSync({
            boardId: "contract-board", me: () => ({ name: "Test", color: "#222222" }), getBoard: () => null,
            room: { self: "tester", status: "online", ready: Promise.resolve(), peers: new Map(),
              on: () => () => {}, bufferedAmount: () => 0, send: () => true, leave() {} },
            applyRemote() {}, onBoard() {}, onPresence() {}, onPeerLeft() {}, onRename() {},
          });
          check("BoardSync", sync, { sendOps: 1, sendPresence: 1, sendRename: 1, peers: 0, close: 0 });
          if (!(sync.peers() instanceof Map)) failures.push("BoardSync.peers() must return a Map");
          sync.close();
        }
      } catch (error) { failures.push(file + ": " + error.stack); }
    }
    return failures;
  }, { signatures, available, signalUrl });
  assert.deepEqual(failures, []);
  console.log("Checked", available.join(", "));
}, { partial: true });
