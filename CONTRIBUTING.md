# Contributing

```sh
git clone https://github.com/real-kijmoshi/quanta.git
cd quanta
npm ci --ignore-scripts   # Node.js 22+
npm start                 # http://localhost:4173, boards in ./data
npm test                  # syntax, rendering, storage, collaboration, hosted, AI (mocked)
```

- The board needs no build step; `client/src/` is served as native ES modules.
- Keep changes focused and add or extend a script in `tests/*-test.mjs` for behavior you change.
- `quanta` (see `bin/quanta.mjs`) is a thin wrapper around `server/index.mjs` and the scripts; run `node bin/quanta.mjs --help`.

## Browser checks

Run `npm run test:browser` with Playwright and Chromium available. The runner looks for Playwright in the project or npm’s npx cache and uses a bundled or system browser. It opens a temporary loopback server and a separate data directory. No running Quanta instance is required. The checks cover mouse and touch layouts, drawing controls, search, saved views, linked cards and undo.

Run `npm run bench -- --runs=3` for browser and server timings. Use `--no-browser` for server measurements alone. Neither command runs as part of `npm test`.

## Repository layout

| Path | Purpose |
| --- | --- |
| `client/index.html` | Application shell |
| `client/src/` | Browser modules and workers |
| `client/styles/` | Application stylesheets, in the order linked by the shell |
| `client/diagnostics/` | Browser profiling and recovery tools |
| `server/` | HTTP entrypoint, storage, authentication, AI, and MCP |
| `shared/` | Pen geometry, search helpers and Python harness shared across runtimes |
| `tests/` | Automated regression and integration checks |
| `scripts/` | Maintenance and development commands |
| `bin/` | Installed `quanta` CLI |
| `site/` | Independently deployed public website |
| `deploy/`, `install/` | Hosting configuration and release installers |
| `docs/` | Feature, operating, and release guides |

The server serves `client/` at `/`, shared runtime files at `/shared/`, and selected
dependencies at `/vendor/`. Browser module URLs stay under `/src/` and profiling
pages under `/diagnostics/`. Server code and repository metadata are outside the
static root. Keep shared code independent of browser and server modules.

Local boards stay in the root `data/` directory by default. `data/`, `backups/`,
`artifacts/`, and `node_modules/` are generated or personal files ignored by Git.

## Releasing

1. Update `version` in `package.json` and add notes to `CHANGELOG.md`.
2. Commit, then `git tag vX.Y.Z && git push origin main vX.Y.Z`.
3. The **Release** workflow tests, packs `quanta.tgz`, publishes `install.sh`, `install.ps1` and `SHA256SUMS` on a GitHub release, and pushes a multi-arch image to `ghcr.io/real-kijmoshi/quanta`.

The website in `site/` deploys to GitHub Pages when its source or shared pen geometry
changes on `main`. Run `npm run build:site` to assemble it in `dist/site/`, including
the board's pen geometry, then serve that directory with a static HTTP server to preview it.
