# Local release and recovery

Quanta is a local, single-workspace application. Install the `quanta` command, or
build it from source, then start it:

```sh
quanta
```

This starts the server in the background and opens `http://127.0.0.1:4173`. Use
`quanta --foreground` to run it in the current terminal, or pass `--port` and
`--data` to choose a port and data folder. Keep the server running while you work.

One server owns each data folder. Starting another against the same folder fails.
A stale process lease is recovered automatically after a crash. Do not manually
remove an active `.quanta.lock`.

Boards live in `~/.quanta/data` by default, or in the folder from `--data` /
`-d` or `QUANTA_DATA`. On Windows the default is `%USERPROFILE%\.quanta\data`.
The built binary embeds the web app. Node.js 22 or newer is used only for the
browser checks and the website.

## Saving

Board changes are serialized per board. The server syncs a temporary file and
atomically replaces the board JSON before acknowledging the change. The previous
file remains as `.json.bak`. The sidebar index lives in `index.json` and is
reconciled with the board files on startup; board files are authoritative. If a
primary JSON file is unreadable, startup restores its valid backup and preserves
the corrupt bytes as `.corrupt-<time>`. If both copies are unreadable, startup
stops instead of replacing your data with an empty workspace.

The browser stores board snapshots in IndexedDB and journals pending incremental
edits in local storage. Failed requests retain that journal, including across
board switches and reloads; reconnecting retries it. `Saved` means the server
acknowledged the current edits. Browser storage is a recovery aid, not a backup:
clearing site data or changing the origin or profile removes access to it. Keep
using the same address and browser profile. Private-mode storage and quotas can
restrict recovery. A warning appears when a local recovery copy cannot be
written.

Atomic replacement does not guarantee recovery from every hardware failure,
filesystem failure, or abrupt power loss. Keep independent backups on another
device.

## Deleted boards

Use **Board menu → Recently deleted boards → Restore**. Deleting a board first
stores its full document in `data/trash/<id>.json`. Restoring preserves its ID and
contents. Uploaded assets are retained; there is no automatic trash expiry or
permanent-delete UI.

## Backups

For a consistent workspace backup, wait for `Saved`, stop the server (Ctrl+C in
the foreground or `quanta stop` in the background), and then run:

```powershell
quanta backup "D:\QuantaBackups\2026-10-15"
quanta backup --verify "D:\QuantaBackups\2026-10-15"
```

On macOS or Linux, use a path such as `~/QuantaBackups/2026-10-15`. Without a
destination, `quanta backup` writes to a new timestamped folder under
`~/.quanta/backups`. Choose a new destination that does not exist and is separate
from the data folder. The backup contains `data/` plus `manifest.json` with byte
counts and SHA-256 checksums. It excludes `.quanta.lock` and `*.tmp` files,
refuses symbolic links, and rejects unreadable `.json` files. Verification checks
that every listed file is present with the recorded size and checksum. Backup
files are written with private permissions (`0600` on Unix). A backup taken while
the server is running is a per-file snapshot and may span several workspace
revisions.

To restore, stop the server, verify the backup, copy its `data/` into a **new**
workspace directory, and start with that directory:

```powershell
Copy-Item -LiteralPath 'D:\QuantaBackups\2026-10-15\data' -Destination 'D:\QuantaRestored' -Recurse
quanta --data 'D:\QuantaRestored' --foreground --no-open
```

On macOS and Linux use `cp -R` to the new folder and run the same command with
that path. Check the boards before changing your normal launch configuration.
Keep the original directory intact. If an old browser has pending edits from a
different workspace state, use a separate browser profile to inspect a restored
backup before reconnecting that browser.

## Local access boundary

The default server binds to `127.0.0.1`. Host, Origin, and cross-site requests are
checked; private data, backups, environment files, and server internals are not
served as static files. JSON mutation inputs are bounded and validated. Requests
have IDs for correlating errors with the server log.

Owner access comes from loopback requests addressed to `localhost`, `127.0.0.1`,
or `[::1]`. An operator who sets `QUANTA_OWNER_TOKEN` can also gain owner access
by opening `/#owner=<token>` with that secret. Quanta does not generate or print
the token. Remote visitors need an invitation link: a folder invitation, which
grants edit or view access to the folder and its descendants, or a single-board
link, which opens only that board and cannot create boards. Each link can be
revoked separately and disappears when its board or folder is deleted. Tokens are
random, only their hashes are persisted, and the browser keeps an accepted
invitation in an HttpOnly cookie. API reads and writes, search, assets, and
WebSockets enforce scope. MCP, AI, host code execution, trash, deletion, and
invitation management are owner-only. View-only links cannot change a board.
Existing downloaded copies remain on recipients' devices after revocation or when
sharing stops.

Local mode has no accounts, passwords, SSO, encrypted storage, audit trails, or
enterprise tenant isolation. Anyone holding an invitation can use it. Use HTTPS
when sharing outside a trusted network. Host code cards run with the host user's
privileges. Custom trusted hostnames can be added with `QUANTA_ALLOWED_HOSTS`
(comma-separated hostname values). Tunnel requests still require an invitation
link and never inherit localhost ownership.

Hosted accounts mode adds personal accounts, password sign-in, and email-bound
folder invitations with edit or view roles. Single-board links are available only
in local mode. See the [self-hosting guide](SELF_HOSTING.md) for that setup and
its access rules.

## Verification

Run the Rust and browser checks with:

```sh
cargo clippy --all-targets -- -D warnings
cargo test --all-targets
npm ci --ignore-scripts
npm test
bash tests/setup-test.sh
```

`cargo test` runs the Rust unit and integration tests. `npm test` runs the
browser, rendering, session, sharing, recovery, and website checks. The setup test
checks the server setup script with a stand-in Docker command and needs no Docker
or network access. The GitHub workflows in `.github/workflows/ci.yml` and
`.github/workflows/release.yml` run these commands; their configuration alone is
not evidence that hosted CI has run for a release.
