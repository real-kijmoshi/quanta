# Quanta P2P (1.0.0 beta): protocol contract

Quanta 1.0.0 beta adds a peer-to-peer edition. The app is a static site (GitHub Pages or any
static host). Boards live only on each device (IndexedDB, the existing serverless path in
`client/src/doc.js`). People work together live over WebRTC data channels. A tiny signaling
relay only introduces peers to each other. It never stores or reads board content.

This file is the contract between the parts. Change it only together with every part that uses it.

## 1. Room links

- An invite link carries a **secret** in the URL fragment, which is never sent to any server:
  `https://<site>/app/#p2p=<secret>&board=<boardId>`
- `secret`: 128 random bits, base64url without padding (22 characters).
- `roomId = base64url(SHA-256("quanta-room:" + secret))`, 43 characters. Only the roomId
  goes to the signaling relay.
- The signaling key is `HKDF-SHA-256(ikm = the UTF-8 bytes of the 22-character secret string (not its decoded 16 bytes), salt = "quanta-p2p",
  info = "signal")`, an AES-GCM 256-bit key. Every signaling `data` value is
  `base64url(iv(12 bytes) || ciphertext)` of the JSON SDP or ICE message. The relay sees only
  ciphertext, so it cannot read or alter the connection setup.

## 2. Signaling relay (WebSocket, `signal/server.mjs`)

Connect: `ws(s)://<host>/signal?room=<roomId>&peer=<peerId>`

- `roomId` matches `/^[A-Za-z0-9_-]{16,64}$/`; `peerId` matches `/^[A-Za-z0-9_-]{4,64}$/`.
  Anything else: HTTP 400 before the upgrade.
- `GET /health` returns `{"ok":true,"rooms":<n>,"peers":<n>}`.

Server to client (JSON text frames):

| message | when |
|---|---|
| `{"type":"welcome","peers":["<peerId>",...]}` | right after joining; lists the others already in the room |
| `{"type":"join","peer":"<peerId>"}` | someone joined |
| `{"type":"leave","peer":"<peerId>"}` | someone left |
| `{"type":"signal","from":"<peerId>","data":"<string>"}` | relayed from a peer |
| `{"type":"pong"}` | reply to ping |
| `{"type":"error","code":"<code>"}` | `room-full`, `too-large`, `rate-limited`, `bad-message`, `unknown-peer` |

Client to server:

| message | effect |
|---|---|
| `{"type":"signal","to":"<peerId>","data":"<string>"}` | relayed to that peer only, as `signal` with `from` |
| `{"type":"ping"}` | `pong` |

Limits and behaviour:

- At most 16 peers in a room: the 17th gets `error room-full`, then close code 4001.
- A frame larger than 64 KiB gets `error too-large`, then close code 1009.
- About 50 messages a second per connection (token bucket, burst 100). Over that: `error
  rate-limited`; persistent abuse closes with 4008.
- If a peerId joins a room it is already in, the old connection is closed (code 4000) and
  replaced; the others get no `leave` or `join` for the swap.
- The server pings every 30 seconds and drops connections that miss two pings.
- Empty rooms are deleted. Nothing is written to disk, and payloads are never logged.
- Configuration through environment variables: `PORT` (default 8787), `HOST` (default
  0.0.0.0), `SIGNAL_ORIGINS` (optional comma-separated Origin allowlist; empty allows any),
  `SIGNAL_MAX_ROOMS` (default 10000).
- Uses only Node 22 and the `ws` package, which is already a dependency.

## 3. Browser transport (`client/src/p2p.js`)

```js
export function newSecret(): string                       // 22-char base64url
export async function roomIdFor(secret): Promise<string>   // 43-char base64url
export function joinRoom({ signalUrl, secret, peerId, iceServers? }): Room

Room:
  room.id: string                          // roomId, available after `ready`
  room.ready: Promise<void>                // resolves once the key and roomId are derived
  room.self: string                        // own peerId
  room.status: "connecting" | "online" | "offline"   // signaling state
  room.peers: Map<peerId, { open: boolean }>
  room.send(to: peerId | null, message: object): boolean   // null = every open peer; JSON
  room.bufferedAmount(peerId?): number     // largest across peers when omitted
  room.on(event, handler): () => void      // returns an unsubscribe function
     "status"     (status)
     "peer:open"  (peerId)                 // data channel open and usable
     "peer:close" (peerId)
     "message"    ({ from, message })
     "error"      ({ code })               // e.g. "room-full" (added in implementation)
  room.leave(): void
```

Implementation rules added after the relay was built:

- `peerId` defaults to a fresh random 12-character base64url id on every `joinRoom`, so a reload
  never collides with its own stale connection.
- No automatic reconnect after close code 4000 (replaced) or 4001 (room full). Status becomes
  `offline`; 4001 also emits `error {code:"room-full"}`.
- After a signaling reconnect, connections are reconciled against `welcome`. Open data channels
  survive a relay outage. `peer:close` is only emitted for a peer that had `peer:open`.
- ICE candidates are batched (50 ms) and outgoing signals pass through a 40/s token bucket
  (burst 80); `rate-limited` pauses sending and is not fatal.
- Each encrypted signal carries `from`, `to`, `sid` and `rsid`, so the relay cannot redirect a
  signal and stale negotiations are ignored.

- Full mesh, one `RTCPeerConnection` per remote peer, using the "perfect negotiation" pattern.
  The peer whose peerId sorts lower is *polite*.
- One data channel labelled `quanta`, ordered and reliable, negotiated in-band and created
  by the impolite side.
- Messages are JSON. A message whose encoding exceeds 16 KiB is split into frames
  `{"$chunk":id,"i":n,"of":total,"d":"<part>"}` and put back together on receipt. Up to 32 MiB
  a message; incomplete chunks are dropped after 30 seconds.
- Default ICE servers: `stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302`.
  The app can pass TURN servers.
- Signaling reconnects with exponential backoff (0.5 seconds up to 15 seconds). A peer
  connection that goes `failed` gets an ICE restart; one still disconnected after 20 seconds
  is closed, then `peer:close`.

## 4. Board sync over the mesh (application messages)

Every message carries `type` and `boardId`. The merge rules are those already in `doc.js`:
each object and stroke has an `updatedAt`, the newest write per id wins, and tombstones live
in `deleted`.

| type | payload | when |
|---|---|---|
| `hello` | `{ name, color, board: <full doc>, version: 1 }` | to each peer on `peer:open` |
| `ops` | `{ ops: { objects, strokes, deleted, settings? } }` | broadcast after each local save tick |
| `presence` | the same fields `sendPresence` sends to the server today, plus `id` | throttled as today |
| `rename` | `{ name, at }` | a board was renamed; newest `at` wins |
| `bye` | `{}` | on leave or pagehide |

A guest who opens an invite for a board they do not have waits for the first `hello`. They
store that board locally, then open it. From then on, every peer keeps a full copy and can
continue when the others are gone.

## 5. Module contracts (wave 1 builds these; integration wires them into the app)

Wave 1 modules must not import `doc.js`, `ui.js`, `share.js` or `main.js`. Only integration
edits those files. Exception: 5.1 below.

### 5.1 `client/src/board-merge.js` (sync worker)

`applyChanges(doc, changes) -> { ids, ink }` and `normalize(doc)`, moved unchanged from
`doc.js`, which then imports them. That is the only edit to `doc.js` before integration.

### 5.2 `client/src/p2p-sync.js` (sync worker)

```js
createBoardSync({
  room,                        // a Room (section 3) or anything with the same shape
  boardId,
  me: () => ({ name, color }),
  getBoard: () => doc | null,  // the local copy; null while a guest waits for it
  applyRemote: (changes) => void,     // calls board-merge applyChanges and re-renders
  onBoard: (doc) => void,             // first full board for a guest who lacks it
  onPresence: (peerId, presence) => void,
  onPeerLeft: (peerId) => void,
  onRename: (name) => void,
  validate: (message) => message | null,   // 5.5; identity when omitted
}) -> {
  sendOps(ops), sendPresence(body), sendRename(name),
  peers(): Map<peerId, { name, color, ready: boolean }>,
  close(),
}
```

It implements section 4. It answers each `peer:open` with `hello`. It merges a `hello` board
into the local copy, so both sides converge. It ignores messages for another `boardId`.
When `room.bufferedAmount() > 1 MiB`, it combines queued ops per id (newest wins) until the
buffer drains. Replaying the same message twice changes nothing.

### 5.3 `client/src/local-library.js` (persistence worker)

```js
listBoards() -> [{ id, name, kind, updatedAt, bytes }]
loadBoard(id), saveBoard(doc), renameBoard(id, name)
deleteBoard(id)              // moves it to trash, kept 30 days
listTrash(), restoreBoard(id, key?)   // rows carry key and deletedAt; key picks one trashed copy
exportLibrary() -> Blob      // {"format":"quanta-library","version":1,"boards":[...]}
importLibrary(file) -> { added, updated, skipped }   // same id: newer updatedAt wins; the other goes to trash
requestPersistence() -> { persisted }
storageEstimate() -> { usage, quota }
```

It keeps the IndexedDB database `quanta-local`. It upgrades to version 2 with `boards`,
`trash` and `meta` stores. It must still read version 1 data, and the API of `local-cache.js`
(`readCachedBoard`, `cacheBoard`) must keep working.

### 5.4 `client/src/p2p-share.js` and `client/styles/p2p.css` (sharing UI worker)

```js
// controller is supplied by integration
controller = {
  status(): "off"|"connecting"|"online"|"offline",
  peers(): [{ id, name, color }],
  inviteLink(): Promise<string>,     // creates the room secret on first use
  resetLink(): Promise<string>,      // new secret: old links stop working for new joins
  start(), stop(),
  relayUrl(): string, setRelayUrl(url),
  on(event, fn) -> unsubscribe,      // "status", "peers"
}
openP2PShareDialog(controller)       // invite link, copy or share sheet, who is here, reset link, relay setting
createStatusPill(controller) -> HTMLElement   // for the top bar
showGuestWaiting({ boardName, onCancel }) -> { close() }   // a guest waits for the first hello
askGuestName({ suggested }) -> Promise<string|null>
```

It uses `core.js` (`el`, `copyText`, `toast`) and `dialog.js` (`createDialog`, `openModal`,
`closeModal`) only. Styles use the tokens in `client/styles/tokens.css`.

### 5.5 `client/src/p2p-validate.js` (security worker)

```js
validateMessage(message, { boardId }) -> message | null   // section 4 types only; ids, sizes, finite numbers
sanitizeBoard(doc) -> doc | null    // a board from a peer: allowed object types, safe URLs, count caps
LIMITS                              // the caps it applies
```

### 5.6 `client/src/p2p-config.js` (network worker)

```js
relayUrl({ location, document, stored }) -> string
  // order: ?signal= in the URL, then a saved setting, then <meta name="quanta-signal" content>,
  // then wss://<same host>/signal
iceServers({ location, document, stored }) -> RTCIceServer[]
  // order: ?ice= (base64url JSON), then the saved setting, then <meta name="quanta-ice" content=JSON>, then section 3 defaults
probeConnectivity(iceServers, { timeoutMs }) -> { kind: "host"|"srflx"|"relay"|"none" }
watchNetwork(onChange) -> unsubscribe   // online/offline, the page becoming visible again, network changes
```

## 6. Test hooks (integration implements them; the end-to-end suite uses them)

When the app URL has `p2ptest=1` in the query string, the app exposes `globalThis.__quantaP2P`:

```js
{
  status(), peers(), boardId(), roomId(),
  board(),                       // structuredClone of the open board
  addObject(input), updateObject(id, patch), removeObjects(ids),   // the doc.js functions
  addStroke(stroke),
  inviteLink(): Promise<string>,
  flush(): Promise<void>,        // the save and sync tick has been sent
}
```

The static build is `node scripts/build-site.mjs` into `dist/site`. The P2P app is `dist/site/app/`.

## 7. Hardening amendments (v2, binding; they override earlier sections where they differ)

Source: the independent review in `docs/reviews/hardening-review.md` (Codex) and its tests in
`tests/hardening/`. Each item names its owner.

### 7.1 Relay admission (owner: relay hardening; changes section 2)

- A peerId that is already connected in the room is **rejected before upgrade with HTTP 409**.
  The connection already there keeps its place, limiter and routing; nobody gets `join` or
  `leave`. (Section 2's replacement with close code 4000 is withdrawn.) Clients reconnect with
  a fresh random peerId.
- `maxConnections` (env `SIGNAL_MAX_CONNECTIONS`, default 256), counting sockets that are
  still closing: over the limit, HTTP 503. Per source address: at most 32 sockets, 5 upgrades a
  second (burst 20), and 2 new rooms a minute (burst 5): HTTP 429. `X-Forwarded-For` is
  trusted only from `SIGNAL_TRUSTED_PROXIES`.
- Byte buckets: 256 KiB/s per sender (burst 512 KiB) and 8 MiB/s per instance (burst 16 MiB).
  Queued output is capped at 32 MiB in total and 4 MiB per socket, counting the pending send.
  Ping, pong and repeated errors are rate limited. `/health` counters are kept incrementally.
- All settings are checked at startup as bounded integers. `SIGNAL_ORIGINS` entries must
  parse as `https://host[:port]` (or `http://localhost[:port]`). Credentials, paths, wildcards
  and the literal `null` are refused.

### 7.2 Signaling encryption v2 (owner: transport hardening; changes sections 1 and 3)

- The secret is 16 bytes from `crypto.getRandomValues`, encoded as canonical unpadded base64url.
  Parsing decodes and re-encodes it and rejects anything that does not round-trip. The roomId
  and HKDF input stay as in section 1: the UTF-8 bytes of the 22-character string.
- Each negotiation session starts by exchanging fresh random 128-bit challenges, one from each
  side, inside an envelope encrypted with the room key. Per direction:
  `key = HKDF(roomKey material, salt "quanta-p2p", info = JSON ["quanta-signal",2,roomId,sender,recipient,challengeA,challengeB])`
  with the challenges in a fixed order, sorted.
- The IV is 4 zero bytes followed by a 64-bit big-endian counter for each directional key. The
  counter is allocated before any await and never reused. Keys are re-established on
  reconnect or reload and rotate after 2^20 messages. The wire format is base64url(IV ||
  ciphertext || 16-byte tag). The additional authenticated data is the info array plus the
  sequence number and message kind.
- The receiver checks the tag before touching replay state or WebRTC. It processes messages in
  order and drops repeated or decreasing counters, retired sessions, the wrong direction, and
  the wrong room or peer. ICE candidates are bound to their SDP generation, with at most 128 per
  generation. An unauthenticated message never resets an established session. Pending
  handshakes are bounded and time out after 20 s.
- On HTTP 409 at connect, the client picks a new peerId and connects again.
- Client-side mesh limits: at most 15 remote peers, and a data channel other than `quanta` is
  refused. Reassembly: frames of at most 16 KiB encoded, at most 4,096 parts, contiguous
  indices from 0 and a constant `of`. One transfer in progress per peer, at most 2 and 48 MiB
  across the room, dropped on disconnect.

### 7.3 Validation is mandatory (owner: security; changes sections 4, 5.2 and 5.5)

- `createBoardSync` must be given a `validate`; it has no identity default. Every hello board,
  ops entry, imported library and restored P2P board passes through `sanitizeBoard` or the
  same field rules **before** it is merged, rendered or persisted. Results are fresh plain
  objects built with null prototypes. Only the sanitized value is ever used. The projected
  merged board is checked against the board budget before it is committed.
- `LIMITS` takes the values in the review's section 5 table: board, fields and assets, sync
  operations, presence and outbound backpressure. Timestamps are safe integers in
  milliseconds. A write, delete or rename more than 5 minutes in the future is rejected.
- Arrow, shape and peer colours must be six-digit hex. SVG is built with DOM methods, never by
  interpolating text.
- Images: only canonical base64 PNG, JPEG or WebP data URLs, at most 4 MiB and 8 megapixels.
  No SVG, http(s), blob or relative URLs from peers. Portals are not previewed for boards that
  came from peers.

### 7.4 Code cards in P2P mode (owner: security)

- In the beta, code cards on a shared or received board are **inert by default**: the source
  is shown, Run is disabled, and a "Run in sandbox" action becomes available only once the
  opaque-origin sandbox (an iframe with only `sandbox="allow-scripts"`, a deny-by-default CSP
  with `connect-src 'none'`, a disposable worker, a one-use MessageChannel, and a strict output
  schema) passes its browser tests. Each run needs an explicit local approval of the exact
  source snapshot, and the approval is cleared when the card changes. Python is disabled in P2P
  mode for the beta.

### 7.5 Sharing consent and local grants (owner: integration)

- A local grant `{ localId, wireBoardId, roomId }` in the library's `meta` store is recorded
  when the owner starts sharing or a guest explicitly joins. An invite for an unfamiliar room
  always gets a new `localId`, even when the `wireBoardId` matches a local board. A collision
  offers an explicit choice (open separately, or merge into the existing board) and never
  overwrites or sends an unrelated board.
- A guest without a grant and a validated snapshot sends `hello` with `board: null`. Sync
  callbacks are bound to a session generation and detached on switching board, resetting,
  stopping or leaving. Late messages are ignored.
- The `#p2p=` fragment is removed with `history.replaceState` before any other module runs.
  Grants and secrets are never replicated, exported or sent as presence.
- `?signal=` and `?ice=` from a link are used only after local approval. TURN credentials are
  never put in invite links.
- The section 6 hooks exist only in a test build (`QUANTA_P2P_TEST=1 node scripts/build-site.mjs`).
  The public build never contains them.

### 7.6 Clarifications (answers to the contract-test review)

- `hello` may carry `board: null` from a guest that is still waiting (sections 4, 5.2, 5.5).
- Presence: the caller (`doc.js` `sendPresence`) throttles it and supplies `name` and `color`
  through `me()`. p2p-sync takes the presence `id` from the channel, never from the message.
- Timestamps (5.1, 5.2): p2p-sync stamps each local write just after the newest version it
  has seen for that id. Equal `updatedAt` values go to the value whose JSON text sorts higher.
  `settings` carries its own `updatedAt` and wins as one value; unstamped settings on both
  sides merge key by key.
- 5.6 `stored`: the relay is a URL string; ICE servers are an `RTCIceServer[]` or its JSON
  string. Both come from prefs that the integration reads.

### 7.7 Durability (binding; source: docs/reviews/sync-review.md)

**Versions (owner: sync v2, in `client/src/board-clock.js` and `board-merge.js`).**
- Every object, stroke, tombstone, `settings` and the board name carries
  `updatedAt` (an integer of logical milliseconds) and `by` (the writer id: 12 base64url
  characters, created once per device and stored in the library's meta).
- Order is `(updatedAt, by)` compared lexicographically. This replaces comparing JSON text for
  ties. A value with no `by` sorts below any value that has one.
- `board-clock.js` exports:
  - `createClock({ writer, load, save })` returning `{ stamp(), observe(updatedAt), writer }`;
  - `stamp()` returns `max(Date.now(), last + 1)`; the clock is persisted per board, so a
    reload never goes backwards;
  - `observe()` raises `last` for every remote value seen, and ignores values more than 5
    minutes ahead (the validator rejects those anyway).
- **Stamping happens at mutation time, in doc.js**, never at send time. A retry resends the
  same value with the same version.
- An id is unique across objects and strokes. Reusing one across kinds is rejected on input.
  Legacy values with no time or a time of 0 get `updatedAt = 1` and `by = "legacy"` when
  loaded.
- The board name travels as `{ name, nameAt, nameBy }` in `hello` and `rename`, under the same
  ordering.

**Delivery (owner: sync v2, in `p2p-sync.js`).**
- Each sender numbers its `ops` messages per receiver with `seq`. A gap, a failed `send`, or a
  reassembly that expired makes the receiver send `{type:"resync"}`; the sender replies with a
  fresh `hello`.
- Before a peer is marked ready, the encoded `hello` is checked against the 32 MiB cap. A
  board that is too large fails with error code `too-large` for the UI. LIMITS caps a board at
  30 MiB.
- Incoming changes that delete more than 20 ids, or more than 25% of the live content, in one
  hello or ops message first trigger `onCheckpoint(reason, fromPeer)`. The integration saves a
  recovery copy and offers "Undo changes from <name>".

**Library (owner: persistence v2, in `local-library.js`).**
- `saveBoard(doc, { baseRev })`: each board record has an integer `rev`. The write
  transaction compares `rev` with `baseRev`. When they match, it stores the board with
  `rev + 1` and returns `{ rev }`. When they differ, it throws an Error with
  `code: "conflict"` and the stored `current` board, and the caller merges and retries. When
  `baseRev` is omitted, the write is refused with `conflict` if a newer `rev` exists.
- Journal: `appendJournal(boardId, changes) -> seq` writes promptly (local and received
  changes alike). `checkpoint(doc, { baseRev, throughSeq })` saves the board and drops the
  covered journal entries in one transaction. `loadBoard` replays any journal entries left
  over.
- Single writer: `acquireBoard(id) -> { lease, readOnly }` uses a Web Lock named
  `quanta-board:<id>`. A second tab gets `readOnly: true` and can call `lease.takeOver()`.
  A BroadcastChannel named `quanta-library` carries
  `{ type: "changed"|"imported"|"restored"|"deleted"|"takeover", id, rev }`.
- Import and restore bump `rev` and broadcast. Open copies with an older `rev` must reload or
  fork; they never autosave over the newer copy.
- `exportLibrary()` includes pending journal entries. Statuses `blocked`, `outdated` (the
  database is newer than this build) and `quota` are reported distinctly from "absent". A
  failed read never creates an empty board. Boards from version 1 that are not in the index go
  to a visible recovery group, not to the active list.

**Editor (owner: editor durability, in `doc.js`, after integration).**
- Each mutation stamps through the board clock, appends to the journal at once, and records
  the version it produced. Remote changes are journaled too. A checkpoint is taken at least
  every 2 s while edits continue, on switching board, and before export.
- Undo and redo apply an inverse only while the current version is still the one recorded.
  Otherwise they skip that id and say so.
- In P2P mode the server outbox is not used. Drawing order and hit testing sort by
  `(z, id)` so that every peer renders the same.
