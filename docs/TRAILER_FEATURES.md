# Trailer feature checks

Source reviewed: `quanta-ad.mp4`, 32 seconds, dated 21 October 2026.
The opening three-board paywall belongs to the comparison sequence, not Quanta.
The scene headings and transition animations are video captions rather than app controls.

The browser checks use `npm test` (including `npm run test:trailer`). The server,
CLI, storage, and provider checks use `cargo test --all-targets`. Some tests skip
work when an optional tool is not installed; those tests do not require it.

| Trailer scene | Working app behavior | Verification |
| --- | --- | --- |
| 7–11 s: sketch by hand; pause to straighten | Pressure ink, a ramp triangle, rotated rectangular block, force arrows and math labels. Hold for 500 ms to straighten a stroke. | `npm run test:trailer` checks the geometry and hold timer at multiple zooms; `npm run test:performance` checks input and painting. |
| 11–15 s: maths that solves itself | `θ = 30°`, `m = 2`, `F = m g sin(θ)`, `a = F / m` evaluate and typeset. The results are 9.80665 and 4.903325 (9.807 and 4.903 rounded as in the video). Unmarked trig arguments remain radians. | `npm run test:trailer` runs the exact calculation and degree conversions. |
| 15–19 s: drag a slider | `y = A sin(k x)` with `A = 1.2` and `k = 2` gives two sliders. Changing `k` to 3.2 or 1.3 redraws the curve. | `npm run test:trailer` verifies both parameters and distinct SVG curves. |
| 19–23 s: Python and JavaScript | Code cards run real code, preserve its output, and plot finite numeric vectors as a small inline graph. NumPy output from the trailer produces `[0, 0.61, 2.45, 5.52, 9.81]`. Explicit matplotlib figures take precedence over the preview. | `npm run test:trailer` runs the JS worker, checks charts and invalid data, and exercises the browser fallback path. `src/exec.rs` tests local Node and Python execution when those runtimes are installed. |
| 23–26 s: study live with friends | Live named cursors, in-progress ink, committed ink, comment pins, on-board reply previews and threaded replies. | `npm run test:collaboration` checks client sync, reconnect and presence code; `tests/websocket-test.mjs` and `tests/folders-test.mjs` check live sockets and scoped access against a running server; comment threads are exercised in export and demo checks. The browser scripts under `tests/browser/` are manual checks. |
| 26–28 s: no board limits | No artificial three-board quota. | Board creation is exercised through the API in `tests/http_api.rs` and `tests/core_store.rs`; the store has no board quota. |
| 26–28 s: open source, MIT | The project retains its MIT license. | `LICENSE`. |
| 26–28 s: self-hosted in one command | The single `quanta` executable starts the local server and workspace. Installation is documented in the README. | `tests/cli_cli.rs` (run with `cargo test --all-targets`) checks real CLI startup, status, configuration and shutdown. |
| 26–28 s: plain JSON files | Documents and their object, ink, comment and output data persist in JSON under the data directory. | `tests/core_store.rs` checks writes, recovery and restart reconciliation; `tests/core_connections.rs` checks backups; `tests/http_server.rs` checks data directory errors. |
| 26–28 s: AI + MCP edits the board | Assistant provider tool loops and MCP tools read and edit actual board objects. | `tests/ai_providers.rs`, `tests/ai_tools.rs`, `tests/ai_cli.rs` and `tests/mcp_protocol.rs` check provider request loops with mock servers, CLI isolation, tool validation, MCP initialization and tool calls. Live external AI use still requires the chosen provider to be available and configured. |
| 26–28 s: offline edits merge on reconnect | Per-board cached edits and outboxes survive disconnection and merge with online changes. | `npm run test:recovery` checks the outbox and local cache; `npm run test:collaboration` checks reconnect sync; Rust server tests in `tests/http_live.rs` and `tests/core_store.rs` check live merge and restart persistence. |

## Copy the trailer examples

Math card:

```text
θ = 30°
m = 2
F = m g sin(θ)
a = F / m
```

Plot card:

```text
y = A sin(k x)
A = 1.2
k = 2
```

Python card:

```python
import numpy as np
t = np.linspace(0, 2, 5)
x = 0.5 * 4.903 * t**2
x.round(2)
```

Python uses the local interpreter when available. If a supported scientific
package is missing locally, Quanta uses Pyodide instead. The first browser run
loads Python and the imported packages automatically and needs network access;
later runs reuse the worker. There is no pip step in the board workflow.

Numeric previews are bounded to 256 samples and do not change the returned
text or the original values. Non-numeric, nested, or non-finite results stay as
text. Explicit figures render normally instead of adding a duplicate preview.
