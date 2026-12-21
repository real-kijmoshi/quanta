import { createDialog, openModal, closeModal } from "./dialog.js";
import { app, emit, el, identity, on, prefs, setPrefs, toast, uid } from "./core.js";
import { state, createBoard, openBoard, receivePeerChanges, receivePeerName } from "./doc.js";
import { markBoardShared } from "./run.js";
import { requestPersistence } from "./local-library.js";
import { readGrant, writeGrant } from "./p2p-grants.js";
import { joinRoom, newSecret } from "./p2p.js";
import { relayUrl } from "./p2p-config.js";
import { createBoardSync } from "./p2p-sync.js";
import { sanitizeBoard, validateMessage } from "./p2p-validate.js";
import { createStatusPill, showGuestWaiting, openP2PShareDialog } from "./p2p-share.js";

let room, sync, localId, boardId, secret, waiting;
const events = new EventTarget();
const notify = type => events.dispatchEvent(new Event(type));
const savedRelay = () => relayUrl({
  location: new URL(location.pathname, location.origin),
  stored: prefs("p2p:relay") || (!document.querySelector('meta[name="quanta-signal"]') && location.protocol === "http:" && location.hostname === "127.0.0.1" ? "ws://" + location.host + "/signal" : null),
});
let signalUrl = savedRelay();

function peerLeft(id) {
  const gone = app.peers.get(id);
  if (!gone) return;
  app.peers.delete(id);
  emit("peer:departed", gone);
  emit("peer:left", id);
  emit("peers");
}

function stop() {
  for (const id of app.peers.keys()) peerLeft(id);
  waiting?.close();
  waiting = null;
  sync?.close();
  room?.leave();
  room = sync = null;
  notify("status");
}

function start() {
  if (room) return;
  if (state.board?.id === localId) {
    const doc = state.board;
    const clean = sanitizeBoard(doc);
    if (!clean || ["objects", "strokes", "deleted"].some(kind =>
      Object.keys(clean[kind]).length !== Object.keys(doc[kind]).length)) {
      throw new Error("This board exceeds sharing limits or contains unsupported items. Export a backup and share a smaller board.");
    }
  }
  const active = room = joinRoom({ signalUrl, secret });
  markBoardShared(localId);
  void requestPersistence();
  setPrefs("p2p:active:" + localId, true);
  active.ready.then(() => {
    if (room !== active) return;
    return writeGrant({ localId, wireBoardId: boardId, roomId: active.id, secret, relay: signalUrl, createdAt: Date.now() });
  }).catch(() => toast("Could not save this invitation on your device.", "warn"));
  active.on("status", () => notify("status"));
  for (const event of ["peer:open", "peer:close", "message"]) active.on(event, () => queueMicrotask(() => notify("peers")));
  sync = createBoardSync({
    room, boardId, me: identity,
    onPresence(id, peer) {
      if (room !== active || state.board?.id !== localId) return;
      const previous = app.peers.get(id);
      app.peers.set(id, { ...previous, ...peer });
      emit("peer:update", peer);
      if (!previous) emit("peer:joined", peer);
      if (!previous || previous.name !== peer.name || previous.color !== peer.color) emit("peers");
    },
    onPeerLeft: peerLeft,
    onError: message => toast(message, "warn"),
    getBoard: () => state.board?.id === localId ? { ...state.board, id: boardId } : null,
    validate(message) {
      const result = validateMessage(message, { boardId });
      const incoming = result?.ops ?? result?.board;
      const doc = state.board;
      if (!incoming || doc?.id !== localId) return result;
      for (const id of Object.keys(incoming.objects ?? {})) if (doc.strokes[id]) return null;
      for (const id of Object.keys(incoming.strokes ?? {})) if (doc.objects[id]) return null;
      const projected = { ...doc };
      let total = 0;
      for (const kind of ["objects", "strokes", "deleted"]) {
        projected[kind] = { ...doc[kind], ...incoming[kind] };
        const count = Object.keys(projected[kind]).length;
        if (kind === "objects" && count > 2000) return null;
        total += count;
      }
      if (incoming.settings) projected.settings = incoming.settings;
      if (total > 200000 || new TextEncoder().encode(JSON.stringify(projected)).length > 30 * 1024 * 1024) {
        toast("Shared board size limit reached. Further edits may not sync.", "bad");
        return null;
      }
      return result;
    },
    applyRemote(changes) {
      if (active !== room || state.board?.id !== localId) return;
      const doc = state.board;
      const removed = Object.keys(changes.deleted ?? {}).filter(id => doc.objects[id] || doc.strokes[id]);
      if (removed.length && (removed.length > 20 || removed.length * 4 > Object.keys(doc.objects).length + Object.keys(doc.strokes).length)) {
        const name = doc.name + " (before shared deletion)";
        const copy = { ...structuredClone(doc), id: uid("b"), name };
        createBoard(name, null, copy).then(
          () => toast("Saved a recovery copy before a large deletion. Find it in your board list."),
          () => toast("Could not save the recovery copy. Export your board now.", "bad"),
        );
      }
      receivePeerChanges(localId, changes);
    },
    onRename: (name, at) => receivePeerName(localId, name, at),
    async onBoard(doc) {
      try {
        await createBoard(doc.name, null, { ...doc, folderId: null, id: localId });
        if (room !== active) return;
        waiting?.close();
        waiting = null;
        await openBoard(localId);
      } catch {
        if (room === active) { stop(); toast("Could not save this shared board.", "warn"); }
      }
    },
  });
}

function inviteLink() {
  const url = new URL(location.pathname, location.origin);
  url.searchParams.set("signal", signalUrl);
  url.hash = new URLSearchParams({ p2p: secret, board: boardId });
  return url.href;
}

const controller = {
  status: () => room?.status ?? "off",
  peers: () => Array.from(sync?.peers() ?? [], ([id, peer]) => ({ id, ...peer })),
  selfId: () => room?.self,
  boardName: () => state.board.name,
  relayUrl: () => signalUrl,
  setRelayUrl(value) {
    const live = Boolean(room);
    stop();
    setPrefs("p2p:relay", value);
    signalUrl = savedRelay();
    if (live) start();
  },
  on(type, listener) {
    events.addEventListener(type, listener);
    return () => events.removeEventListener(type, listener);
  },
  start, stop() { setPrefs("p2p:active:" + localId, false); stop(); }, inviteLink,
  resetLink() { stop(); secret = newSecret(); start(); return inviteLink(); },
};

async function prepareShare() {
  if (localId !== state.board.id || !secret) {
    stop();
    const id = state.board.id;
    const grant = await readGrant(id).catch(() => null);
    if (state.board.id !== id) return;
    localId = id;
    boardId = grant?.wireBoardId ?? id;
    secret = grant?.secret ?? newSecret();
    signalUrl = grant?.relay ?? savedRelay();
  }
  return state.board.id === localId;
}

export async function shareLocal() {
  if (await prepareShare()) openP2PShareDialog(controller);
}

export function initPeers(invite) {
  document.querySelector("#shareBtn")?.before(createStatusPill(controller));
  on("board:opened", doc => {
    if (doc.id !== localId) { stop(); secret = null; }
  });
  on("peer:presence", ({ id, body }) => {
    if (id === localId && room && room.bufferedAmount() < 65536) sync?.sendPresence(body);
  });
  on("peer:edits", ({ id, ops }) => { if (id === localId) sync?.sendOps(ops); });
  on("peer:name", ({ id, name }) => { if (id === localId) sync?.sendRename(name); });
  if (!invite) {
    const id = state.board.id;
    if (prefs("p2p:active:" + id)) readGrant(id).then(grant => {
      if (!grant || room || state.board.id !== id) return;
      localId = id;
      boardId = grant.wireBoardId;
      secret = grant.secret;
      signalUrl = grant.relay;
      start();
    }).catch(() => toast("Could not reopen the shared room.", "warn"));
    return;
  }
  if (!invite.valid) return toast("Invalid invitation.", "warn");
  const requested = relayUrl({ stored: prefs("p2p:relay") });
  const dialog = createDialog({ title: "Join shared board?", className: "sheet narrow" });
  const cancel = el("button", { class: "ghost-btn", text: "Cancel", onclick: () => closeModal(dialog) });
  const join = el("button", { class: "solid-btn", text: "Join as a separate copy", onclick() {
    closeModal(dialog);
    signalUrl = requested;
    localId = uid("b");
    ({ board: boardId, secret } = invite);
    waiting = showGuestWaiting({ onCancel() { waiting = null; stop(); } });
    start();
  } });
  dialog.append(
    el("p", { text: "Save a separate copy on this device. Other participants may see your IP address." }),
    el("p", { class: "hint", text: "Relay " + requested }),
    el("div", { class: "sheet-actions" }, [cancel, join]),
  );
  openModal(dialog, { focus: cancel });
}
