# Quanta static edition

Extract the static archive into an HTTPS site, keeping the folders together. Open `app/` once while online. Boards live in that browser on that origin. Export important work before changing hosts or clearing browser data.

For a local preview with Node 22 or newer, run these commands from the repository root.

```sh
npm ci --ignore-scripts
npm run p2p
```

For a static host, run `npm run build:site` and upload the contents of `dist/site/`. Drawing works without a server. Live sharing requires a [signaling relay](../relay/README.md). Proxy `/signal` to it over WSS or enter its WSS URL in Share. Keep a peer online while others join. Restricted networks may need [TURN](docs/P2P_NETWORK.md).

See the [sharing guide](docs/P2P.md) for invitations and backups. For server storage, Python or AI, use the [self-hosted edition](../../README.md).
