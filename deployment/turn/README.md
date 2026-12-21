# TURN server for Quanta P2P

TURN relays a connection when two devices cannot reach each other directly. The data stays
encrypted between the two browsers (DTLS): the TURN server sees addresses and traffic sizes,
not boards. It does use your bandwidth, so never run it without credentials.

`compose.yaml` runs [coturn](https://github.com/coturn/coturn) with time-limited credentials
only, no TCP relaying, rate and size limits, and private, loopback, link-local and reserved
peer addresses refused. Keep the image up to date: coturn has had ways around those refusals
fixed before.

## Run it

You need a Linux host with a public IP, Docker with Compose 2.23.1 or newer, and a DNS name
pointing at the host (here `turn.example.com`).

1. Settings, in `deployment/turn/.env` (keep it private):

   ```sh
   cd deployment/turn
   umask 077
   cat > .env <<EOF
   TURN_REALM=turn.example.com
   TURN_EXTERNAL_IP=203.0.113.10
   TURN_SECRET=$(openssl rand -hex 32)
   EOF
   ```

   `TURN_EXTERNAL_IP` is the public address. If the host only has a private address (most
   cloud VMs), write `public/private`, for example `203.0.113.10/10.0.0.5`. Keep the secret
   to letters and digits.

2. A TLS certificate for that name, readable by the container's `nobody` user:

   ```sh
   mkdir certs
   sudo cp /etc/letsencrypt/live/turn.example.com/fullchain.pem certs/
   sudo cp /etc/letsencrypt/live/turn.example.com/privkey.pem certs/
   sudo chown -R 65534:65534 certs
   sudo chmod 500 certs
   sudo chmod 400 certs/privkey.pem
   ```

   Copy again and restart after each renewal.

3. Open the firewall: 3478 (UDP and TCP), 5349 (TCP), and 49152-49651 (UDP).

4. Start it and read the log:

   ```sh
   docker compose up -d
   docker compose logs coturn
   ```

   If the log says it `cannot start TLS`, the certificate files are not readable. coturn
   keeps running without TLS in that case.

A relayed peer can also send UDP to this server's own public address, which has to stay
allowed so that two relayed peers can reach each other. Block other UDP services in the
host firewall, or give TURN a host of its own.

Some office networks allow only port 443. If nothing else uses it, set
`tls-listening-port=443` and hand out `turns:turn.example.com:443?transport=tcp`.

## Give credentials to the app

A credential is a username that holds its own expiry time, and an HMAC of it made with
`TURN_SECRET`. This prints an ICE list that lasts 24 hours, and the same list for `?ice=`:

```sh
set -a; . ./.env; set +a
TURN_HOURS=24 node -e '
  const { createHmac } = require("node:crypto");
  const host = process.env.TURN_REALM;
  const username = String(Math.floor(Date.now() / 1000) + Number(process.env.TURN_HOURS) * 3600);
  const credential = createHmac("sha1", process.env.TURN_SECRET).update(username).digest("base64");
  const list = [
    { urls: `stun:${host}:3478` },
    { urls: [`turn:${host}:3478`, `turn:${host}:3478?transport=tcp`, `turns:${host}:5349?transport=tcp`], username, credential },
  ];
  console.log(JSON.stringify(list));
  console.log("?ice=" + Buffer.from(JSON.stringify(list)).toString("base64url"));
'
```

Use the first line as the content of `<meta name="quanta-ice">`, or the second in the page
address. The app uses the list it is given instead of its default STUN servers, so keep a
`stun:` entry. See [docs/P2P_NETWORK.md](../../docs/P2P_NETWORK.md).

Anyone who opens a link with `?ice=` gets the credential, and the query part of an address
reaches the web server that hosts the app, so it can end up in its logs.

## A static site cannot keep a secret

Everything a static site sends to a browser is public. Never put `TURN_SECRET` in the site.
That leaves two ways:

**A public demo credential.** Put a list with a long expiry in the meta tag. Simple, and no
new code. But anyone can copy it and use your bandwidth until it expires, and you can only
revoke it by changing `TURN_SECRET`, which revokes every credential. `user-quota` counts per
username, so everyone using that credential shares one quota. Suitable for a small demo with
an expiry of days or weeks, rebuilt as it runs out.

**The relay hands out short-lived credentials.** The signaling relay keeps the secret and
gives each browser a credential that expires in hours. Nothing lasting is public, but the
protocol does not do this yet.

### Proposed protocol change (not implemented)

For a later version of [docs/P2P_PROTOCOL.md](../../docs/P2P_PROTOCOL.md), section 2:

| direction | message |
|---|---|
| client to server | `{"type":"turn"}` |
| server to client | `{"type":"turn","iceServers":[...],"ttl":14400}` |

- The relay reads `TURN_SECRET`, `TURN_URLS` (comma separated) and `TURN_TTL` (seconds).
  The username is `<expiry>:<peerId>`, so quotas count per peer.
- Without those settings it answers `{"type":"error","code":"unavailable"}`. A relay that
  predates the message answers `bad-message`. In both cases the client keeps the list it has.
- The client asks after `welcome`, and again before an ICE restart if the `ttl` has passed.
  `joinRoom` would have to wait briefly for the answer before its first offer, and apply a
  new list with `RTCPeerConnection.setConfiguration`.
- Anyone can join a room of their own, so anyone can ask. The short lifetime, coturn's
  quotas and the relay's rate limit bound the abuse; they do not prevent it.
