# P2P integration regression baseline

Base commit `7d254b03310670cd2c0bfbe334089dfeb743411f` on 2026-12-21 UTC.
Node v22.24.0 and npm 10.9.9 on Linux. The checkout was clean when the run started.

`npm ci --ignore-scripts` exited 0 with 168 packages added and 169 audited.
npm reported 9 vulnerabilities (5 moderate, 3 high, 1 critical). No fixes were applied.

`timeout 15m npm test` exited 0. The table covers the complete npm test chain in execution order.
All 21 scripts passed on the first attempt. No failures triggered the three-run retry check.
A single successful run does not establish that the scripts are free from intermittent failures.

| Script | Result | Output evidence |
| --- | --- | --- |
| check | PASS | 113/113 files parsed cleanly |
| test:performance | PASS | 10,000-stroke append painted 1 stroke, 100 drag events coalesced to 1, 12,001 curve points reduced to 1,415 |
| test:selection | PASS | Mouse, pen and touch at three zoom levels |
| test:site | PASS | Website ink, selection, pointer ownership, cancellation, reduced motion and expiry |
| test:notes | PASS | Page operations, PDF search, recording, flashcards and notebook persistence |
| test:writing | PASS | Stabilization, pressure, navigation, zoom and notebook layout isolation |
| test:trailer | PASS | Ramp, live waves, recognition, Python and JS numeric output, scientific fallback and unlimited workspace |
| test:storage | PASS | Backup recovery, rollback, 30 concurrent edits and startup reconciliation |
| test:recovery | PASS | Offline rename, outbox, switching during save and undo/redo notifications |
| test:collaboration | PASS | Reconnect snapshots, stale sockets, heartbeat and backpressure |
| test:websocket | PASS | 10/10 scenarios through shutdown, restart and ghost-peer checks |
| test:folders | PASS | Nested folders, scoped invitations, revocation and restart persistence |
| test:sharing | PASS | LAN sharing, guest drawing, CSRF, tunnel lifecycle and shutdown |
| test:hosted | PASS | Authentication, session cookies, invitation isolation, logout and rate limits |
| test:connections | PASS | Provider keys, assistant runs, tokens and restart persistence |
| test:templates | PASS | Folder picker, pending, failure/retry, shortcuts and focus |
| test:shell | PASS | Dialog focus, theme, sharing, presence and missing boards |
| test:ai | PASS | Six provider loops, 11 WebMCP tools and MCP initialization |
| test:cli | PASS | CLI checks passed |
| test:startup | PASS | Startup checks passed |
| test:maintenance | PASS | Maintenance checks passed |

The trailer script reported that local NumPy was unavailable and passed its automatic browser fallback check.
The storage script reported recovering its temporary JSON fixture from backup.
The separate `test:demo` command and `tests/signal-test.mjs` are outside the base `npm test` chain.

## Supplemental relay check

`timeout 60s node tests/signal-test.mjs` exited 0 with 16 `ok` lines and
`Signal relay tests passed`. Node emitted its experimental MockTimers warning.

## Running the contract tests

Run `node tests/contract/run-all.mjs` from the checkout. The six programs also run individually
with Node. The runner gives each program 180 seconds plus a five-second process cleanup margin.
A missing client module yields SKIP with the path. API shape checks still run for present modules,
and a detected mismatch takes precedence over a partial skip. FAIL sets exit code 1.

To check a committed client without merging, set `QUANTA_CONTRACT_REF` to a commit or a
comma-separated list of commits. The first commit containing each client or shared file wins.
The relay always comes from the current checkout. The default uses the local working tree.
The browser uses loopback HTTP, an ephemeral relay and isolated Chromium contexts. No static
build, app test hook or public relay is required.

| Program | What it checks | Base | Client at d46ebe0 |
| --- | --- | --- | --- |
| api-shape | Section 3 and 5 named exports, parameter counts including defaults, Room and BoardSync methods, fresh peer IDs | SKIP | FAIL |
| relay-transport | Upgrade room hash, authenticated encrypted signals using the documented UTF-8 key input, ICE batches, open/close events, 16-peer mesh, signal budget, 4000/4001 and room-full error | SKIP | PASS |
| transport-sync | Two-way hello merge, 31 MiB board, real queue above 1 MiB, three edits coalesced, presence, rename ordering, stroke, tombstone, replay and bye | SKIP | PASS |
| validate-sync | Malformed ops, unsupported object, unknown type, invalid rename and wrong-board messages followed by a valid edit and reply | SKIP | SKIP |
| config-transport | Query, stored and meta values carried into the real WebSocket and RTC constructor, plus default values | SKIP | PASS |
| library-sync | Guest hello, local save, live edit, reload, database version, export and import in a clean browser context | SKIP | PASS |

`node tests/contract/run-all.mjs` exited 0 on the base. All seven client modules were missing.
`QUANTA_CONTRACT_REF=d46ebe017c5e93123cb21fe01269adb2ab186d2c node tests/contract/run-all.mjs`
exited 1. Its diagnostic was `local-library.restoreBoard: expected 1, got 2`.
That client lacked both `p2p-share.js` and `p2p-validate.js`. The latter prevented validate-sync
from running. The mesh checks the observed signal budget during a real join. It does not force
the sender to exhaust its 80-token burst. The 3.5-second observation after room-full covers
multiple initial retry intervals.

## Contract questions at d46ebe0

- **Sections 4, 5.2 and 5.5** require a full board in hello and allow a guest to have no board.
  Sync sends a null board first and sends another hello when it has a copy. Define whether
  validation accepts the first greeting and when the guest counts as ready.
- **Sections 4 and 5.2** place throttling on presence without identifying the caller that owns
  it. Sync forwards the body and adds the peer ID. The integration caller needs to supply
  identity fields, throttle updates and preserve unsent ink points.
- **Sections 5.1 and 5.2** describe an unchanged merge and newest writes. The implementation
  adds a JSON tie-breaker, stamps settings and advances local timestamps past previously
  observed versions. Define the tie rule and distinguish a fresh local edit from replay.
  The backpressure test uses increasing timestamps and replays older data on the wire.
- **Section 5.3** specifies `restoreBoard(id)`. At line 397 the library declares
  `restoreBoard(id, key)`. Omitting the key selects the newest trash entry. This is compatible
  with one-argument calls but fails the requested exact declaration check.
- **Section 5.6** leaves the type of `stored` open. The config tests pass an individual
  WebSocket URL string to relayUrl and an RTCIceServer array to iceServers. The implementation
  also accepts the array serialized as JSON. The default secure relay and public STUN
  addresses are asserted as values only. Live connections use loopback settings.
