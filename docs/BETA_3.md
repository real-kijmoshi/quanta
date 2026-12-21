# Quanta 1.0.0-beta.3

## Choose a download

- **Static** — Extract the static archive onto an HTTPS host and open `app/`. Boards stay in browser storage. Export a backup before changing sites or clearing storage.
- **Relay** — For live WebRTC sharing, extract the relay separately. Run `npm ci --ignore-scripts` and `npm run signal` with Node 22. Set `SIGNAL_ORIGINS` to the site origin and proxy `/signal` over WSS. Some networks also need TURN.
- **Self-hosted** — Extract the native archive for your system and run `./quanta` for a workspace with persistent server storage. Back up existing data first. The stable installers still follow the stable channel.

Browser boards and server workspaces have separate storage. Opening a self-hosted workspace does not import browser boards.

## Integration decisions

The release combines the v0.99.0 history with the beta.2 Rust tree and the static WebRTC client from f835fff. The latter lives under static/ with a separate dependency lock and build.

- Keep beta.2's table editing, shift-drag selection, kanban controls and sharing feedback. The corresponding development branches predate the integrated Rust client.
- Keep the completed relay, validator, transport, offline library and browser harness over interim implementations. The older relay lacks the static preview callback.
- Retain the Rust store and merge model. The r1 branch's Node workspace lock, older cache and server edits do not replace them. The Anthropic Node SDK is absent from both editions.

## Build the archives

Run `npm ci --ignore-scripts` and `npm --prefix static ci --ignore-scripts`. Use `bash scripts/package-static.sh` for the site and relay. For native builds use `cargo build --locked --release` followed by `bash scripts/package-beta.sh`. Archives appear in dist/.
