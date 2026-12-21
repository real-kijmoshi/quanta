<div align="center">

<img src="docs/assets/banner.svg" alt="Quanta: handwriting, typeset maths, plots, and runnable code on one canvas" width="100%">

<br>

[![Release](https://img.shields.io/github/v/release/real-kijmoshi/quanta?style=flat-square&color=e4ed87&labelColor=252824)](https://github.com/real-kijmoshi/quanta/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-e4ed87?style=flat-square&labelColor=252824)](LICENSE)
[![Self-hosted](https://img.shields.io/badge/self--hosted-yes-e4ed87?style=flat-square&labelColor=252824)](docs/SELF_HOSTING.md)
[![MCP](https://img.shields.io/badge/MCP-server-e4ed87?style=flat-square&labelColor=252824)](#ai-and-agents)

**[Try it in your browser](https://quanta.kijmoshi.xyz/app/)** · **[Website](https://quanta.kijmoshi.xyz/)** · **[Download](https://github.com/real-kijmoshi/quanta/releases/latest)** · **[Self-hosting](docs/SELF_HOSTING.md)** · **[Changelog](CHANGELOG.md)** · **[Contributing](CONTRIBUTING.md)**

</div>

Quanta is a whiteboard for maths, physics, and code that you run yourself. Write by hand, typeset equations, plot functions, run code, and work together on an infinite canvas, with boards saved as plain JSON files on your disk.

## 1.0.0-beta.4

**[Download beta 4](https://github.com/real-kijmoshi/quanta/releases/tag/1.0.0-beta.4)**

| Edition | Storage | Start here |
| --- | --- | --- |
| Static P2P | Local to each browser | [Host the site and configure sharing](apps/web/README.md) |
| Self-hosted | JSON files on your server | [Run the Rust binary](docs/SELF_HOSTING.md) |

Install the beta on macOS or Linux x64

```sh
curl -fsSL https://quanta.kijmoshi.xyz/install.sh | sh
```

On Windows x64, run this in PowerShell

```powershell
irm https://quanta.kijmoshi.xyz/install.ps1 | iex
```

Run `quanta` to open a local workspace.

Build the self-hosted beta from the checkout with a current Rust toolchain. The download links below follow the stable channel. Back up your boards before trying the beta.

```sh
cargo build --locked --release
./target/release/quanta
```

On Windows, run `target\release\quanta.exe`. The browser opens on the local board. Node.js is only needed for development checks and site builds.

- **Draw** with a pen or highlighter. Reuse the last three settings from the drawing bar. Hold Shift when starting a stroke for a straight line.
- **Study** from the board menu. Paste one question and answer per line separated by a tab or `::`. Take a quiz, download an offline deck, or turn an indented outline into a mind map.
- **Teach me** keeps the assistant’s hints in chat. Choose **Edit board** to allow changes.
- **People** lets you jump to a peer once with **Join** or stay with their view using **Follow**.

## Install the stable version

Quanta is one executable with the web app inside it. The installer checks the SHA-256 checksum, installs the program, adds `quanta` to your PATH, and starts it.

macOS and Linux:

```sh
curl -fsSL https://github.com/real-kijmoshi/quanta/releases/latest/download/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://github.com/real-kijmoshi/quanta/releases/latest/download/install.ps1 | iex
```

Open `http://localhost:4173`. Start it again with `quanta`, update with `quanta update`, and remove the app with `quanta uninstall`. Your boards, settings, and backups are kept.

<details>
<summary>Other ways to install</summary>

- **Docker:** `ghcr.io/real-kijmoshi/quanta` runs in hosted accounts mode. See the [self-hosting guide](docs/SELF_HOSTING.md).
- **From source:** `cargo build --release` builds `target/release/quanta`. See [Development](#development).

</details>

## Share a board with someone far away

1. Start Quanta and open the board. Click **Share**.
2. Leave **Can edit** selected, or choose **Can view** for a read-only link. Optionally name the link and click **Copy link**.
3. Send the link. Your friend only needs a browser.

If only your computer can reach Quanta, **Copy link** opens an internet link first. It uses a free Cloudflare quick tunnel and downloads `cloudflared` if it is missing. When Cloudflare has no working link within a few seconds, Quanta also tries [srv.us](https://docs.srv.us/), a free service reached with the SSH program your system already has, and uses whichever works first. Neither needs an account. Choose **Only on my network** to share on your local network instead. **Stop sharing** disconnects everyone else. Links in the dialog can be revoked at any time.

A link works while your computer is on and Quanta is running. The internet address can change after a restart, so send a new link then. Starting Quanta with `quanta --tunnel` turns on an internet link at startup.

In hosted mode, invite people by email to a folder and choose whether they can edit or view. Those links work once, for their email address, for seven days. A link to a single board is available in local mode; hosted mode shares folders.

## What it does

- **Handwriting and shapes.** Pressure-aware pen with Fountain and Brush styles, marker, eraser, lasso, and palm rejection. Draw and hold to snap a line, arrow, circle, ellipse, rectangle, triangle, or polygon. Shape cards include rectangles, ellipses, diamonds, clouds, stars, and speech bubbles. Straight, curved, and elbow connectors stay attached to cards.
- **Maths, plots, and code.** Notes and text support Markdown and LaTeX. Math cards evaluate and typeset each line. Plot cards draw functions, parametric curves, points, and sliders. Code cards run JavaScript in a browser worker and Python on the host or in each guest's browser with Pyodide.
- **Frames, PDFs, and print.** Paper frames come in Blank, Ruled, Grid, Dots, Graph, Cornell, and Music. Import a PDF of up to 200 pages to get one locked page frame per page, annotate over it, and search its extracted text. Print or save the board as a PDF with `Ctrl+P`; paper frames print first, one per A4 sheet.
- **Cards.** Besides notes, shapes and drawing, cards include mind maps (`Tab` for a child, `Enter` for a sibling, `Shift+Enter` to collapse), kanban boards, tables that accept spreadsheet paste, and link cards. Link cards read only the address and fetch nothing.
- **Arranging.** Smart guides, snapping, align, distribute, tidy, match size, group and ungroup, right-click actions, lock in place, layer order, zoom to selection, and the minimap. Hold `Ctrl` while dragging to turn snapping off.
- **Sessions and presenting.** A shared timer, voting, floating reactions, a laser pointer (`Z`), and spotlight that moves everyone to your view. Presentation mode steps through frames with `Shift+P`.
- **Working together.** Live cursors, ink as it is written, comments, and offline edits that merge when you reconnect. Share a single board or a whole folder, with edit or view access. Folders can be nested, and deleted boards can be restored from the trash.
- **A tutor that sees your board.** The assistant reads your cards, formulas, and handwriting, and gives a hint instead of the answer. Or let it do the work: every answer can be undone in one click. Works with Anthropic, OpenAI, OpenRouter, Ollama, Claude Code, Codex, or a compatible API.
- **Your own AI program on your boards.** Claude Desktop, Claude Code, Cursor, and other MCP clients can read, build, tidy, and undo on the same boards while you watch.

## Docs

- [Self-hosting guide](docs/SELF_HOSTING.md) for a team server with HTTPS, backups, and password recovery.
- [Local release and recovery](docs/LOCAL_RELEASE.md) for saving, backups, restoring, and access limits.
- [Trailer feature checks](docs/TRAILER_FEATURES.md) for how the features shown in the trailer are verified.
- [Changelog](CHANGELOG.md), [Contributing](CONTRIBUTING.md), and [Security policy](SECURITY.md).

## Command line

| Command | Purpose |
|---|---|
| `quanta` | Start in the background and open Quanta. Add `--share` for your local network or `--tunnel` for the internet. |
| `quanta -p N -d DIR --foreground --no-open` | Choose a port or data folder, run in this terminal, or skip opening a browser. |
| `quanta stop` / `restart` / `status` / `open` / `logs [-f]` | Manage the background workspace. |
| `quanta config [mode\|open\|port\|autoupdate]` | Show or change saved defaults. |
| `quanta update [--check] [--force]` | Install the latest release and keep your boards. Plain `quanta` also checks on start unless autoupdate is off. |
| `quanta backup [dir]` / `backup --verify <dir>` | Save a verified copy of your boards, or check one. |
| `quanta doctor` | Check the install, data folder, cloudflared, and optional tools: Node.js, Python, Claude CLI, Codex CLI, and Ollama. |
| `quanta setup [--directory PATH] [--domain DOMAIN --email EMAIL --yes]` | Set up a Linux server with accounts and HTTPS. |
| `quanta reset-password <email>` | Set a new password for a hosted account. Stop the server first and set `QUANTA_AUTH=1`, `QUANTA_PUBLIC_URL`, and `QUANTA_RESET_PASSWORD`. |
| `quanta uninstall [--yes] [--dry-run]` | Remove the app and launcher. Boards and settings stay. |

Run `quanta --help` or `quanta help <command>` for the full list and exit codes.

## Shortcuts

| Key | Action | Key | Action |
|---|---|---|---|
| `V` / `H` / `Space` | Select / pan | `F` / `Y` / `C` / `K` | Math / plot / code / comment |
| `P` / `M` / `E` / `L` | Pen / marker / eraser / lasso | `N` / `T` / `R` / `A` / `G` | Note / text / shape / arrow / frame |
| `I` | Insert cards | `Z` | Laser pointer |
| `Ctrl+K` | Command palette | `Ctrl+B` | Board switcher |
| `Shift+G` / `Shift+P` / `Shift+C` / `Shift+A` | Frames / present / comments / assistant | `Ctrl+P` | Print or save as PDF |
| `Ctrl+Shift+N` | New board | `?` | Shortcuts |

`Shift+1` fits the board, `Shift+2` zooms to the selection, and `Shift+0` returns to 100%.

## AI and agents

Open the **Assistant** panel (`Shift+A`) and ask. **Teach me** gives hints and questions and checks your work; **Just do it** does the task. The assistant knows which cards are selected, sees a picture of the handwriting around them when the model can look at pictures, and puts new cards in free space beside your work. Under each answer you can undo everything it changed, show it on the board, or add the text as a note. If somebody changes a card while the assistant is working on it, their words stay.

To set it up, paste an API key in the panel or under **Settings → Assistant**. Keys are checked with the provider and stored encrypted in your data folder. Anything the assistant reads, including the picture, goes to the provider you chose; with Ollama it stays on your computer.

| Provider | Setup |
|---|---|
| **Ollama** | Start Ollama and pull a tool-capable model. Refresh finds installed models. Runs on your machine. |
| **Claude Code / Codex** | Install the CLI and sign in first (`claude auth login` or `codex login`). Quanta runs it in a temporary folder with built-in tools disabled (Claude) or a read-only sandbox (Codex). The CLI returns board actions that Quanta validates and runs. |
| **Anthropic** | Paste a key in the panel, or set `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` and restart. `QUANTA_MODEL` sets the default model ID. |
| **OpenAI** | Paste a key in the panel, or set `OPENAI_API_KEY` and restart. `QUANTA_OPENAI_MODEL` sets the default model ID. |
| **OpenRouter** | Paste a key in the panel, or set `OPENROUTER_API_KEY` and restart. Refresh lists models with tool support, or type a model ID. |
| **Compatible API / LM Studio** | Start LM Studio's local server, or set `QUANTA_COMPATIBLE_URL` and optionally `QUANTA_COMPATIBLE_KEY`. |

Keys are never sent back to the browser. Local model servers and terminal providers are available only from localhost on the host machine. In local mode the assistant is for the person at the computer running Quanta; hosted members connect their own keys in settings.

### Use Claude Desktop, Claude Code, Cursor, or another MCP client

**Settings → Assistant** shows the exact text to copy for each program. In short:

- **Claude Desktop** starts `quanta mcp`, which passes messages to your workspace and starts Quanta when it is not running.
- **Claude Code**: `claude mcp add --transport http quanta http://localhost:4173/mcp`
- **Cursor and others**: the address `http://localhost:4173/mcp` (Streamable HTTP, plain JSON answers).

They can list, search, read, and create boards; add, change, move, connect, and arrange cards, including kanban boards and tables; and take back their own last changes. Changes appear live in open tabs. When there are several boards, a program must say which one it wants to change. Both current protocol generations work (2026-07-28, and `initialize` with 2025-11-25 or earlier). Hosted members create a personal token and use `/mcp/<token>` or an `Authorization: Bearer` header; it opens only their own folders.

## Always-on hosting

Run this on a Debian or Ubuntu VPS with your domain pointing at it:

```sh
curl -fsSL https://github.com/real-kijmoshi/quanta/releases/latest/download/setup-server.sh | bash
```

The wizard asks for your domain and owner email, installs Docker if needed, pulls the published image, and starts your workspace with automatic HTTPS. No source checkout is needed. If Quanta is already installed, run `quanta setup` instead. Server administration may ask for your system password.

Hosted mode adds personal accounts, persistent sessions, email-bound folder invitations with edit or view roles, and membership across folders. Invitations are copied and sent manually; the app does not send email. The [self-hosting guide](docs/SELF_HOSTING.md) covers setup, updates, backups, and password recovery.

## Configuration

Set these as environment variables. Everything is optional for local use.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4173` | HTTP port |
| `HOST` | `127.0.0.1` (`0.0.0.0` with `--share`) | Bind address |
| `QUANTA_HOME` | `~/.quanta` | App home for config, run state, logs, and backups |
| `QUANTA_DATA` | `~/.quanta/data` | Boards and uploaded files |
| `QUANTA_AUTH` | unset | Set to `1` for hosted accounts mode |
| `QUANTA_PUBLIC_URL` | unset | HTTPS origin for hosted mode (HTTP localhost is accepted for tests) |
| `QUANTA_ADMIN_EMAIL` / `QUANTA_ADMIN_PASSWORD` | unset | First owner account for hosted mode |
| `QUANTA_ALLOWED_HOSTS` | unset | Additional trusted Host header names, comma-separated |
| `QUANTA_OWNER_TOKEN` | unset | Optional secret. When set, opening `/#owner=<token>` grants owner access. Keep it private |
| `QUANTA_DEV` | unset | Set to `1` to read `packages/client/`, `packages/shared/`, and `apps/server/vendor/` from disk |
| `QUANTA_TUNNEL_SERVICE` | unset | Use only `cloudflare` or only `srv.us` for internet links |
| `QUANTA_CLOUDFLARED` | unset | Path to a specific `cloudflared` executable |
| `QUANTA_RUN_TIMEOUT` | `20000` | Host code-run timeout in milliseconds |
| `QUANTA_AI_PROVIDER` | first available | Preferred provider: `anthropic`, `openai`, `ollama`, `claude-code`, `codex`, `openrouter`, `compatible` |
| `QUANTA_AI_TIMEOUT` | `180000` | Provider and terminal timeout in milliseconds |
| `QUANTA_MODEL` | first discovered | Default Anthropic model |
| `QUANTA_OPENAI_MODEL` | first discovered | Default OpenAI model |
| `QUANTA_OLLAMA_MODEL` | first installed | Default Ollama model |
| `QUANTA_OPENROUTER_MODEL` | `openrouter/auto` | Default OpenRouter model |
| `QUANTA_COMPATIBLE_MODEL` | first discovered | Default compatible API model |
| `QUANTA_CLAUDE_CODE_MODEL` / `QUANTA_CODEX_MODEL` | CLI default | Terminal provider model |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` | unset | Anthropic credential, server only |
| `OPENAI_API_KEY` | unset | OpenAI credential, server only |
| `OPENROUTER_API_KEY` | unset | OpenRouter credential, server only |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Ollama server URL |
| `QUANTA_COMPATIBLE_URL` | `http://127.0.0.1:1234/v1` | Compatible API base URL |
| `QUANTA_COMPATIBLE_KEY` | unset | Optional compatible API credential |
| `ANTHROPIC_BASE_URL` / `QUANTA_OPENAI_URL` / `QUANTA_OPENROUTER_URL` | Provider's public origin | Provider address override |
| `QUANTA_CLAUDE_BIN` / `QUANTA_CODEX_BIN` | auto-detected from PATH | CLI executable path |

## Development

Quanta needs Rust to build. Node.js 22 or newer is used for the browser checks and website only.

```sh
cargo build --release
./target/release/quanta --data ./data

QUANTA_DEV=1 cargo run -- --local --foreground --data ./data
npm ci --ignore-scripts
npm test
```

`QUANTA_DEV=1` serves the web app from `packages/client/`, `packages/shared/`, and `apps/server/vendor/` so browser edits show on reload. The built binary embeds them. `cargo test --all-targets` and `cargo clippy --all-targets -- -D warnings` run the Rust checks. See [CONTRIBUTING.md](CONTRIBUTING.md) for the repository layout and release steps.

Live board updates, cursors, in-progress ink, and session signals use one WebSocket at `/api/events`. Board writes use the HTTP API and are acknowledged after persistence. Clients reconnect with backoff, reload a snapshot after each handshake, and keep offline edits in an outbox. Reverse proxies must forward WebSocket upgrades to `/api/events`; Caddy and Cloudflare Tunnel do this automatically. For nginx, use HTTP/1.1 with `Upgrade` and `Connection` forwarding and a `proxy_read_timeout` longer than the 25-second heartbeat, for example 75 seconds.

## FAQ

<details>
<summary><b>Do I need an account or an internet connection?</b></summary>

No. Local mode has no accounts and works offline. Cloud AI providers, internet links, and on-demand Pyodide packages need a connection. Hosted mode adds accounts for team servers.
</details>

<details>
<summary><b>Where are my boards stored, and how do I back them up?</b></summary>

As plain JSON files in `~/.quanta/data`, or in the folder from `--data` or `QUANTA_DATA`. Run `quanta backup [dir]` for a verified copy and `quanta backup --verify <dir>` to check one. See [local release and recovery](docs/LOCAL_RELEASE.md).
</details>

<details>
<summary><b>Is it safe to run other people's code?</b></summary>

Guests run Python in their own browser via Pyodide and JavaScript in a browser worker. Host Python, AI, and MCP are owner-only.
</details>

<details>
<summary><b>Can I use it on an iPad or with a stylus?</b></summary>

Yes. Quanta uses pressure, coalesced and predicted pointer events, barrel-button erase, and palm rejection where the browser exposes them. Turn on **Stylus only** to pan and pinch with fingers.
</details>

<details>
<summary><b>Can my own AI agent edit a board?</b></summary>

Yes. **Settings → Assistant** shows how to connect Claude Desktop, Claude Code, Cursor, and other MCP clients, or use the Assistant panel with a provider of your choice. Changes appear live in open tabs.
</details>

<details>
<summary><b>Something broke. Where do I start?</b></summary>

Run `quanta doctor`, then check [local release and recovery](docs/LOCAL_RELEASE.md). If it is still broken, [open an issue](https://github.com/real-kijmoshi/quanta/issues/new/choose).
</details>

## Contributing and security

Issues and pull requests are welcome; start with [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

[MIT](LICENSE)
