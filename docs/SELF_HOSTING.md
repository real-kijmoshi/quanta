# Quanta on your own server

Run an always-available workspace with personal accounts, private folder access,
live collaboration, and data that survives restarts. This deploys **one workspace**
from **one Quanta executable**, suitable for a small team. It is not a multi-tenant
service or a horizontally scaled cluster. Boards, accounts, and sessions use
persistent JSON files; the workspace lock prevents two processes writing them.

## Native 1.0.0 deployment

Install with `curl -fsSL https://quanta.kijmoshi.xyz/install.sh | sh` on Linux x64.
Run `~/.local/bin/quanta --foreground --no-ui` under a dedicated service account. Set `QUANTA_DATA` to a
persistent writable directory and keep the following settings in a private service
environment file. Set `QUANTA_ADMIN_EMAIL` and `QUANTA_ADMIN_PASSWORD` for the
first owner before starting the service.

```ini
HOST=127.0.0.1
PORT=4173
QUANTA_AUTH=1
QUANTA_PUBLIC_URL=https://boards.example.com
```

Replace the example origin with your domain. Configure an HTTPS reverse proxy
with WebSocket support to forward to 127.0.0.1:4173. Back up the data directory
before upgrades. Stop the service, rerun the installer and restart the service.

## Legacy Docker deployment

The remaining Docker instructions use the separately published container image.
The 1.0.0 release only ships native server binaries.

On a Debian or Ubuntu VPS, point your domain's DNS A record at the server (and
AAAA only if IPv6 works). Allow inbound TCP 80 and 443; UDP 443 is optional for
HTTP/3. Then run:

```sh
curl -fsSL https://raw.githubusercontent.com/real-kijmoshi/quanta/v1.0.0/deployment/server/install.sh | bash
```

Already have the Quanta command installed? Run `quanta setup` on the server.
The same wizard asks for your domain and owner email, shows a deployment plan,
and then:

- Installs Docker Engine and Compose if needed, requesting administrator access
  only when required. Other Linux distributions need Docker installed first.
- Saves configuration in `~/.quanta/server`, with a randomly generated owner
  password in a private `.env` file.
- Pulls published images, starts Quanta and Caddy, and waits for the app to become
  healthy. No source checkout, local build, or host Node.js installation needed.
- Prints your workspace URL and first login details. HTTPS certificate issuance
  can take a moment after startup.

Change the temporary password in Workspace settings after signing in. Setup keeps
existing credentials and configuration when run again. A failed download or start
can be retried with the same command; your saved bootstrap credentials stay in `.env`.

For automation, download `setup-server.sh` from the release and run:

```sh
bash setup-server.sh --domain board.example.com --email you@example.com --yes
```

Use `--directory /absolute/path` for a different configuration directory. Pass the
same directory on later runs; omit `--domain` and `--email` for an existing install.

Run the management commands in this guide from the configuration directory:

```sh
cd ~/.quanta/server
docker compose ps
docker compose logs --tail=100 quanta caddy
```

If your user cannot access Docker directly, these management commands need
administrator access. The wizard handles that automatically during setup.

Caddy obtains and renews HTTPS certificates and applies HSTS. It accepts request
bodies up to 48 MB and proxies to Quanta on the internal Docker network. Only Caddy
publishes a host port; the app stays on the internal Docker network. The service
starts again after crashes and server reboots, provided Docker starts at boot. A
health check reports unhealthy app instances; Docker's restart policy handles
process exits, not an unhealthy-but-running process.

See the official [Caddy HTTPS guide](https://caddyserver.com/docs/quick-starts/https)
and [Compose startup order](https://docs.docker.com/compose/how-tos/startup-order/).

The bootstrap password creates the owner only on the first run. Change it through
Workspace settings after signing in; editing `.env` does not reset an existing
account. There is no public signup or email delivery service.

## Share from your own computer

You do not need a server to draw with a friend. Run `quanta`, open a board and
click **Share**. Under **Anyone with the link**, choose **Can edit** or **Can view**,
and optionally **Name this link**.

- **Copy link** creates the invitation. If only this computer can reach Quanta, it
  opens a free internet link first, with progress and **Cancel**.
- **Where it works** switches sharing while the server keeps running. **Anywhere
  (internet)** opens an internet link; **Only on my network** uses your
  local network; **Stop sharing** disconnects everyone else at once.
- Cloudflare quick tunnels are tried first. If Cloudflare has no working link after
  about 12 seconds, or fails, Quanta also tries [srv.us](https://docs.srv.us/)
  over SSH and keeps the first link that really opens. The dialog names the service
  in use. Both services decrypt the traffic on its way to you, as every such tunnel
  does; set `QUANTA_TUNNEL_SERVICE` to `cloudflare` or `srv.us` to allow only one.
- For srv.us, Quanta makes an SSH key of its own in `~/.quanta/share-key`. Your own
  keys and login name are never sent. The address belongs to that key, so it stays
  the same; delete the file to get a new one.
- The first Cloudflare use downloads `cloudflared` into `~/.quanta/bin`. If that fails,
  install it (`winget install Cloudflare.cloudflared`, `brew install cloudflared`,
  or [Cloudflare's downloads](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)),
  restart Quanta and try again. `QUANTA_CLOUDFLARED=/path/to/cloudflared` uses a
  specific binary. Cloudflare's address is different every time.
- The dialog shows the invitation link with Copy, QR and Share options. It notes
  that the link works while this computer is on and Quanta is running, and that a
  new internet link is needed after a restart.
- Links stay listed under **Links** until you revoke them. Revoking one link stops
  it for future visits. **Stop sharing** closes remote connections until you share
  again.

`quanta config mode local|share|tunnel` saves the default mode for plain `quanta`.
The same modes are available for one run as `quanta --local`, `quanta --share` or
`quanta --tunnel`. `quanta restart` keeps the mode that is running at that moment.

Only the workspace owner, using Quanta on the computer that runs it, can change
the **Where it works** mode. Invited guests, tunnel visitors, and other web pages
cannot. Those mode controls are unavailable in accounts mode, which is already
reached through its public URL, and when the server was started with `HOST` set
(including Docker).

Use **Share** on a board, or **Share folder…** in a folder's menu, to open the
sharing dialog. A board link opens only that board; the visitor cannot create
boards or see other folders. A folder link opens that folder and its descendants.
Each link has an edit or view role, and the dialog lists links so the owner can
revoke one without affecting the others. Single-board links are available only in
local mode.

If you set `QUANTA_OWNER_TOKEN`, opening `/#owner=<token>` with that secret grants
owner access. Quanta does not generate or print that secret, and owner access
still comes from this computer at `localhost`, `127.0.0.1` or `[::1]`. Remote
visitors without an invitation never inherit owner access.

## Invite your team

1. Create a folder if you want to share more than one board, or open **Share** on
   a board.
2. Under **Invite people by email**, choose what they can open: **This board
   only** creates a folder with just that board, or choose an existing folder.
3. Choose **Can edit** or **Can view**, enter your teammate's email address and
   click **Create invite link**.
4. Copy the one-time invitation and send it to them yourself. The app does not
   send email.
5. They open the link, create an account (or sign in), and join the folder.

Invitations expire after seven days and can be claimed by only one account using
the specified email. The link proves possession of the invitation; there is no
independent email verification. Invitations created without an email address can
still be accepted once; revoke and reissue them to add an email binding. Accepting another invitation adds that folder to the same account.
Folder access includes nested folders. Remove a member from the sharing dialog
to revoke that membership, including active connections. Independent membership
in a parent or another folder continues to grant access through that membership.
The owner manages folders, invitations, and deletion. Members with edit access
can create and edit boards within their folders; view members can read them but
cannot change boards or folders. There is one owner account, not multiple owners.

## Let everyone use their own assistant

Every signed-in person can connect their own AI in **Settings →
Assistant**. Nothing is configured on the server for this, and members never use
the owner's keys.

- **Their own API key** (OpenAI, Anthropic or OpenRouter) powers the assistant panel. The key is
  checked with the provider when saved, encrypted with AES-256-GCM, and used only for that
  person's requests, which can touch only boards in their folders. A ChatGPT or Claude *chat
  subscription* is not an API key and cannot be used here; the provider bills API usage
  separately.
- **Their own assistant over MCP.** Creating a connection gives a personal token. Paste
  `https://YOUR_DOMAIN/mcp` and `Authorization: Bearer <token>` into Claude Code, Cursor, Codex or
  any client that accepts headers. Clients that cannot send headers (ChatGPT and Claude custom
  connectors) can use `https://YOUR_DOMAIN/mcp/<token>` instead. The assistant then runs on the
  person's own subscription and sees only the folders they can open. Tokens are shown once, stored
  only as hashes, and can be revoked immediately. Treat the connector URL like a password.

Keys are encrypted with a random key in `connections.key` next to `connections.json` in the data
volume, which protects against accidental exposure of the JSON file but not against someone who
copies the whole volume. To keep the key elsewhere, set `QUANTA_SECRET` in `.env` before people
connect keys; changing it later disconnects saved keys (people re-enter them). Local models and
terminal assistants (Ollama, Codex, Claude Code) stay unavailable on a hosted server because they
would share the server's login. Server-wide `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or
`OPENROUTER_API_KEY` values, if you add them to the service environment, are for the owner only.

## Data and backups

`quanta_data` holds boards, images, account password hashes, membership records,
and hashed sessions. `quanta_backups` is mounted at `/backups` for manual
backups. `caddy_data` holds HTTPS certificate state. These named volumes
survive rebuilds and `docker compose down`. **Do not use `down -v`** unless you intend
to delete them.

For a consistent backup, stop the app before copying data. Caddy may stay running.
Use a fresh timestamped destination each time:

```sh
docker compose stop quanta
docker compose run --rm --no-deps quanta backup /backups/manual-2026-10-18
docker compose start quanta
docker compose run --rm --no-deps quanta backup --verify /backups/manual-2026-10-18
```

The backup command includes accounts and sessions. Copy the backup off the VPS;
another volume on the same disk does not protect against disk failure. To restore,
stop Quanta and replace the data volume's contents with the verified backup's
`data/` directory, maintaining ownership by UID 10001. Keep the old volume until
the restore is checked. No application secret is needed to read the JSON files.

To migrate local boards, first stop the local server and create a verified backup
with `quanta backup`. With hosted Quanta stopped, copy that backup's `data/`
contents to the hosted data volume, with UID 10001 ownership. The first hosted
startup creates the owner account if none exists; existing board files stay intact.

## Recover an account password

There is no email reset service. A server administrator can reset a password while
the app is stopped. This revokes all of that account's sessions. On the VPS:

```sh
docker compose stop quanta
read -s -p 'New password: ' QUANTA_RESET_PASSWORD; echo
export QUANTA_RESET_PASSWORD
docker compose run --rm --no-deps -e QUANTA_RESET_PASSWORD quanta reset-password you@example.com
unset QUANTA_RESET_PASSWORD
docker compose start quanta
```

## Update

Back up the workspace, then run the onboarding command again (or `quanta setup`).
It keeps your `.env`, Compose configuration, and volumes, downloads updated images,
and waits for the workspace to become healthy. To update without prompts:

```sh
bash setup-server.sh --yes
```

For an existing deployment built from a source checkout, continue using its original
directory: update the checkout and run `docker compose up -d --build`. The wizard
creates a deployment in its own directory; it does not migrate an existing workspace.

## Build from source

For a custom image, the repository's Compose file builds the local `Dockerfile`.
The image expects prebuilt Linux binaries at `dist/linux-amd64/quanta` and
`dist/linux-arm64/quanta` (the same layout the release workflow creates). Build or
place a binary for each architecture there, then run:

```sh
cp .env.example .env
chmod 600 .env
# Set your domain, owner email, and a long random password in .env.
docker compose up -d --build
```

Run all management commands from that checkout instead of `~/.quanta/server`.

To build the executable directly, use Rust and run it on the server:

```sh
cargo build --release
./target/release/quanta --local --foreground --data /var/lib/quanta
```

For interface work, `QUANTA_DEV=1 cargo run -- --local --foreground --data ./data`
serves `packages/client/`, `packages/shared/`, and `apps/server/vendor/` from disk instead of the embedded copy.

## Without Docker

Run the `quanta` binary under your preferred service manager. Set `HOST=0.0.0.0`,
`QUANTA_AUTH=1`, `QUANTA_PUBLIC_URL=https://your-domain`, `QUANTA_DATA` pointing to
persistent storage, and the two `QUANTA_ADMIN_*` variables for bootstrap. Optional
variables include `PORT`, `QUANTA_SECRET`, and `QUANTA_ALLOWED_HOSTS`. Start it with
`quanta --foreground`.

Run it as a dedicated user that owns the data directory. Proxy HTTPS to port 4173,
preserve Host and Origin headers, and forward WebSocket upgrades. Allow request
bodies up to at least 48 MB; Caddy's configuration uses `max_size 48MB` and
`flush_interval -1`. Do not expose port 4173 publicly. HTTP localhost origins are
accepted for development tests.

Hosted mode never inherits owner access from localhost or a proxy's address.
Host-side code execution and local terminal AI providers are disabled; code cards
run in browser workers. Passwords use salted scrypt hashing. Session cookies are
HttpOnly, SameSite=Lax, and Secure for HTTPS deployments, expire after 30 days,
and are revoked on logout or password change. Each account keeps at most 20 active
sessions. Login attempts are rate limited per email and socket address (10 per
email and 100 per address in 15 minutes); behind a proxy, the address limit is
shared by clients on that proxy. Persistent data files and `.env` are never served.

### WebSocket live sync

Board updates and presence share `/api/events` over WebSockets. HTTPS pages use `wss://`; local HTTP uses `ws://`. The bundled Caddy proxy forwards upgrades automatically. For nginx, forward `Upgrade` and `Connection: upgrade`, use `proxy_http_version 1.1`, set `proxy_read_timeout` past the 25-second heartbeat (75 seconds or longer), and raise the body size limit (`client_max_body_size 48m`). Keep the public Host and Origin intact; the upgrade uses the same account or invitation cookie and access checks as the HTTP API. Board writes remain HTTP requests with disk-backed acknowledgements.

`quanta --tunnel` (or **Anywhere (internet)** in the share dialog) keeps the local
server's owner access on loopback and forwards WebSocket upgrades through the
tunnel. Remote visitors need an invitation link; folder and
single-board invitations still apply.
