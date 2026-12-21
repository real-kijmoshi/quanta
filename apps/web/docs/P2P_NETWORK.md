# How Quanta P2P connects

Boards travel straight between browsers over WebRTC. Three kinds of server can help them
find each other:

| server | what it does | sees board content? |
|---|---|---|
| **Signaling relay** | Introduces the people in a room and passes their encrypted connection details | No |
| **STUN** | Tells a browser which public address it has | No |
| **TURN** | Forwards the traffic when no direct path works | No: it forwards encrypted data |

1. Both browsers join the same room on the relay.
2. Each collects its possible addresses (ICE candidates): local ones, its public one from
   STUN, and one on the TURN server if there is one.
3. They swap these through the relay and use the first good path, preferring a direct one.

These servers do see IP addresses. Quanta uses public STUN servers by default and **no TURN
server**, so some pairs of networks will not connect until you add one.

## Why some networks fail

- **Symmetric NAT** (common on mobile data and office networks): the router uses a different
  public port for every destination, so the address STUN reports is no use to the other side.
  Only TURN is reliable here.
- **UDP blocked**: STUN and direct connections need UDP. TURN over TCP or TLS still works.
- **Corporate proxies and strict firewalls**: only web traffic on port 443 gets out, or TLS
  is inspected. A `turns:` server on 443 usually gets through; some networks block it all.
- **The relay is unreachable**: a blocked WebSocket stops everything before it starts. The
  app then shows that it is offline.
- **Guest Wi-Fi** often stops devices on it from talking to each other, even side by side.

## Diagnosing

In the browser's developer console, on the app page:

```js
const net = await import("./src/p2p-config.js");
net.relayUrl();                                   // the relay in use
await net.probeConnectivity(net.iceServers());    // { kind: "..." }
```

A value saved inside the app is not included in these two calls; `?signal=`, `?ice=` and the
page's meta tags are.

| `kind` | meaning | what to do |
|---|---|---|
| `relay` | TURN answered. Connecting should work almost everywhere | If it still fails, check the relay and the other person's probe |
| `srflx` | STUN answered. Direct connections work with many networks, not with symmetric NAT | If a particular person cannot connect, add TURN |
| `host` | Only local addresses: UDP to STUN is blocked, or no STUN server is set | Works on the same network at best. Add TURN over TCP or TLS |
| `none` | No addresses at all: WebRTC is disabled or blocked | Check browser settings, privacy extensions and VPN |

The probe tests one side only, so run it on both devices. It reports the best result found:
`relay` does not say whether STUN also worked.

## Using your own servers

### Relay

The relay address is the first usable one of:

1. `?signal=wss://relay.example.com/signal` in the page address
2. the address saved in the app's sharing settings
3. `<meta name="quanta-signal" content="wss://relay.example.com/signal">`
4. `wss://<the site's own host>/signal`

It must start with `wss://`. Plain `ws://` is only for pages that are not on `https://`, or
are served from your own machine.

### STUN and TURN

A JSON list in the browser's
[`RTCIceServer`](https://developer.mozilla.org/docs/Web/API/RTCPeerConnection/RTCPeerConnection#iceservers)
form, taken from the first of:

1. `?ice=` in the page address: the JSON, base64url encoded
2. a list saved by the app
3. `<meta name="quanta-ice" content='[{"urls":"stun:stun.example.com:3478"}]'>`
4. the defaults: Cloudflare's and Google's public STUN servers

The list replaces the defaults, so include a STUN entry next to TURN. TURN entries need
`username` and `credential`. If anything in a list is wrong, the whole list is ignored and
the next source is used. `[]` means no servers at all: the local network only.

Making a `?ice=` value:

```sh
node -e 'console.log(Buffer.from(JSON.stringify([{ urls: "stun:stun.example.com:3478" }])).toString("base64url"))'
```

A link with `?signal=` or `?ice=` changes which servers see your IP address, so only follow
such links from people you trust. To run your own TURN server, and to see why its secret must
not go into the site, read [deployment/turn/README.md](../../../deployment/turn/README.md).
