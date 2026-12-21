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
- The signaling key is `HKDF-SHA-256(ikm = secret bytes (UTF-8), salt = "quanta-p2p",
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
  room.leave(): void
```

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
