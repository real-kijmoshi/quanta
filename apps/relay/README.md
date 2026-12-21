# Quanta signaling relay

Introduces the people in a peer-to-peer room to each other so their browsers can open WebRTC
connections. It forwards only encrypted connection setup, keeps rooms in memory, writes nothing
to disk and never sees a board. The wire protocol is section 2 of
[`docs/P2P_PROTOCOL.md`](https://github.com/real-kijmoshi/quanta/blob/1.0.0-beta.4/apps/web/docs/P2P_PROTOCOL.md).

- WebSocket: `/signal?room=<roomId>&peer=<peerId>`
- Health check: `GET /health` returns `{"ok":true,"rooms":0,"peers":0}`

**In production it must be served as `wss://`.** A site on HTTPS is not allowed to open a plain
`ws://` connection, and without TLS room ids travel in the clear. The relay speaks plain HTTP,
so put it behind a host or proxy that terminates TLS, as in the recipes below.

## Run it locally

Needs Node 22 or newer. From the extracted relay archive or the source tree’s `apps/relay` directory:

```sh
npm ci --omit=dev --ignore-scripts
npm start        # ws://localhost:8787/signal
```

## Configuration

| variable | default | meaning |
|---|---|---|
| `PORT` | `8787` | port to listen on |
| `HOST` | `0.0.0.0` | address to listen on |
| `SIGNAL_ORIGINS` | empty (any) | comma-separated Origin allowlist, for example `https://you.github.io` |
| `SIGNAL_MAX_ROOMS` | `10000` | rooms held at once; a new room beyond this gets HTTP 503 |

An origin is the scheme and host (and port, if unusual), without a path. With an allowlist set,
requests from other origins, or with no `Origin` header, get HTTP 403. This keeps other websites
from using your relay. It is not authentication: a program outside a browser can send any header.

Fixed limits: 16 peers a room, 64 KiB a frame, 50 messages a second per connection (burst 100).

## Deploy

Run **exactly one instance**. Rooms live in that process's memory, so two people who reach
different instances never find each other. A restart is harmless: clients reconnect.

### Docker

```sh
docker build -t quanta-signal .
docker run -d --name quanta-signal --restart unless-stopped -p 127.0.0.1:8787:8787 \
  -e SIGNAL_ORIGINS=https://you.github.io quanta-signal
```

The port is published on this machine only; put a TLS proxy in front of it.

### Any VPS behind Caddy

Point a DNS name at the server, open ports 80 and 443, run the relay with `HOST=127.0.0.1`
(or the Docker command above) and give Caddy this `Caddyfile`:

```caddy
signal.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

Caddy gets the certificate and passes WebSockets through. The app then connects to
`wss://signal.example.com/signal`. Leave proxy access logs off: the request URL names the room.

### Fly.io

```sh
cd apps/relay
fly launch --ha=false     # uses the Dockerfile; one Machine, not the default two
fly scale count 1
```

Set the allowlist under `[env]` in the generated `fly.toml`, then `fly deploy --ha=false`.

### Render

Create a Web Service from the repository with the Docker runtime, root directory `apps/relay`,
health check path `/health`, one instance, and `SIGNAL_ORIGINS` as an environment variable.
Render provides TLS and the `PORT` variable, which the relay reads.

## Test

```sh
node apps/web/tests/signal-test.mjs
```
