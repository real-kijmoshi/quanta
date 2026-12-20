<div align="center">

<img src="docs/assets/banner.svg" alt="Quanta: handwriting, typeset maths, plots, and runnable code on one canvas" width="100%">

<br>

[![Release](https://img.shields.io/github/v/release/real-kijmoshi/quanta?style=flat-square&color=e4ed87&labelColor=252824)](https://github.com/real-kijmoshi/quanta/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-e4ed87?style=flat-square&labelColor=252824)](LICENSE)
[![Node.js 22+](https://img.shields.io/badge/node-%E2%89%A522-e4ed87?style=flat-square&labelColor=252824)](https://nodejs.org)
[![Self-hosted](https://img.shields.io/badge/self--hosted-yes-e4ed87?style=flat-square&labelColor=252824)](docs/SELF_HOSTING.md)
[![MCP](https://img.shields.io/badge/MCP-server-e4ed87?style=flat-square&labelColor=252824)](#mcp-and-webmcp)

**[Try it in your browser](https://real-kijmoshi.github.io/quanta/app/)** · **[Website](https://real-kijmoshi.github.io/quanta/)** · **[Download](https://github.com/real-kijmoshi/quanta/releases/latest)** · **[Self-hosting](docs/SELF_HOSTING.md)** · **[Changelog](CHANGELOG.md)** · **[Contributing](CONTRIBUTING.md)**

</div>

Quanta is a self-hosted whiteboard and notebook for maths, physics, and code. Write by hand, typeset equations, plot functions, run Python and JavaScript, and work live with other people, all on one infinite canvas. Boards are plain JSON files on your disk, and a single Node process owns the workspace. There is no cloud account to create and no lock-in.

## Highlights

- **Handwriting that feels right.** Pressure-aware pens, shape snapping, palm rejection, a highlighter, and a precise eraser.
- **A writing desk on every canvas.** Saved pens, ruled/grid guides, writing zoom, next-line return (Alt+Enter), optional ink-follow panning and stylus-only controls. Open **Write** on a board or notebook.
- **Maths and physics built in.** Cards evaluate and typeset each line, with units-friendly constants, vectors, integrals, derivatives, solvers, and live plots with sliders.
- **Runnable code.** JavaScript in a browser worker; Python on the host, or in each guest's browser via Pyodide (numpy, sympy, matplotlib).
- **Real-time collaboration.** Live cursors, ink as it's written, follow mode, comments, and offline edits that merge when you reconnect.
- **Folders with invitations.** Share a folder with a revocable link per person. Optional hosted mode adds accounts for an always-on team workspace.
- **AI that edits the board.** Ollama, Anthropic, OpenRouter, LM Studio, Claude Code, and Codex, plus an MCP server so any MCP client can read and edit boards.
- **Notebooks and PDFs.** Separate notebook files alongside boards in your folders, with page thumbnails, paper choices, PDF annotation, flashcards and audio notes. Create one with **+ New → Notebook**.

## Quick start

Requires [Node.js 22+](https://nodejs.org). The installers verify a SHA-256 checksum before installing.

```sh
# macOS / Linux
curl -fsSL https://github.com/real-kijmoshi/quanta/releases/latest/download/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://github.com/real-kijmoshi/quanta/releases/latest/download/install.ps1 | iex
```

```sh
quanta                  # starts in the background, opens http://localhost:4173
quanta --tunnel         # same, plus a public link (cloudflared is fetched if missing)
```

Update with `quanta update`; your boards are not touched. The terminal shows each stage and elapsed time, with detailed diagnostics if installation fails.

Remove the installed app with `quanta uninstall` (asks for confirmation). Boards, settings, backups and hosted Docker servers are kept. Use `quanta uninstall --dry-run` to preview, or `quanta uninstall --yes` in scripts. Reinstalling reconnects to your saved boards. Global npm installs are removed through npm; source checkouts are never deleted.

<details>
<summary>Other ways to install</summary>

- **npm:** `npm install -g <release>/quanta.tgz`
- **Docker:** `ghcr.io/real-kijmoshi/quanta` (runs in account mode; see the [self-hosting guide](docs/SELF_HOSTING.md))
- **From a clone:**

  ```sh
  npm ci --ignore-scripts
  npm start            # just you:             http://localhost:4173
  npm run share        # everyone on your LAN: prints http://<your-ip>:4173
  npm run tunnel       # over the internet:    prints an owner link and a public URL
  ```

</details>

### Share with friends over the internet

1. Run `quanta --tunnel`. It downloads Cloudflare's connector the first time, then opens Quanta in your browser.
2. Open a board and press **Share → Create invite link**.
3. Send that link. Your friend only needs a browser.

The address changes each time the tunnel restarts, so send a new invite link then. Quanta has to stay running while others are connected.

### Command line

| Command | Purpose |
|---|---|
| `quanta [--tunnel\|--share] [--port N] [--data DIR]` | Start in the background and open the terminal dashboard: live status and links, switch local/share/tunnel with ←→, copy the link, logs, settings and updates. Quitting leaves Quanta running |
| `quanta ui` | Open the dashboard without starting anything (`--no-ui` prints the links and exits instead) |
| `quanta stop` / `restart` / `status` / `logs [-f]` / `open` | Manage the background workspace from scripts |
| `quanta uninstall [--yes] [--dry-run]` | Remove the installed app and its launcher, preserving boards and settings |
| `quanta update [--check]` | Install the latest release; boards are kept and a running workspace restarts. Plain `quanta` also updates itself on start (`quanta config autoupdate off` to stop that) |
| `quanta config mode tunnel` | Make the tunnel (or `share`, `local`) the default for plain `quanta` |
| `quanta --foreground` | Run attached to the terminal; Ctrl+C stops it |
| `quanta setup` | Interactive Linux server setup with accounts and HTTPS |
| `quanta backup [dir]` / `backup --verify <dir>` | Verified backups |
| `quanta reset-password <email>` | Hosted mode account recovery |
| `quanta doctor` | Diagnose the install |

Run `quanta --help` for everything else. See [local release and recovery](docs/LOCAL_RELEASE.md) for backup, restore, and operating limits.

## Shortcuts

| Key | Tool | Key | Tool |
|---|---|---|---|
| `V` | Select | `F` | Math card |
| `P` | Pen | `Y` | Plot card |
| `M` | Marker | `C` | Code card |
| `E` | Eraser | `N` | Note |
| `L` | Lasso | `A` | Connector |
| `K` | Comment | `[` `]` | Tool size |
| `Shift+G` | Pages | `Shift+P` | Present frames |
| `Shift+A` | Assistant | `Ctrl+K` | Search & commands |
| `Ctrl+F` | Find on the board or in the notebook | `Shift+F` | Toggle focus mode |
| `Shift+1` | Fit board | `Shift+2` | Zoom to selected cards or ink |
| `1` | Reset zoom to 100% | `Ctrl+P` | Print / save as PDF |
| `Ctrl+C/X/V` | Copy, cut or paste a selection | `Ctrl+D` | Duplicate selection |

## Features

### Moving around a board

- **Find a card.** Press `Ctrl+F` outside a text editor. Search the board by card type, text, extracted PDF content, recognised handwriting or recording transcript. Press Enter to open the first result or use the arrow keys to choose one. Choose **Go back** in the notification to restore your previous position and zoom. In a notebook, `Ctrl+F` searches pages.
- **Find a drawing.** Open **Board overview** from the board menu. Clear the search field to see the map, then click or tap the part you want to centre. Drag across the map to pan without closing it. With the map focused, use the arrows to pan, `+` and `-` to zoom, or Enter to fit the board. The outline shows the current viewport.
- **Save your place.** In **Board overview → Saved views**, name a position and zoom level. Type its name in `Ctrl+K` to return. Saved views belong to this board in this browser. They aren’t shared with collaborators or included in JSON exports.
- **Make room.** Press `Shift+F` to hide the header and sidebar while keeping your tools. Use the exit button next to Undo or press `Shift+F` again.

### Organising cards

Right-click empty space to place a note, text, maths, code or a frame at that point. Right-click a card to see actions for it or its selection.

Drag a card near another card to line up their edges or centres. Hold Alt to bypass the guides or Shift to constrain movement to one axis. Turn off **Align cards** in **Settings → Canvas & tools** to move freely by default.

Select at least two unlocked cards and choose **Arrange** to align them or lay them out in a row, column or grid. Frames, connectors and locked cards stay out of the layout. Use `Ctrl+Z` to undo the whole arrangement.

### Handwriting

- **Pen** is a smooth, even line by default. Switch to **Fountain** (tapered, follows stylus pressure) or **Brush**. Mouse and touch jitter is filtered, and stylus pressure plus coalesced and predicted pointer events are used when available.
- **Draw a shape and hold still** to snap it to a clean line, arrow, circle, ellipse, triangle, rectangle, or polygon.
- **Marker** is a highlighter that multiplies under ink and text, like a real one.
- **Eraser** removes whole strokes or cuts them precisely. A stylus barrel button erases too.
- **Lasso** circles ink and cards. Drag inside to move them or drag a corner to scale them. Copy or cut the selection and paste it on another board in the same tab. Connectors between copied cards follow the copies.
- **On a phone**, drag the size slider above the tools. Tap the colour and settings button to choose a colour, pen style or drawing options.
- **Palm rejection:** with a stylus, fingers pan and two fingers pinch-zoom. Turn on "Finger draws" to draw with a finger.

### Try a ready-made activity

On an empty board, choose **New board from a template → Examples**. **Spanish at the café** creates six flashcards with a shortcut to start a quiz. **Team activity vote** creates six ideas and offers to open a workshop. Both examples open in a new board.

### Turn an outline into a mind map

Open **Mind map from outline** in the board menu or search for it with `Ctrl+K`. Paste up to 100 lines, using a tab or a consistent number of spaces for each level. For example,

```text
Field trip
  Before
    Pick a route
    Check the weather
  After
    Share notes
```

Check the branch preview, then press **Create mind map**. Quanta places the map beside your existing work. Move any sticky note to reroute its connectors. One undo removes the whole import.

### Run a workshop

Choose **Workshop timer & voting** from the board menu or search for it with `Ctrl+K`. Start a 1, 3, 5, 10 or 15 minute round. Participants can add sticky notes and text cards on the board, then click the timer to vote for up to three ideas. Click an idea again to withdraw a vote. The host can finish voting early and save the ranking as a text card. Anyone can copy the results.

Voting is informal and public. Each connected tab has three votes. Leaving during voting removes that tab’s votes, and the round disappears when the host leaves. Save results before closing the round. The browser-only demo runs locally.

### Study from a spreadsheet

1. Open `Ctrl+K` and choose **Paste flashcards from spreadsheet**.
2. Paste two columns, question first and answer second, or type one pair per line using `One :: Uno`. Leave out column headings. Check the preview and add up to 100 cards at once. Exact duplicates are skipped. One undo removes the batch.
3. Choose **Start quiz** or **Quiz from flashcards**. Use the number keys to answer, then retry missed questions. The quiz builds choices locally from other answers on the same board. It needs at least two distinct questions and answers.

**Download offline flashcards** creates a single HTML file with the board title, questions and answers. Open the file in a browser to reveal answers, move between cards and shuffle without a server or account. Anyone with the file can read all answers.

### Take notes offline

**Export notes as Markdown** groups text, maths and code under their frames in reading order. Images and freehand strokes are omitted. Use JSON for an editable board backup. To convert an existing Quanta JSON export without running the server, use `quanta markdown lesson.quanta.json > lesson.md`.

### Maths, physics, and code

- **Text and notes** understand Markdown (headings, lists, `- [ ]` checkboxes, `code`) and LaTeX: `$e^{i\pi}+1=0$`, `$$\int_0^1 x^2\,dx$$`.
- **Math cards** evaluate and typeset each line: variables, implicit multiplication (`2 pi r`), `f(x) = x^2` definitions, vectors (`[1,2,3]`, `cross`, `dot`, `norm`), `integrate(f, 0, 1)`, `deriv(f, 2)`, `solve(f, 1)`, and constants (`g`, `c`, `G`, `h`, `hbar`, `k_B`, `N_A`, `q_e`, `m_e`, …).
- **Plot cards** take `f(x) = sin(a x)`, `y = x^2`, parametric `(cos(t), sin(2t))`, points `(1, 2)`, and ranges `x: -5..5`. Number-only lines like `a = 2` get a slider.
- **Code cards** run JavaScript in a browser worker. Python runs on the host machine for the host, and in each guest's browser via Pyodide, with numpy, sympy, and matplotlib loaded on demand. The last expression's value is shown and matplotlib figures appear in the card.
- **Connectors** are drawn from one card to another and stay attached as cards move.

### Notebooks and PDFs

- **Pages** are A4 with blank, ruled, grid, dots, or graph paper. Add them from the Pages panel or the board menu.
- **Import PDF** by dropping one on the board. Each page becomes a locked page you can write on.
- **Print / save as PDF** prints every page (or every frame) one per sheet, ink included.
- **Notebook files** live alongside boards in your folders. Choose **+ New → Notebook** or create one inside a folder. Each opens its own pages, paper, bookmarks, PDF annotations, audio, and flashcards. **Write** opens saved pens, stabilization, guides, writing zoom, next-line navigation, ink following, and focus controls on any canvas. See [Notebooks and writing tools](docs/NOTES_BETA.md).

### Working together

- **Live sync** of every card, stroke, and comment, with collaborators' cursors, ink while they write, and selections shown in their colour. Click an avatar to **follow their view**.
- **Conflict handling:** undo only undoes *your* changes; concurrent edits merge per object (newest wins), deletes are kept as tombstones, and offline edits sync on reconnect.
- **Folders and subfolders** can be nested, and boards or folders dragged between them. Deleting a folder keeps its boards in the parent.
- **Related boards:** connect boards with Links and navigate between them. Connections are bidirectional and survive restarts.
- **Commands and search.** Press `Ctrl+K` to find actions, boards, saved views, pages, tools and text on the current board.
- **Templates:** Notebook, Math notebook, Physics problem, Coding session, Sprint planning, and Team retrospective.
- **Presentation mode** (`Shift+P`) turns frames into slides. Use the arrows, Home or End, or pick a slide from the list. Swipe horizontally on touchscreens. Press L or tap the laser button to point without leaving ink. Turn it off to resume swiping. Escape returns to the previous editing position and zoom.
- **Zoom controls.** Open the arrow next to the zoom percentage to fit the board or selection, manage saved views or choose a preset from 25% to 400%. Click the percentage to reset to 100%. After jumping to search results, pages, comment pins or saved views, use **Previous view** and **Next view** in this menu to retrace your steps. Switching boards clears the history.
- **Comments** (`K`) attach to the board.

#### Sharing

Open localhost on the host computer to manage your workspace. Share a folder from its actions menu, create a separate named invitation per person, copy the link, and revoke any invitation at any time. Access covers every board and subfolder, including future ones.

> [!NOTE]
> Invitation names are labels, not verified accounts: anyone holding a link can use it. The link is shown once, only invitation hashes are stored on disk, and accepted invitations use an HttpOnly cookie.

Guests can create, edit, and link boards inside their folder. Folder management, invitations, deletion, trash, host Python, AI, and MCP stay owner-only. Folder scope is enforced for board reads and writes, search, assets, and live events. Revoking an invitation disconnects active streams and rejects further requests, though copies already downloaded cannot be recalled.

`npm run share` binds to all network interfaces. `npm run tunnel` shares over HTTPS and prints two URLs:

- **Owner URL:** private. Open it once to keep owner access through the tunnel.
- **Public URL:** put this in the sharing dialog's server address for invitees.

> [!WARNING]
> Never share the Owner URL. Anyone who opens it becomes the workspace owner.

## AI and agents

Open the **Assistant panel** (`Shift+A`), choose a provider and model, and ask it to read, add, update, or delete cards. Every provider uses the same validated tools. Provider and model choices are remembered per browser, and Stop cancels the request (edits already made stay).

| Provider | Setup |
|---|---|
| **Ollama** | Start Ollama and pull a tool-capable model. Refresh discovers installed models. Runs on your machine. |
| **Claude Code / Codex** | Install the CLI and sign in first (`claude auth login` or `codex login`). Quanta runs it in a temporary directory with built-in tools and MCP servers disabled (Claude) or a read-only sandbox (Codex). The CLI returns structured board actions that Quanta validates and executes. |
| **Anthropic** | Set `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` and restart. Enter any tool-capable model ID; `QUANTA_MODEL` sets the default. |
| **OpenRouter** | Set `OPENROUTER_API_KEY` and restart. Refresh lists models with tool support, or type a model ID. |
| **Compatible API / LM Studio** | Start LM Studio's local server, or set `QUANTA_COMPATIBLE_URL` (and optionally `QUANTA_COMPATIBLE_KEY`) for another Chat Completions-compatible service. |

Credentials live in server environment variables and are never sent to the browser. Local model servers and terminal providers are available only from localhost on the host machine, and assistant providers are available to the workspace owner. CLI providers may still use the vendor's cloud for inference.

### MCP and WebMCP

- **MCP server** at `http://localhost:4173/mcp` (Streamable HTTP). List, read, create, and edit boards from any MCP client; changes appear live in open tabs.
- **WebMCP** registers 11 tools when the browser supports `document.modelContext` (with a legacy `navigator.modelContext` fallback): read, add, update, delete, and search cards; read the selection; run a specified code card; focus a card; fit the board; undo; and redo. Inputs are validated, outputs are JSON strings, and registration status shows in the Assistant panel. Browsers without support can use the HTTP MCP server. WebMCP is a board-control interface, not a web-search service.

## Always-on hosting

Run this on a Debian or Ubuntu VPS with your domain pointing at it:

```sh
curl -fsSL https://github.com/real-kijmoshi/quanta/releases/latest/download/setup-server.sh | bash
```

The wizard asks for your domain and owner email, installs Docker if needed, downloads the published images, and starts your workspace with automatic HTTPS. No checkout or Node.js installation needed. If Quanta is already installed, run `quanta setup` instead. Server administration may prompt for your system password.

Hosted mode adds personal accounts, persistent sessions, email-bound folder invitations, and membership across multiple folders. Invitations are copied and sent manually. The [self-hosting guide](docs/SELF_HOSTING.md) covers setup, updates, backups, and password recovery.

## Configuration

Set these as environment variables. Everything is optional for local use.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4173` | HTTP port |
| `HOST` | `127.0.0.1` (`0.0.0.0` with `npm run share`) | Bind address |
| `QUANTA_HOME` | `~/.quanta` | App home for config, run state, logs, backups, and `quanta setup` files |
| `QUANTA_DATA` | `./data` | Where boards and uploaded files are stored |
| `QUANTA_NO_UI` | unset | Set (anything but empty) to skip the interactive dashboard and print plain output |
| `QUANTA_ALLOWED_HOSTS` | unset | Additional trusted Host header names, comma-separated |
| `QUANTA_OWNER_TOKEN` | generated by `quanta --tunnel` | Secret in the private owner link; grants owner access through a tunnel. Keep it private |
| `QUANTA_REMOTE_RUN` | unset | Legacy runtime setting; folder guests always run Python in-browser |
| `QUANTA_RUN_TIMEOUT` | `20000` | Host code-run timeout in ms |
| `QUANTA_AI_PROVIDER` | first available | Preferred provider: `anthropic`, `ollama`, `claude-code`, `codex`, `openrouter`, `compatible` |
| `QUANTA_AI_TIMEOUT` | `180000` | Provider/terminal timeout in ms |
| `QUANTA_MODEL` | first discovered | Default Anthropic model (manual ID if catalog unavailable) |
| `QUANTA_OPENAI_MODEL` | first discovered | Default OpenAI model when no per-user model is configured |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` | unset | Anthropic credential, server only |
| `OPENAI_API_KEY` | unset | OpenAI credential, server only |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Ollama server URL, including protocol |
| `QUANTA_OLLAMA_MODEL` | first installed | Default Ollama model |
| `OPENROUTER_API_KEY` | unset | OpenRouter credential, server only |
| `QUANTA_OPENROUTER_MODEL` | `openrouter/auto` | Default OpenRouter model |
| `QUANTA_COMPATIBLE_URL` | `http://127.0.0.1:1234/v1` | Compatible API base URL |
| `QUANTA_COMPATIBLE_KEY` | unset | Optional compatible API credential |
| `QUANTA_COMPATIBLE_MODEL` | first discovered | Default compatible model |
| `QUANTA_CLAUDE_BIN` / `QUANTA_CODEX_BIN` | auto-detected from PATH | Absolute CLI executable or npm shim path |
| `QUANTA_CLAUDE_CODE_MODEL` / `QUANTA_CODEX_MODEL` | CLI default | Terminal model override |

## Development

```sh
npm ci --ignore-scripts
npm start
npm test
```

| Script | Checks |
|---|---|
| `npm test` | Syntax, rendering, storage, recovery, collaboration, folders, hosted mode, mocked AI providers and the CLI |
| `npm run test:browser` | Optional [Chromium checks](CONTRIBUTING.md#browser-checks) for desktop and touch interactions |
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

## FAQ

<details>
<summary><b>Do I need an account or an internet connection?</b></summary>

No. Local mode has no accounts and works offline. Only AI providers that call a cloud API, the Cloudflare tunnel, and on-demand Pyodide packages need a connection. Hosted mode adds accounts for team servers.
</details>

<details>
<summary><b>Where are my boards stored, and how do I back them up?</b></summary>

As plain JSON files in `~/.quanta/data` (or `./data` from a clone, or `QUANTA_DATA`). Run `quanta backup [dir]` for a verified copy and `quanta backup --verify <dir>` to check one. See [local release and recovery](docs/LOCAL_RELEASE.md).
</details>

<details>
<summary><b>Is it safe to run other people's code?</b></summary>

Guests run Python in their own browser via Pyodide, and JavaScript in a browser worker. Host Python, AI, and MCP are owner-only.
</details>

<details>
<summary><b>Can I use it on an iPad or with a stylus?</b></summary>

Yes. Pressure, coalesced and predicted pointer events, barrel-button erase, and palm rejection are supported where the browser exposes them. Notebook files and the writing desk support PC and iPad.
</details>

<details>
<summary><b>Can my own AI agent edit a board?</b></summary>

Yes. Point any MCP client at `http://localhost:4173/mcp`, or use the Assistant panel with a provider of your choice. Changes appear live in open tabs.
</details>

<details>
<summary><b>Something broke. Where do I start?</b></summary>

Run `quanta doctor`, then check [local release and recovery](docs/LOCAL_RELEASE.md). If it's still broken, [open an issue](https://github.com/real-kijmoshi/quanta/issues/new/choose).
</details>

## Contributing and security

Issues and pull requests are welcome; start with [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

[MIT](LICENSE)
