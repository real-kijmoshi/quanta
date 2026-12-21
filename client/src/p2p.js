// Peer-to-peer transport for the 1.0.0 beta: room secrets, encrypted signaling and a
// WebRTC full mesh. docs/P2P_PROTOCOL.md sections 1 and 3 are the contract; this file
// uses only browser APIs so the static site needs no server beyond the relay.

const DEFAULT_ICE = [{ urls: "stun:stun.cloudflare.com:3478" }, { urls: "stun:stun.l.google.com:19302" }];
const PEER_ID = /^[A-Za-z0-9_-]{4,64}$/;
const CHUNK_OVER = 16 * 1024; // bytes of JSON before a message is split
const CHUNK_PART = 8 * 1024; // characters per part: even escaped or multibyte, a frame stays far below 64 KiB
const MAX_MESSAGE = 32 * 1024 * 1024;
const MAX_PARTS = 4096;
const CHUNK_TTL = 30_000;
const DEAD_AFTER = 20_000;
const BACKOFF_MIN = 500;
const BACKOFF_MAX = 15_000;
const PING_EVERY = 20_000;
const SILENT_LIMIT = 45_000; // a socket quiet this long is dead even if the browser has not noticed
const HIGH_WATER = 1024 * 1024; // past this, frames wait for bufferedamountlow instead of overflowing the channel
const LOW_WATER = 256 * 1024;
const REPLACED = 4000; // the relay closes an older connection that used our peerId
const ROOM_FULL = 4001;
// The relay allows about 50 signals a second (burst 100); staying under it means a joiner
// meshing with 15 peers is never cut off mid-negotiation.
const SIGNAL_RATE = 40;
const SIGNAL_BURST = 80;
const CANDIDATE_BATCH = 50; // ms of ICE candidates gathered into one signal

const utf8 = new TextEncoder();

// ---- Section 1: secret, roomId, signaling key ----

export function newSecret() {
  return toBase64url(crypto.getRandomValues(new Uint8Array(16)));
}

export async function roomIdFor(secret) {
  const digest = await crypto.subtle.digest("SHA-256", utf8.encode("quanta-room:" + secret));
  return toBase64url(new Uint8Array(digest));
}

async function signalKey(secret, info = "signal") {
  const ikm = await crypto.subtle.importKey("raw", utf8.encode(secret), "HKDF", false, ["deriveKey"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: utf8.encode("quanta-p2p"), info: utf8.encode(info) };
  return crypto.subtle.deriveKey(params, ikm, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function encrypt(key, plain, iv = crypto.getRandomValues(new Uint8Array(12)), additionalData = new Uint8Array()) {
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, utf8.encode(plain)));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return toBase64url(out);
}

/** The decrypted JSON, or null for anything that is not ours: AES-GCM rejects tampering. */
async function decrypt(key, data, additionalData = new Uint8Array()) {
  try {
    const bytes = fromBase64url(data);
    if (bytes.length < 12 + 16) return null;
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData }, key, bytes.subarray(12));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}

function toBase64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text) {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const randomId = () => toBase64url(crypto.getRandomValues(new Uint8Array(9)));

// ---- Chunking ----

/** The frames for one encoded message, or null when it is over the limit. */
function framesFor(encoded, id) {
  const bytes = encoded.length * 3 <= CHUNK_OVER ? encoded.length : utf8.encode(encoded).length;
  if (bytes > MAX_MESSAGE) return null;
  if (bytes <= CHUNK_OVER) return [encoded];
  const parts = [];
  for (let start = 0; start < encoded.length; ) {
    let end = Math.min(start + CHUNK_PART, encoded.length);
    // Keep surrogate pairs whole so every part is valid text on its own.
    const last = encoded.charCodeAt(end - 1);
    if (end < encoded.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    parts.push(encoded.slice(start, end));
    start = end;
  }
  if (parts.length > MAX_PARTS) return null;
  return parts.map((d, i) => JSON.stringify({ $chunk: id, i, of: parts.length, d }));
}

// ---- Section 3: the room ----

/** A fresh peerId per join by default, so a reload never collides with its own stale connection. */
export function joinRoom({ signalUrl, secret, peerId = randomId(), iceServers = DEFAULT_ICE }) {
  if (!PEER_ID.test(peerId ?? "")) throw new TypeError("peerId must match " + PEER_ID);
  if (!/^[A-Za-z0-9_-]{22}$/.test(secret) || toBase64url(fromBase64url(secret)) !== secret) throw new TypeError("secret is required");

  const handlers = new Map();
  const links = new Map(); // peerId -> the current connection to that peer
  const members = new Set(); // who the relay says is in the room
  const inboxes = new Map(); // peerId -> promise chain, so signals apply in arrival order
  let key = null;
  let ws = null;
  let backoff = BACKOFF_MIN;
  let retryTimer = 0;
  let pingTimer = 0;
  let lastHeard = 0;
  let left = false;
  let outbox = Promise.resolve(); // keeps encrypted signals in order: an offer before its candidates
  let pending = []; // signals waiting for a token
  let tokens = SIGNAL_BURST;
  let refilled = Date.now();
  let pumpTimer = 0;
  let chunkSeq = 0;

  const room = {
    id: "",
    self: peerId,
    status: "connecting",
    peers: new Map(),
    ready: null,
    send,
    bufferedAmount,
    on,
    leave,
  };
  room.ready = Promise.all([roomIdFor(secret), signalKey(secret)]).then(([id, derived]) => {
    room.id = id;
    key = derived;
  });
  room.ready.then(connect, () => setStatus("offline"));

  function on(event, handler) {
    if (!handlers.has(event)) handlers.set(event, new Set());
    handlers.get(event).add(handler);
    return () => handlers.get(event)?.delete(handler);
  }

  function emit(event, value) {
    for (const handler of [...(handlers.get(event) ?? [])]) {
      // One broken listener must not stop the transport or the other listeners.
      try { handler(value); } catch (error) { globalThis.reportError?.(error); }
    }
  }

  function setStatus(status) {
    if (room.status === status) return;
    room.status = status;
    emit("status", status);
  }

  // ---- Signaling socket ----

  function connect() {
    if (left) return;
    let socket;
    try {
      const url = new URL(signalUrl);
      url.searchParams.set("room", room.id);
      url.searchParams.set("peer", peerId);
      socket = new WebSocket(url);
    } catch {
      setStatus("offline"); // a malformed URL will never work: do not spin on it
      return;
    }
    ws = socket;
    setStatus("connecting");
    socket.onopen = () => {
      lastHeard = Date.now();
      pingTimer = setInterval(() => ping(socket), PING_EVERY);
    };
    socket.onmessage = (event) => { if (ws === socket) onRelay(event.data); };
    socket.onclose = (event) => dropSocket(socket, event.code);
  }

  function ping(socket) {
    if (Date.now() - lastHeard > SILENT_LIMIT) return dropSocket(socket, 1006);
    if (socket.readyState === WebSocket.OPEN) socket.send('{"type":"ping"}');
  }

  function dropSocket(socket, code) {
    if (ws !== socket) return;
    ws = null;
    clearInterval(pingTimer);
    socket.onopen = socket.onmessage = socket.onclose = null;
    try { socket.close(1000); } catch { /* already closing */ }
    setStatus("offline");
    pending = [];
    // Replaced means this peerId is live in another tab: reconnecting would evict it in turn.
    // A full room stays full until someone leaves, which the app learns from the error.
    if (code === ROOM_FULL) emit("error", { code: "room-full" });
    if (left || code === REPLACED || code === ROOM_FULL) return;
    retryTimer = setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, BACKOFF_MAX);
  }

  function onRelay(raw) {
    lastHeard = Date.now();
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg?.type === "welcome" && Array.isArray(msg.peers)) welcome(msg.peers);
    else if (msg?.type === "join" && msg.peer !== peerId) joined(msg.peer);
    else if (msg?.type === "leave") departed(msg.peer);
    else if (msg?.type === "signal") onSignal(msg.from, msg.data);
    else if (msg?.type === "error" && msg.code === "rate-limited") slowDown();
  }

  function welcome(peers) {
    backoff = BACKOFF_MIN;
    members.clear();
    for (const id of peers) if (members.size < 15 && id !== peerId && PEER_ID.test(id)) members.add(id);
    setStatus("online");
    // Open channels survive a relay outage. Anything half-negotiated may have lost
    // signals while we were away, so it starts over. A snapshot, because renew re-adds keys.
    for (const [id, link] of [...links]) {
      if (link.open) continue;
      if (members.has(id)) renew(id);
      else closeLink(link);
    }
    for (const id of members) if (!links.has(id)) createLink(id);
  }

  function joined(id) {
    if (!PEER_ID.test(id ?? "") || (!members.has(id) && members.size >= 15)) return;
    members.add(id);
    const link = links.get(id);
    if (!link) createLink(id);
    else if (!link.open) renew(id);
  }

  function departed(id) {
    members.delete(id);
    inboxes.delete(id);
    const link = links.get(id);
    // A peer whose channel is still open only lost the relay; WebRTC decides when it is gone.
    if (link && !link.open) closeLink(link);
  }

  // Each signal names the sending connection (sid) and the one it answers (rsid), so a peer
  // that reloads, or a connection we replaced, never mixes into the current negotiation.
  // The room envelope hides the challenge exchange and the message kind.
  // Only directional session keys protect SDP and ICE inside that envelope.
  function signal(link, body) {
    if (links.get(link.id) !== link) return;
    if (!body.hello && !link.remoteSid) {
      if (link.waiting.length < 128) link.waiting.push(body);
      return;
    }
    const header = { from: peerId, to: link.id, sid: link.sid, rsid: link.remoteSid };
    if (body.hello) pending.push({ to: link.id, header, body });
    else {
      if (link.sent >= 2 ** 20) return renew(link.id);
      const seq = ++link.sent;
      pending.push({ to: link.id, header, body, seq });
    }
    pump();
  }

  function direction({ from, to, sid, rsid }, seq, kind) {
    const info = ["quanta-signal", 2, room.id, from, to, ...[sid, rsid].sort()];
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, BigInt(seq));
    const aad = utf8.encode(JSON.stringify([...info, seq, kind]));
    return { derived: signalKey(secret, JSON.stringify(info)), iv, aad };
  }

  /** Sends queued signals as fast as the token bucket allows. */
  function pump() {
    clearTimeout(pumpTimer);
    pumpTimer = 0;
    const now = Date.now();
    tokens = Math.min(SIGNAL_BURST, tokens + ((now - refilled) / 1000) * SIGNAL_RATE);
    refilled = now;
    while (pending.length && tokens >= 1) {
      tokens -= 1;
      const { to, header, body, seq } = pending.shift();
      outbox = outbox.then(async () => {
        const socket = ws;
        if (!socket || socket.readyState !== WebSocket.OPEN) return; // the welcome after reconnecting renews these links
        let payload = body;
        if (seq) {
          const kind = body.description ? "description" : "candidates";
          const { derived, iv, aad } = direction(header, seq, kind);
          payload = { seq, kind, sealed: await encrypt(await derived, JSON.stringify(body), iv, aad) };
        }
        const data = await encrypt(key, JSON.stringify({ ...header, ...payload }));
        if (links.get(to)?.sid === header.sid && ws === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "signal", to, data }));
      }).catch(() => {});
    }
    if (pending.length) pumpTimer = setTimeout(pump, Math.ceil(((1 - tokens) / SIGNAL_RATE) * 1000));
  }

  /** The relay dropped a signal for going too fast: pause a second's worth. A lost signal is
   * recovered by the dead timer, which starts the connection over. */
  function slowDown() {
    tokens = Math.min(tokens, 0) - SIGNAL_RATE;
    pump();
  }

  /** ICE candidates arrive in bursts; one signal per 50 ms keeps the relay's budget for offers. */
  function queueCandidate(link, candidate) {
    if (candidate) link.candidates.push(candidate);
    if (!candidate) flushCandidates(link);
    else if (!link.candidateTimer) link.candidateTimer = setTimeout(() => flushCandidates(link), CANDIDATE_BATCH);
  }

  function flushCandidates(link) {
    clearTimeout(link.candidateTimer);
    link.candidateTimer = 0;
    if (link.candidates.length && links.get(link.id) === link) signal(link, { candidates: link.candidates });
    link.candidates = [];
  }

  function onSignal(from, data) {
    if (typeof from !== "string" || from === peerId || typeof data !== "string") return;
    if (!members.has(from)) return;
    const next = (inboxes.get(from) ?? Promise.resolve()).then(() => applySignal(from, data)).catch(() => {});
    inboxes.set(from, next);
  }

  async function applySignal(from, data) {
    const msg = await decrypt(key, data);
    // `from` and `to` are inside the ciphertext, so the relay cannot redirect a signal.
    if (left || !msg || msg.from !== from || msg.to !== peerId || typeof msg.sid !== "string") return;
    const link = links.get(from);
    if (!link || !/^[A-Za-z0-9_-]{22}$/.test(msg.sid)) return;
    if (msg.hello) {
      if (msg.rsid && msg.rsid !== link.sid) return;
      if (link.remoteSid && link.remoteSid !== msg.sid) return;
      if (link.remoteSid) return;
      link.remoteSid = msg.sid;
      if (link.polite) signal(link, { hello: true });
      for (const body of link.waiting.splice(0)) signal(link, body);
      return;
    }
    if (msg.rsid !== link.sid || msg.sid !== link.remoteSid) return;
    if (!Number.isSafeInteger(msg.seq) || msg.seq <= link.received || msg.seq > 2 ** 20) return;
    if (!["description", "candidates"].includes(msg.kind)) return;
    const { derived, iv, aad } = direction(msg, msg.seq, msg.kind);
    const bytes = fromBase64url(msg.sealed);
    if (!iv.every((byte, i) => byte === bytes[i])) return;
    const body = await decrypt(await derived, msg.sealed, aad);
    if (!body || links.get(from) !== link || msg.seq <= link.received) return;
    link.received = msg.seq;
    if (msg.kind === "description" && body.description) {
      link.iceCount = 0;
      await describe(link, body.description);
    } else if (Array.isArray(body.candidates)) {
      for (const candidate of body.candidates) {
        if (++link.iceCount > 128) return;
        await link.pc.addIceCandidate(candidate).catch(() => {});
      }
    }
  }

  // ---- Peer connections: perfect negotiation ----

  function createLink(id, remoteSid = null) {
    const pc = new RTCPeerConnection({ iceServers });
    const link = {
      id, pc, sid: newSecret(), remoteSid, sent: 0, received: 0, waiting: [], iceCount: 0, polite: peerId < id,
      makingOffer: false, channel: null, open: false,
      queue: [], queued: 0, chunks: new Map(), deadTimer: 0, candidates: [], candidateTimer: 0,
    };
    links.set(id, link);
    room.peers.set(id, { open: false });
    pc.onnegotiationneeded = async () => {
      try {
        link.makingOffer = true;
        await pc.setLocalDescription();
        signal(link, { description: pc.localDescription });
      } catch { /* closed meanwhile */ } finally {
        link.makingOffer = false;
      }
    };
    pc.onicecandidate = ({ candidate }) => queueCandidate(link, candidate);
    pc.onconnectionstatechange = () => watch(link);
    pc.ondatachannel = ({ channel }) => { if (channel.label === "quanta" && !link.channel) attach(link, channel); else channel.close(); };
    if (!link.polite) attach(link, pc.createDataChannel("quanta", { ordered: true }));
    if (!link.polite) signal(link, { hello: true });
    armDeadTimer(link);
    return link;
  }

  async function describe(link, description) {
    const { pc } = link;
    const collision = description.type === "offer" && (link.makingOffer || pc.signalingState !== "stable");
    if (collision && !link.polite) return; // the impolite side keeps its own offer
    try {
      await pc.setRemoteDescription(description); // a polite side rolls its offer back implicitly
      if (description.type !== "offer") return;
      await pc.setLocalDescription();
      signal(link, { description: pc.localDescription });
    } catch { /* stale or closed: the dead timer starts over if it never connects */ }
  }

  function watch(link) {
    const state = link.pc.connectionState;
    if (state === "connected") {
      clearTimeout(link.deadTimer);
      link.deadTimer = 0;
    } else if (state === "disconnected") armDeadTimer(link);
    else if (state === "failed") {
      armDeadTimer(link);
      link.pc.restartIce();
    } else if (state === "closed") lost(link);
  }

  function armDeadTimer(link) {
    if (!link.deadTimer) link.deadTimer = setTimeout(() => lost(link), DEAD_AFTER);
  }

  /** A connection is gone: report it, and try again if the peer is still in the room. */
  function lost(link) {
    if (links.get(link.id) !== link) return;
    closeLink(link);
    if (!left && members.has(link.id) && room.status === "online") createLink(link.id);
  }

  function renew(id, remoteSid = null) {
    const old = links.get(id);
    if (old) closeLink(old);
    return createLink(id, remoteSid);
  }

  function closeLink(link) {
    if (links.get(link.id) === link) {
      links.delete(link.id);
      room.peers.delete(link.id);
    }
    clearTimeout(link.deadTimer);
    clearTimeout(link.candidateTimer);
    for (const entry of link.chunks.values()) clearTimeout(entry.timer);
    link.chunks.clear();
    link.queue = [];
    link.queued = 0;
    const { pc, channel } = link;
    pc.onnegotiationneeded = pc.onicecandidate = pc.onconnectionstatechange = pc.ondatachannel = null;
    if (channel) channel.onopen = channel.onclose = channel.onmessage = channel.onbufferedamountlow = null;
    try { channel?.close(); pc.close(); } catch { /* already closed */ }
    if (link.open) {
      link.open = false;
      emit("peer:close", link.id);
    }
  }

  // ---- Data channel ----

  function attach(link, channel) {
    link.channel = channel;
    channel.bufferedAmountLowThreshold = LOW_WATER;
    channel.onopen = () => opened(link);
    channel.onclose = () => lost(link);
    channel.onmessage = (event) => receive(link, event.data);
    channel.onbufferedamountlow = () => flush(link);
    if (channel.readyState === "open") opened(link);
  }

  function opened(link) {
    if (links.get(link.id) !== link || link.open) return;
    link.open = true;
    room.peers.set(link.id, { open: true });
    emit("peer:open", link.id);
  }

  function receive(link, data) {
    if (typeof data !== "string" || data.length > 32768) return;
    let value;
    try { value = JSON.parse(data); } catch { return; }
    if (value && typeof value === "object" && "$chunk" in value) {
      value = assemble(link, value);
      if (value === undefined) return;
    }
    emit("message", { from: link.id, message: value });
  }

  /** The whole message once its last part arrives; undefined until then. */
  function assemble(link, { $chunk: id, i, of, d }) {
    if (!Number.isInteger(of) || of < 1 || of > MAX_PARTS || !Number.isInteger(i) || i < 0 || i >= of || typeof d !== "string") return;
    let entry = link.chunks.get(id);
    if (!entry) {
      if (i !== 0 || link.chunks.size || [...links.values()].filter(item => item.chunks.size).length >= 2) return;
      entry = { parts: new Array(of), of, got: 0, size: 0, timer: setTimeout(() => link.chunks.delete(id), CHUNK_TTL) };
      link.chunks.set(id, entry);
    }
    if (entry.of !== of || i !== entry.got) return;
    entry.parts[i] = d;
    entry.got += 1;
    entry.size += utf8.encode(d).length;
    let total = 0;
    for (const item of links.values()) for (const transfer of item.chunks.values()) total += transfer.size;
    if (total > 48 * 1024 * 1024) entry.size = Infinity;
    if (entry.size > MAX_MESSAGE || entry.got === of) {
      clearTimeout(entry.timer);
      link.chunks.delete(id);
    }
    if (entry.size > MAX_MESSAGE || entry.got < of) return;
    try { return JSON.parse(entry.parts.join("")); } catch { return; }
  }

  function send(to, message) {
    let encoded;
    try { encoded = JSON.stringify(message); } catch { return false; }
    if (typeof encoded !== "string") return false;
    const targets = to == null ? [...links.values()].filter((link) => link.open) : [links.get(to)].filter((link) => link?.open);
    if (!targets.length) return false;
    const frames = framesFor(encoded, ++chunkSeq);
    if (!frames) return false;
    const queuedBytes = frames.reduce((sum, frame) => sum + utf8.encode(frame).length, 0);
    if (targets.some(link => link.queued + queuedBytes > 48 * 1024 * 1024)) return false;
    for (const link of targets) {
      link.queue.push(...frames);
      link.queued += queuedBytes;
      flush(link);
    }
    return true;
  }

  function flush(link) {
    const { channel } = link;
    while (link.queue.length && channel?.readyState === "open" && channel.bufferedAmount <= HIGH_WATER) {
      const frame = link.queue.shift();
      link.queued -= utf8.encode(frame).length;
      try { channel.send(frame); } catch { return lost(link); }
    }
  }

  function bufferedAmount(id) {
    const amount = (link) => (link?.channel?.bufferedAmount ?? 0) + (link?.queued ?? 0);
    if (id != null) return amount(links.get(id));
    let largest = 0;
    for (const link of links.values()) largest = Math.max(largest, amount(link));
    return largest;
  }

  function leave() {
    if (left) return;
    left = true;
    clearTimeout(retryTimer);
    clearTimeout(pumpTimer);
    // Close the socket first so the relay announces the leave before channels drop.
    if (ws) dropSocket(ws, 1000);
    for (const link of [...links.values()]) closeLink(link);
    members.clear();
    inboxes.clear();
    setStatus("offline");
  }

  return room;
}
