# Changelog

## 0.99.0

- Join a classmate’s view once or follow them continuously from the People panel.

- Start with pen, notes, maths or a PDF. Find less frequent tools in More and extra commands in the palette.
- Switch between recent pens and the eraser. Paper now uses warmer surfaces and higher contrast controls.
- Ask the AI tutor for a hint, a reasoning check or a practice question. Tutor tools can read the board but cannot edit it. Switch to Board mode to request edits.

- Turn an indented outline into a mind map with editable cards and connected arrows.
- Download flashcards as a standalone HTML file with offline review, shuffle and keyboard navigation.
- Run timed workshops with live voting and save the ranking on the board.
- Paste flashcards from a spreadsheet, take a local multiple-choice quiz and retry missed questions.
- Export notes as Markdown from the board menu or convert existing JSON exports offline with `quanta markdown`.
- Navigate audio clips by time and page markers, change playback speed, and filter recently deleted boards before restoring them.

- Use the zoom menu to revisit up to 50 positions on the current board. Update a named view without having to recreate it.
- Find a page by title or number, search shortcuts by action or key, and switch boards by folder or name.
- Present frames with a slide picker, touch swipes and a laser pointer (L). Leaving a presentation restores the editing view.
- Filter open and resolved comments without losing drafts. Sharing now distinguishes a board link from an invitation.
- Move tools with Alt and the arrow keys in toolbar settings. Tap the stroke width to cycle through presets.
- Review flashcards with Space and 1–3. PDF imports report partial results and stop when switching boards.

- Search board content with `Ctrl+F`, browse beyond the first 150 cards and navigate sketches from the overview map. The command palette also finds card text and named views saved in this browser.
- Use `Shift+F` for focus mode and `Shift+2` to zoom to a selection. Right-click the canvas to add a card at the pointer.
- Align cards with drag guides or arrange a selection in a row, column or grid. Hold Alt to bypass snapping.
- Copy ink and cards together across boards in one tab. Pasted connectors follow the copies, and one undo removes the entire paste.
- Undo a deletion directly from its notification. Fixed an error when deleting the last selected stroke.
- Keep pen size controls visible on phones and preserve active sliders while dragging. Palm touches no longer take over a stylus stroke or trigger undo during writing.
- Fixed scrolling over long card results, clipped action bars, interrupted touch gestures, search result limits and board fitting with very large stroke counts.

## 0.14.0

- Make a board and share it without a terminal. When only this computer can reach Quanta, **Share** offers **Share on my network** and **Share over the internet** (Cloudflare quick tunnel, with progress, Cancel and install instructions if cloudflared is unavailable). The running server switches in place: nothing restarts, open boards stay connected, and **Stop sharing** disconnects everyone else at once. The invite link appears as soon as sharing starts, with **Copy invite** and, where the device has one, **Share…**. The choice is kept for the next `quanta` start only if you tick the box.
- Only the owner, on the computer running Quanta, can change who reaches it (`/api/sharing`). Accounts mode, and servers started with `HOST` set, are not switchable.
- **New board** asks where to put it: no folder, an existing one, or a new folder named in the same dialog.
- Invited friends are asked for their name, prefilled from the invitation, and appear to others under it.
- Fixed: on a computer that already had a Cloudflare tunnel configured, the internet link answered "404". Quanta's quick tunnel no longer reads that configuration, and the link is shown once Cloudflare reports it is connected.
- Network share links now prefer Wi-Fi and wired addresses over VPN adapters such as Tailscale.
- Redesigned everything around the board; the canvas and its tools behave as before. One set of design tokens for colour, type, space, radius and shadow, readable contrast in both themes, and shared breakpoints so nothing overlaps on narrow screens.
- Every screen is polished: labelled top-bar actions, one-row sidebar filters, "Guest" as the default name instead of "You (you)", a fixed board switcher and landing-spot overlay, phone bottom sheets, 44px touch targets and readable card headers.
- The theme now follows the system until you choose one.
- Sidebar: visible **New board** and **New folder** buttons, search, filters, recent boards, readable details and an actions menu on every board and folder.
- One **Share** dialog: board link with a copy button that also works on plain-HTTP network addresses, a clear warning when the server is only reachable from this computer, a choice of this board (preselected) or a folder for each invitation, live people and access lists, join and leave notices, and a confirmation before leaving a shared folder.
- Accessibility: every overlay is a modal dialog that keeps focus and returns it; toolbar, history, zoom and shortcuts are reachable with Tab; the command palette is a combobox; controls have text names.
- A link to a missing board says so instead of opening another board. Startup failures show a screen with **Retry**. The first-run name prompt can be skipped.
- Website demo rebuilt around nine showcase boards: a **Start here** hub with live portal windows, block on a ramp (the trailer sketch), projectile motion, Taylor series & calculus, waves & signals, vectors & data, a study-plan flowchart, a thermodynamics notebook with flashcards, and revision slides for Present mode. Boards use handwritten ink, highlighter, comment threads, sliders, connectors and task lists.
- Demo code cards open with their real output and figures already on them (`npm run demo:bake` reruns them with the app's own JavaScript worker and Python harness). Returning visitors get new demo boards when the set changes, without touching their own.
- Faster loading: static files are served with Brotli/gzip compression, ETag revalidation and immutable caching for versioned assets; the server starts faster by loading MCP code on demand and running runtime/provider discovery in parallel; the client stops preloading KaTeX on boards without math; collaborative broadcasts are serialized once per payload. Added `npm run bench` (cold start, page assets, browser FCP/TTI/pan frames, WebSocket edit-to-peer latency).
- Server startup prints one summary: absolute data folder with the board count, the app and MCP URLs on the same host, the share URL when sharing, unique code-card languages, and next steps. A busy port, an unwritable data folder, a workspace open in another process, or an invalid `PORT` each stop with one actionable line and exit 1; the port is checked before anything is written to disk.
- `quanta` help is aligned and gains an Examples section, `-v`/`--version`, documented exit codes, and per-command `--help`. Missing option values (`quanta: --port needs a value`) and unknown options (`unknown option --prot. Did you mean --port?`) fail with exit 2. Starting with a different `--port` or `--data` than a running workspace explains how to switch; `restart` no longer starts a stopped workspace; `uninstall --dry-run` exits 0 in a source checkout; health checks are bounded.
- Colour and symbols follow one rule: any non-empty `NO_COLOR` disables colour, non-TTY output uses ASCII, and piped progress is printed once. README documents `QUANTA_HOME`, `QUANTA_OWNER_TOKEN`, `QUANTA_OPENAI_MODEL` and `QUANTA_NO_UI`; the self-hosting guide uses installed `quanta backup`.
- Fixed: renaming a board while offline was lost on reconnect while the status said **Saved**. Renames are now kept until the server accepts them, and a refused rename shows an error.
- Fixed: shape labels were only visible while editing, and shape colours had no effect.
- Fixed: Present mode left the board squeezed into the sidebar's column.
- Fixed: portal windows and the board switcher preview stayed blank without a server (website demo, local-only mode).
- Fixed: a board that could not be opened, at startup or from the sidebar, could leave the app on an error instead of letting you pick another.
- Fixed: `quanta` options written before `setup`, as in `quanta --data DIR setup`, are accepted.
- Updated dependencies: `@anthropic-ai/sdk` 1.6.0, `@modelcontextprotocol/sdk` 1.32.2, `@huggingface/transformers` 4.3.2, KaTeX 0.19.1 and `ws` 8.22.1, plus newer GitHub Actions in the release and website workflows.

## 0.13.1

- Add `quanta uninstall` with interactive confirmation, `--yes` for scripts and `--dry-run` for previews. Remove managed app files and owned launchers, or uninstall the global npm package, while keeping boards, settings, backups and hosted servers. Clean up the Windows user PATH; protect source checkouts and unrelated launchers.
- Redesign `quanta update` with clear stages, animated terminal progress, elapsed times, a version summary and a board-preservation message. Piped output stays readable; installer diagnostics appear on failure. Verify the installed version before reporting success.
- Add bounded release-check and installer-download timeouts, download the installer before stopping a workspace, and retain the workspace data directory when restarting after an update.
- Add isolated maintenance regression checks for uninstall previews, confirmation, preserved data, launcher ownership and successful/failed updates.

## 0.13.0

- Replace SSE collaboration with one WebSocket for live board updates, cursors, viewport/selection presence and in-progress ink. HTTP writes still acknowledge persisted edits, with the existing offline outbox.
- Add reconnect backoff, snapshot reconciliation after every handshake, heartbeat watchdogs, bounded presence queues and stale-connection isolation. Recovery preserves unsaved settings and newer live metadata.
- Apply Host/Origin, invitation and account checks to upgrades and recheck access on messages and heartbeats. Revoking access or moving a board out of scope closes its socket. Invalid, binary and oversized messages are rejected.
- Keep Cloudflare Quick Tunnels and bind their local server to loopback. Document WebSocket proxy settings and the required browser reload after upgrading.
- Add ten real-network WebSocket regression groups covering reverse proxies, synchronization, access revocation, protocol errors and shutdown/restart, plus client recovery and backpressure checks.

## 0.12.0

- Checked the actual trailer examples and added `npm run test:trailer`. Maths now accepts degree notation such as `θ = 30°`, including correct trigonometric evaluation and typesetting.
- Numeric Python/NumPy and JavaScript results now keep their text and show an inline graph. Local Python missing a supported scientific package automatically uses the browser runtime.
- Comment pins show their latest reply directly on the board. Draw-and-hold snaps after 500 ms, handles wobbly lines and rotated rectangles more reliably, and uses consistent recognition thresholds across zoom levels.
- Added Paper, Studio and System themes, including dark cards, notes and plots.
- Notebooks are now a separate file type in the workspace, created through **+ New → Notebook** or directly inside a folder. Opening a notebook selects its page editor; regular boards no longer inherit a global Notes setting. Existing notebook files remain compatible.
- Added a shared **Write** desk for boards and notebooks: saved pens, pen stabilization, ruled/grid guides with adjustable spacing, writing zoom, left-margin and next-line controls, optional ink-follow panning, stylus-only input, shape hold, and focus mode.
- Notebook identity survives workspace listing, export/import, duplication, browser recovery, moves and trash restoration.

## 0.11.1

- Sharing over a tunnel works in one step: Share → Create invite link builds the link on the public tunnel address (not localhost), copies it, and opens the board directly for your guest. By default only that board is shared (it moves into its own subfolder); tick off "Only this board" to share the whole folder.
- The private "by invitation" page tells guests how to get an invite link, and the dashboard no longer copies the bare tunnel address on start.
- Auto-update: `quanta` installs a newer release before starting (checked at most every 6 hours, skipped while a workspace is running so nobody is disconnected). Turn it off with `quanta config autoupdate off` or in the dashboard settings.
- Website: large social preview image, clearer "open-source whiteboard" headline, canonical address, structured data, robots.txt and sitemap.

## 0.11.0

- Terminal dashboard: plain `quanta` opens an interactive screen with live status, uptime and connections, local/network/public links, one-key copy, mode switching (←→ restarts in local, share or tunnel), a live log, settings, backup, doctor and one-key updates. `quanta ui` opens it without starting; scripts and pipes keep the plain output.
- Portals land where you choose: after picking the destination, click a spot on a map of that board (the dashed frame is what you will see on arrival). Portals can also lead elsewhere on the same board.
- Windows: a see-through portal that shows a live view of where it leads; switch any portal between Ring and Window, and zoom the view with −/+.
- Customisable toolbar: show, hide and reorder tools in Settings (drag or arrows, or right-click the toolbar). Hidden tools live in a "More" menu and keep their shortcuts; Portal and Window start there.
- Pen options follow the toolbar: a vertical panel beside a left or right dock, and a new Top dock. Side docks go icon-only on short screens so every tool fits.
- Notebook mode (beta) is back as a Settings switch: the GoodNotes-style layout with page thumbnails, notebook ribbon and focus mode.
- Network links list your Wi-Fi address before virtual and link-local adapters.

## 0.10.1

- New `quanta update` command: checks GitHub for a newer release, installs it with the verified installer (or npm, depending on how Quanta was installed), keeps your boards, and restarts a running background workspace. `quanta update --check` only reports.

## 0.10.0

- `quanta` now starts in the background and opens your browser; `--tunnel` adds a public link and downloads cloudflared when missing. New `stop`, `restart`, `status`, `logs`, `open` and `config` commands (`quanta config mode tunnel` makes the tunnel the default).
- Ctrl+B board switcher: every board, most recent first, with a live preview.
- Portals: a card that teleports you to another board and lands you on the way back.
- One Settings dialog (Ctrl+,) replaces the workspace sheet; the pen and tools bar can dock on the left or right, with a compact mode. The separate Notes layout is retired.
- Faster, grouped command palette with shortcut hints.
- Templates are clean paper: ruled, graph, grid, dotted, Cornell, and a code scratchpad.
- Website: working copy buttons and an install tab picked for your device.

## 0.9.1

- Add an interactive server onboarding wizard and update team server setup instructions.
- Fix undo and redo history notification ordering.
- Fix a race when creating boards from the new-board modal and isolate its keyboard handling.
- Keep save and sync status visible on mobile.
- Polish plot, code and math cards.
- Redesign the website.

## 0.9.0

First public release (beta).

- Infinite whiteboard with handwriting, shape snapping, math, plot, and code cards.
- Notes beta: notebooks, PDF import, flashcards, audio notes.
- Folders, invitations, live collaboration, and optional hosted mode with accounts.
- AI assistant (Anthropic, OpenRouter, Ollama, Claude Code, Codex, compatible APIs) and MCP server.
- `quanta` command line, one-line installers for macOS, Linux, and Windows, and a Docker image.
