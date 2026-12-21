#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p "require('./package.json').version")
test "$version" = "$(node -p "require('./apps/relay/package.json').version")"
QUANTA_P2P_TEST=0 npm run build:site
tar -czf "dist/Quanta-$version-static.tar.gz" LICENSE -C dist/site .
tar -czf "dist/Quanta-$version-relay.tar.gz" LICENSE -C apps/relay server.mjs Dockerfile README.md package.json package-lock.json
