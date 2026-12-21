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
listTrash(), restoreBoard(id)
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
