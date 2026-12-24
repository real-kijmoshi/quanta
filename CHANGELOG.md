# Changelog

## Unreleased

- A solved card now reads like a study app: the problem, the answer, and **Show steps** for a plain-language walk through it with a **Why?** on each step. **Try one** gives a similar problem to answer, with hints. This works without any assistant; when one is connected, the steps also offer to explain further or check your own working.
- Select it and it works. Lasso your handwriting or click a card, and **Solve**, **Plot** and **Ask** appear on the selection. Solve works out equations, systems, inequalities, derivatives, integrals and plain sums and puts a live, worked answer on a math card next to what you wrote; Plot draws functions, parametric curves, points and curves in x and y such as circles. Typed formulas work without any assistant; handwriting is read by your assistant in the app, or on your device in the browser edition by a small maths model that reads your pen strokes (BTTR, about 12 MB with its runtime, fetched the first time you use it and kept, so it works offline too); what you write is not uploaded. The quick reader always shows what it read for you to correct before anything is worked out. From there, or from the command palette, you can choose a more accurate reader (TexTeller, 256 MB, once), which only asks when a reading is doubtful. In both, the numbers always come from the board's own engine.
- Equations with the unknown on the right are worked out the way people write them: `2 + 2 = x` gives `x = 4`, not `x = -4/-1`. The quick handwriting reader no longer takes `75x` for 75 with a subscript, a large and a small x for two unknowns, or a 2 written like a z for a z, and what it read is shown as `1/x`, not as LaTeX.
- The assistant panel draws graphs and calculates inside its answers (a `plot` or `math` block), with a button that puts them on the board, and it knows what was read and worked out for your selection instead of reading the picture again.
- MCP: `get_selection` shows an outside assistant what you selected, with a picture of your handwriting; four ready-made prompts (solve, plot, check my work, explain) appear in clients that list MCP prompts.
- Plot cards draw curves in x and y, such as `x^2 + y^2 = 9`.
- The terminal dashboard is back: `quanta` in a terminal shows status, links, modes, logs, settings and updates. `quanta ui` opens it without starting anything; `--no-ui` prints the links instead.
- The boards panel no longer covers the toolbar, undo buttons or page content, and a board's time no longer overlaps its menu button.
- Shortcuts are written with ⌘ on a Mac.
- Someone who follows a link away from a board leaves the list of people at once, and rejoins with the Back button.
- New look in both editions: a full-width top bar, docked boards and side panels, cool neutral light and dark themes, and one cobalt accent. The violet gradient, glows and tinted backgrounds are gone, and the highlighter shows on dark boards.
- An open side panel takes its own room on a wide screen, so it no longer covers the tools or zoom controls.

## 1.0.0

- Start with one blank board and organize boards in sortable folders across both editions.
- Share browser boards peer to peer and keep working offline.
- Install the native app on Windows x64, macOS or Linux x64. Static site and relay packages are available separately.

## 1.0.0-beta.4

- Ship the same offline P2P app on GitHub Pages and in the static download.
- Add Windows x64, universal macOS and Linux x64 downloads with checksum-verified installers.
- Share browser modules and site assets across editions and separate the relay from the web build.

## 1.0.0-beta.3

- Choose a static, offline-capable WebRTC whiteboard or a self-hosted Rust workspace.
- Deploy the signaling relay separately from the static files.
- Update ws to 8.23.4 and limit the static build to KaTeX, PDF.js and the relay dependency.

## 1.0.0-beta.2

- Reuse three recent drawing presets and switch to the eraser from the ink bar. Paper has a warmer background and stronger text contrast.
- Ask for hints in Teach me mode without applying board edits. Edit board remains available separately.
- Import flashcards, take a quiz, export a standalone study deck and create mind maps from outlines.
- Jump to another participant once with Join, or keep tracking their view with Follow.
- Compare numbered beta updates numerically and keep beta builds separate from stable publishing.

## 1.0.0-beta.1

- Start a blank board with Draw, Note, Math, Graph, JavaScript or Python. The picker disappears when you start drawing.
- Math, graphs and code now appear on the default desktop toolbar. Frames and comments remain available under More.
- Try the same example three ways on the welcome board. Run JavaScript, check the sum of the first five squares, then explore the parabola.
- Insert now opens directly to tables, Kanban boards and links. The sticker gallery has been removed.
- The beta can update to the stable 1.0.0 release when available.

This is a prerelease. Back up important boards before installing. Mac packages are not notarized by Apple.

## 0.99.0

- Pick a colour and a quick width in **Ink**. Use **Brush** for pen styles and stabilization, or **Options** for shape snapping and stylus input.
- Tap the active pen or marker again to minimize the palette. Tap the compact width indicator to reopen it.
- Hold Shift when starting a pen or marker stroke to draw a straight line. Move the endpoint until you release.
- Light smoothing is on by default for new pen settings. Lifting a stylus preserves the final position and pressure, and dragging the width slider adjusts the stroke continuously.

## 0.93.1

### Fixed

- **Copy link** in a board's menu and in the command list copied an address without an invitation, so friends saw "This space is by invitation". It now copies a link that lets them in. Links made this way are listed in the Share window, where you can revoke them.

## 0.93.0

### New

- A new look: toolbars of frosted glass, one violet colour for what you can press, larger and bolder text, and notes that sit on the board like paper.
- Dark mode keeps notes bright and easy to read instead of dark and muddy.
- A friendlier welcome board for new installs: five short tips, then cards that run code, do maths and draw graphs.

### Changed

- New board makes an empty board straight away and lets you type its name.
- On a phone a board opens large enough to read, at its top-left corner. Fit (`Shift+1`) still shows everything.
- The Share window has larger text and clearer choices.

### Removed

- The template gallery and the Templates tab of the Insert panel.

## 0.92.0

### New

- Escape takes back a drag in progress: moving, copying, resizing, drawing, erasing, selecting, and connecting.
- To-dos have buttons that move them to the next or previous column, so this works on phones and with the keyboard.
- Phones show a sign when the board is offline or a change could not be saved.

### Changed

- Large boards are much quicker. Cards far outside the window no longer cost time, and neither does each connector when many cards move.
- Dragging with `Shift` keeps the whole selection together and moves it in a straight line.
- If the internet link cannot start, the Share window says so once.

### Fixed

- Undo stopped recording after a second finger touched the screen while drawing with a finger or adding a connector or shape.
- `Ctrl+Z` did nothing after you typed in a table cell and pressed Enter.
- A to-do dropped on itself moved to the end of its column.
- The end of a selected connector could not be grabbed at a card, because the card's **+** button covered it.
- An AI program that wrote a comment back as it had read it added a reply. Arranging cards counted a card twice when it was listed twice.

## 0.91.1

### Changed

- On phones the assistant fits when the phone is held sideways, its buttons are easier to tap, and iPhones should no longer enlarge the page when you start typing.

## 0.91.0

A second test version, about the assistant and connecting other AI programs.

### New

- The assistant is a tutor. **Teach me** gives hints and checks your work, **Just do it** does the task. It knows which cards you selected, sees handwriting as a picture when the model can, and keeps a separate conversation per board.
- Everything an answer changed can be undone in one click. New cards appear in free space beside your work, and the view moves to them.
- Enter your own API key in the assistant panel or in **Settings → Assistant**, also without accounts. It is checked, stored encrypted, and never shown again.
- `quanta mcp` connects programs that start their own tools, such as Claude Desktop, and starts Quanta when needed. **Settings → Assistant** has the text to copy for each program.
- MCP clients and the assistant can add kanban boards and tables, choose shapes and colours, place cards near another card or inside a frame, change many cards at once, and tidy cards into a row, column, grid, or tree. MCP clients can also take back their own last changes.
- MCP protocol version 2026-07-28, next to the earlier ones.

### Changed

- If somebody changes a card while an AI is working on it, the AI's version is refused and it is shown the new text.
- Arrows follow when an AI moves the cards they are attached to.
- With several boards, an MCP client must name the one it wants to change. Unknown fields are refused with a list of the known ones instead of being ignored.
- Tables keep empty rows and kanban cards keep their line breaks when an AI rewrites them.
- Assistant errors say what to do next, and a model that cannot look at pictures answers without one.

## 0.90.0

The test version of Quanta 1.0: the same program, numbered lower until it has been tried on more devices.

### New

- Quanta is one Rust executable with the web app inside it. The browser app is still plain JavaScript modules with no build step. Set `QUANTA_DEV=1` to read `client/`, `shared/`, and `vendor/` from disk while working on the interface.
- Single-board links in local mode: choose **Can edit** or **Can view**, optionally name the link, and revoke it later. The board stays in its folder, and the link opens only that board. Folder invitations accept **Can edit** or **Can view** too; view guests can follow live edits and session tools but cannot change the board. Hosted accounts keeps folder invitations, including view roles, and does not offer single-board links.
- Internet links keep working when Cloudflare's free tunnels do not: Quanta also tries srv.us and uses the first link that really opens. Set `QUANTA_TUNNEL_SERVICE` to allow only one of them. Visitors now arrive on a port of their own that never grants owner access.
- Session tools: a shared timer with one, three, five, and ten minute presets plus a custom time, voting with a set number of votes each, floating reactions, a laser pointer (`Z`), and spotlight to bring everyone to your view.
- Paper frames in Blank, Ruled, Grid, Dots, Graph, Cornell, and Music styles. Import a PDF of up to 200 pages to get one locked page frame per page, annotate over it, and search its text. Print or save the board as a PDF with `Ctrl+P`; paper frames print first, one per A4 sheet.
- A template gallery with 18 boards for planning, workshops, diagrams, and study. Cards include mind maps, kanban boards, tables that accept spreadsheet paste, stickers, and link cards. Link cards read the address only and fetch nothing.
- Shape cards include rectangles, rounded rectangles, ellipses, diamonds, triangles, hexagons, parallelograms, cylinders, clouds, stars, and speech bubbles. Straight, curved, and elbow connectors stay attached to cards. Smart guides, snapping, align, distribute, tidy, match size, group and ungroup, right-click actions, lock in place, layer order, zoom to selection, and a minimap. Hold `Ctrl` while dragging to turn snapping off.
- New CLI commands: `quanta backup [dir]` writes a folder with a manifest and SHA-256 checksums, `quanta backup --verify <dir>` checks one, and `quanta reset-password <email>` resets a hosted account password. `quanta doctor` checks the install, data folder, cloudflared, and optional tools. `/health` now includes the version.
- Fonts are part of the app. Quanta no longer loads them from Google, so it looks the same offline.
- Provider address overrides for testing or local gateways: `ANTHROPIC_BASE_URL`, `QUANTA_OPENAI_URL`, `QUANTA_OPENROUTER_URL`, in addition to `OLLAMA_HOST` and `QUANTA_COMPATIBLE_URL`.
- With `QUANTA_STDIN_CONTROL=1`, the server shuts down on a `shutdown` line or end of input.

### Security

- Fixed: somebody with an edit link could store a shape or arrow colour, or a link card address, that ran as script in the browser of the next person to open the board. When that person was the owner at the computer running Quanta, the script could also run programs there. **0.14.0 and earlier are affected**: do not give edit links to people you do not trust until you have updated.
- The app now refuses every script that was not shipped with it. JavaScript cards run without network access, and Python in the browser can reach only its own download.
- A Python card that runs on your computer asks first when its code was not typed in this browser. Code cards no longer see the assistant's API keys or Quanta's own settings.
- Guests and accounts can upload up to 500 MB an hour each, and an account whose invitations were all revoked can no longer upload. A guest's cursor colour can no longer change how the page looks for others.
- Requests that came through a proxy or tunnel are never taken for the person at this computer, even when the proxy rewrites the Host header. The owner link opens boards from elsewhere but no longer runs code cards on the computer.
- On macOS and Linux a new data folder can be read only by your user. Sign-in limits count the visitor, not the reverse proxy in front of Quanta.

### Changed

- The board now fills the window. Tools, sharing, zoom, and the board menu float over it, the sidebar opens when you need it, and phones get bottom sheets.
- Templates share one grid with a title and a short instruction, mind map branches are smooth curves, and table and kanban controls appear only while you use that card. New cards and templates land in free space next to what is already there.
- Fixed: edits made on a device whose clock runs behind could be ignored.
- When two people change the same card at the same moment, both changes stay: different cells of one table, cards of one kanban board, the colour and the text of one note. If both change exactly the same thing, the one that was saved first stays. The same goes for work done offline, also after a reload and on very slow connections.
- Deleting a card that somebody else just changed keeps it, with a notice, when you could not have seen their change yet.
- Undo takes back only your own part of a card. What somebody else changed in it since stays, and Quanta says so.
- In a table, `Tab` in the last cell adds a row, and `Escape` leaves a table cell or kanban card as it was. Importing a PDF is one undo step.
- The server and CLI are Rust, with the web app embedded in the binary. Board data stays plain JSON. Backup manifests list each file's path, size, and SHA-256, and verification checks them.
- The installers verify `SHA256SUMS.txt`, install `quanta` under `~/.quanta/bin` (or `%USERPROFILE%\.quanta\bin` on Windows), add it to your PATH, and start it unless `QUANTA_NO_START=1`. The Docker image runs the same binary as user `quanta` (UID 10001), with `/data` and `/backups` volumes.
- Sharing and roles are enforced per board as well as per folder, so an account can view one folder and edit another. Revoking an invitation or deleting a board ends access through its links.

### Removed

- Notebooks as a file type: the Notes layout, page ribbon, flashcards, audio notes, and study review.
- The Write desk.
- On-device recognition models (`transformers`, `onnx`, `tesseract`).
- The terminal dashboard and `quanta ui`.
- WebMCP.
- Browser diagnostics pages under `/diagnostics/`.

### Upgrade from 0.14

- Back up your data folder first. A 0.14 data folder opens unchanged: the same files and JSON, with unknown fields kept. Nothing is rewritten or deleted.
- A 0.14 notebook opens as an ordinary board. Its pages appear as frames, and its ink and cards stay intact.
- `quanta update`, the automatic update and the installer all work from 0.14, also while Quanta is running: the old workspace stops and starts again as 1.0 with the same port and sharing mode.
- If you installed 0.14 with `npm install -g`, it cannot update itself to 1.0. Run `npm uninstall -g quanta-whiteboard`, then the installer.
- The installers remove the old Node app folders, replace the old launcher link on Unix or remove the old `quanta.cmd` shim on Windows, then install the `quanta` binary. Boards and settings are kept.
- Hosted servers keep their accounts and folder invitations. To share a single board with a view-only guest in local mode, use a board link.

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
