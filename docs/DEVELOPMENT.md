# Developing Quanta

[Overview](../README.md) · [Contributing](../CONTRIBUTING.md)

## Development

```sh
npm ci --ignore-scripts
npm start
npm test
```

| Script | Checks |
|---|---|
| `npm test` | Syntax, rendering, storage, recovery, collaboration, folders, hosted mode, mocked AI providers and the CLI |
| `npm run test:browser` | Optional [Chromium checks](../CONTRIBUTING.md#browser-checks) for desktop and touch interactions |
| `npm run check` | Syntax-checks every source file |
| `npm run test:performance` | Retained ink, pan cache invalidation, pointer coalescing, connector updates, low-zoom pen rendering |
| `npm run test:collaboration` | Distinct tab identities, ordered and bounded presence on slow connections, live ink retry, board-switch isolation, WebSocket backpressure |
| `npm run test:websocket` | Real WebSocket upgrades, bidirectional presence/ink, persisted edits, reconnects, reverse proxy, access revocation, malformed/oversized frames, and graceful shutdown |
| `npm run test:ai` | Mock provider tool loops, CLI subprocesses, cancellation, access controls, model discovery, WebMCP validation, with no paid inference or changes to your boards |

Live board updates, cursors and in-progress ink use one WebSocket connection at `/api/events` (`ws://` locally, `wss://` over HTTPS). Board writes keep the validated HTTP API and are acknowledged after persistence. Clients reconnect with capped backoff, reload a snapshot after every handshake, and retain offline edits in their outbox. Heartbeats detect dead connections; slow viewers disconnect once queued output exceeds 1 MiB.

Reverse proxies must forward WebSocket upgrades to `/api/events`. Caddy and Cloudflare Tunnel handle them automatically. For nginx, use HTTP/1.1 with `Upgrade` and `Connection` forwarding and a `proxy_read_timeout` longer than the 25-second heartbeat (for example, 75 seconds). Restart the server and reload existing browser tabs after upgrading; older SSE clients are not compatible with the new live endpoint.

### Profiling in the browser

Open `http://127.0.0.1:4173/diagnostics/canvas-profile.html` and click **Run profile**, keeping the tab in the foreground until it finishes. It uses an in-memory 2,000-stroke board, so saved boards are untouched, and reports pan frame intervals, CPU submission times, and stroke submissions. **Run live ink at 5% zoom** exercises the real live preview with coalesced samples and reports raster surface size, cleared area, idle frame intervals, and input-to-next-frame intervals.

Frame intervals depend on browser scheduling and other activity, and CPU timings exclude deferred GPU rasterization. Runs flagged with scheduling interruptions are unsuitable for latency comparisons.

## How it works

```mermaid
flowchart LR
    subgraph Browser["Browser (you and your guests)"]
        UI["Canvas, cards, ink"]
        PY["Pyodide / JS workers"]
        WM["WebMCP tools"]
    end
    subgraph Host["One Node process"]
        API["HTTP + WebSocket live sync"]
        ST[("Boards as JSON in data/")]
        AI["AI providers"]
        MCP["MCP server /mcp"]
    end
    UI <--> API
    API <--> ST
    AI --> API
    MCP --> API
    WM --> UI
    Agents["Any MCP client"] --> MCP
    AI --> Models["Ollama, Anthropic, OpenRouter, LM Studio, Claude Code, Codex"]
```

The server stores each board as a plain JSON file and streams changes to open tabs. Browsers do the rendering, maths, and guest code execution, so the host stays light. The AI assistant and MCP clients go through the same validated board tools, so an agent can never do more than a person at the canvas.
