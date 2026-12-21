#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p "require('./package.json').version")
test "$version" = "$(node -p "require('./static/package.json').version")"
export QUANTA_P2P_TEST=0
npm --prefix static run build:site
mkdir -p dist
tar -czf "dist/Quanta-$version-static.tar.gz" -C static/dist/site . -C ../../ LICENSE
tar -czf "dist/Quanta-$version-relay.tar.gz" -C static signal docs/P2P_PROTOCOL.md LICENSE package.json package-lock.json tests/signal-test.mjs
