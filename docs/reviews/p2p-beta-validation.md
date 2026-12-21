# P2P beta verification

This branch is for testing the browser edition. It does not configure or deploy
a public relay. Use Node 22 and run `npm run p2p` to try the local build.

## Checks

- `npm test` covers the existing app and self-hosted server.
- `npm run test:p2p` builds the static site, exercises the public UI in two
  browser contexts, tests randomized convergence, and runs the module contracts.
- `node tests/p2p/e2e-test.mjs` uses isolated Chromium profiles and a real relay.
  It builds a test edition with editor hooks. Run `npm run build:site` afterwards
  to regenerate the public files before serving them.
- `node --test tests/hardening/*.mjs` checks the relay and peer data rules.
- `node tests/pwa-test.mjs` covers installation, offline reload and updates.
- `node tests/adversarial/sync-contract-test.mjs --browser` runs the exploratory
  cases from the original sync review. Set `PLAYWRIGHT_MODULE` to the installed
  Playwright module if needed.

## Sync review follow-up

The exploratory runner reported 54 passing and 16 failing assertions. It
includes hypothetical policies, invalid inputs and simulations of browser data
loss. The failed assertions remain available to reproduce. They are grouped
below so a green browser run is not mistaken for a guarantee against data loss.

| Cases | What happens in the beta |
| --- | --- |
| skew-edit, skew-delete, skew-before-tick | The fixtures write directly into the document with a lower time. The editor stamps mutations using the observed board clock. The two-browser smoke test edits a card after a one-minute clock difference. Peer timestamps over five minutes ahead are outside the accepted range. |
| cross-kind, cross-kind-order | The raw merge assumes unique IDs. The validator rejects reuse across objects and strokes in one message, and the session checks against the open document. |
| future-wipe | The fixture bypasses validation. The corresponding validated case passes. The live session supplies the validator. |
| oversize | The fixture expects a transfer above the transport cap. The app declines to start sharing oversized boards and reports failed snapshot sends. Split or export the board. |
| growth, pruned-hello | Delete records are retained for offline devices. The simulated removal of a record can resurrect an old item. There is no automatic garbage collection of these records. |
| field-loss, settings-fields, settings-split | Concurrent changes to the same card or settings use a whole-value winner. The legacy unstamped settings merge is order-dependent. Live P2P settings carry a timestamp. |
| render-order | The probe enumerates unsorted map values. The editor sorts cards and strokes by layer and ID. |
| eviction | Clearing all origin storage removes every local copy, including trash. Keep a file backup or another device's copy. |
| v1-reappear, rollback | A version 1 snapshot missing from the old index can appear again in the upgraded library. Version 1 cannot open a version 2 database. Export before migration and avoid running older builds against the upgraded origin. |

## Remaining limits

Use one tab per board. A stale snapshot can be refused, and the editor does not
automatically combine diverging tabs. Export the in-memory board before
reloading after a failed save. Large shared deletions trigger a best-effort
recovery copy in the board list. A storage failure can prevent that copy.
The browser coverage here is Chromium on one host. Cross-network TURN,
Firefox and Safari still need testing.
