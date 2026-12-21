# Contributing

Quanta is a Rust server and command line with the browser app embedded in the binary. The browser app stays plain JavaScript modules with no build step. Node.js 22 or newer is used only for the browser checks and the website, not to run Quanta.

## Get started

```sh
git clone https://github.com/real-kijmoshi/quanta.git
cd quanta
cargo build --release
./target/release/quanta --data ./data
```

For interface work, run from source with `QUANTA_DEV=1`. The server then reads `packages/client/`, `packages/shared/`, and `apps/server/vendor/` from disk, so edits show on reload.

```sh
QUANTA_DEV=1 cargo run -- --local --foreground --data ./data
```

The default release binary serves `http://localhost:4173` from the embedded files. See [README.md](README.md) for the command line and environment variables.

## Checks

Run the Rust checks and the browser checks before opening a pull request:

```sh
cargo clippy --all-targets -- -D warnings
cargo test --all-targets
npm ci --ignore-scripts
npm test
bash tests/setup-test.sh
```

`npm test` runs the browser and black-box checks against the Quanta binary. `bash tests/setup-test.sh` checks the server setup script with a stand-in Docker command; it needs no Docker or network access. The release workflow runs these same commands.

- Keep changes focused.
- Add a Rust test (`#[cfg(test)]` or `tests/*.rs`) or a browser check (`tests/*-test.mjs`) for behaviour you change.
- Use random ports and temporary folders in tests. Do not touch `~/.quanta`, port 4173, or a running Quanta workspace.
- Keep `packages/shared/` independent of browser and server modules.
- Use plain words, short sentences, sentence case, and no exclamation marks in interface text.

## Repository layout

| Path | Purpose |
| --- | --- |
| `Cargo.toml`, `apps/server/src/` | Rust crate: HTTP server, storage, authentication, sharing, live sync, AI, MCP, and the `quanta` CLI |
| `packages/client/index.html` | Application shell |
| `packages/client/src/` | Browser modules and workers |
| `packages/client/styles/` | Application stylesheets, in the order linked by the shell |
| `packages/shared/` | Shared helpers and the Python harness |
| `apps/server/vendor/` | Third-party browser libraries embedded in the binary |
| `tests/` | Rust integration tests and browser checks |
| `apps/web/` | Offline P2P client, WebRTC and browser tests |
| `apps/relay/` | Independently deployable WebSocket signaling server |
| `website/` | Public website |
| `scripts/` | Website build and demo helpers |
| `deployment/` | Hosting configuration, server setup, and release installers |
| `docs/` | Operating, release, and feature guides |

The server serves `packages/client/` at `/`, shared files at `/shared/`, and selected dependencies at `/vendor/`. Browser module URLs stay under `/src/`. Server code and repository metadata are outside the static root.

Local boards live in `~/.quanta/data` by default, or in the folder from `--data` or `QUANTA_DATA`. Test folders, `data/`, `backups/`, `artifacts/`, `dist/`, `node_modules/`, and `target/` are ignored by Git.

## Releasing

1. Update `version` in `Cargo.toml` and add a `## <version>` section to `CHANGELOG.md`. The release workflow reads that heading for the release notes and checks that the tag matches `Cargo.toml`.
2. Commit, then tag and push: `git tag vX.Y.Z && git push origin main vX.Y.Z`.
3. The **Release** workflow runs the Rust and browser checks, builds Linux (x86_64 and aarch64, musl), macOS (Intel and Apple silicon), and Windows (x86_64) binaries, and packages each one. It publishes the archives, `install.sh`, `install.ps1`, `setup-server.sh`, and `SHA256SUMS.txt` on a GitHub release, and pushes a multi-arch image to `ghcr.io/real-kijmoshi/quanta`.

## Website

The website in `website/` deploys to GitHub Pages from `main` when its source or shared files change. Run `npm ci --ignore-scripts` and `npm run build:site` to assemble it in `dist/site/`, including the offline P2P app and the browser libraries it uses. Run `node tests/demo-test.mjs` to check the demo boards. Serve `dist/site/` with a static HTTP server to preview it.
