#!/usr/bin/env bash
# Install the built program over a stand-in for the old Node version, in a temporary home.
#   bash tests/install-test.sh [path to quanta]   (default: target/debug/quanta)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROGRAM="${1:-$ROOT/target/debug/quanta}"
WORK="$(mktemp -d)"
NODE_DIR="$(dirname "$(command -v node)")"
PORT="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
Q="$WORK/.quanta"
quiet() { env -i HOME="$WORK" PATH="$NODE_DIR:/usr/bin:/bin" PORT="$PORT" QUANTA_SKIP_UPDATE=1 QUANTA_BASE_URL="$WORK/release" "$@" < /dev/null > "$WORK/output" 2>&1; }
trap 'quiet "$Q/bin/quanta" stop || true; kill "${OLD:-}" 2>/dev/null || true; rm -rf "$WORK"' EXIT
fail() { printf 'FAIL: %s\n' "$*" >&2; cat "$WORK/output" >&2; exit 1; }

mkdir -p "$WORK/release"
case "$(uname -s)" in Linux) SYSTEM=unknown-linux-musl ;; *) SYSTEM=apple-darwin ;; esac
case "$(uname -m)" in arm64|aarch64) ARCH=aarch64 ;; *) ARCH=x86_64 ;; esac
NAME="quanta-$ARCH-$SYSTEM.tar.gz"
tar -czf "$WORK/release/$NAME" -C "$(dirname "$PROGRAM")" "$(basename "$PROGRAM")"
node -e 'const[f,n]=process.argv.slice(1);console.log(require("crypto").createHash("sha256").update(require("fs").readFileSync(f)).digest("hex")+"  "+n)' "$WORK/release/$NAME" "$NAME" > "$WORK/release/SHA256SUMS.txt"

# Like 0.14: a background process with a run file, answering /health in chunks and nothing else.
start_old() {
  mkdir -p "$Q/app/bin" "$Q/data" "$WORK/.local/bin"
  echo '// the old launcher' > "$Q/app/bin/quanta.mjs"
  ln -sfn "$Q/app/bin/quanta.mjs" "$WORK/.local/bin/quanta"
  node -e 'require("http").createServer((q,s)=>{s.writeHead(200);s.write("{\"ok\":true,");s.end("\"runtimes\":{}}")}).listen(+process.argv[1],"127.0.0.1")' "$PORT" &
  OLD=$!
  printf '{"pid":%s,"port":%s,"mode":"local"}' "$OLD" "$PORT" > "$Q/run.json"
  for _ in $(seq 50); do curl -fs "http://127.0.0.1:$PORT/health" > /dev/null && return; sleep 0.1; done
  fail 'the stand-in did not start'
}
version() { curl -fs "http://127.0.0.1:$PORT/health" | node -pe 'JSON.parse(require("fs").readFileSync(0)).version'; }
WANT="$("$PROGRAM" --version)"

# Over a running old version: it is replaced, and a folder that only shares the name stays.
mkdir -p "$Q/app.old"; echo keep > "$Q/app.old/mine.txt"
start_old
quiet sh "$ROOT/deployment/install/install.sh" || fail 'install over a running old version'
[ "$(version)" = "$WANT" ] || fail 'the old version is still running'
[ -f "$Q/app.old/mine.txt" ] || fail 'removed a folder that is not ours'
quiet "$WORK/.local/bin/quanta" --version || fail 'the old launcher was not replaced'
quiet "$Q/bin/quanta" --no-open && ! grep -q Replacing "$WORK/output" || fail 'restarted the same version'

# The old `quanta update` checks and restarts through its own path afterwards.
quiet node "$Q/app/bin/quanta.mjs" --version || fail 'no way back for the old updater'
[ "$(cat "$WORK/output")" = "$WANT" ] || fail 'the old updater would see another version'
quiet "$Q/bin/quanta" stop || fail stop
start_old; kill "$OLD"; wait "$OLD" 2>/dev/null || true # the old updater stops the workspace before it installs
quiet env QUANTA_VERSION="$WANT" QUANTA_HOME="$Q" sh "$ROOT/deployment/install/install.sh" || fail 'install from the old updater'
if curl -fs "http://127.0.0.1:$PORT/health" > /dev/null; then fail 'started although the old updater does that'; fi

# Once upgraded, the same two settings are an ordinary install, which does start.
quiet env QUANTA_VERSION="$WANT" QUANTA_HOME="$Q" SHELL=/bin/zsh sh "$ROOT/deployment/install/install.sh" || fail 'install again'
[ "$(version)" = "$WANT" ] || fail 'took its own leftover for the old version'
grep -q "$Q/bin" "$WORK/.zshrc" || fail 'zsh would not find quanta'
quiet "$Q/bin/quanta" stop || fail stop

# Without starting, the old version still has to stop: its files are gone.
start_old
quiet env QUANTA_NO_START=1 sh "$ROOT/deployment/install/install.sh" || fail 'install without starting'
if curl -fs "http://127.0.0.1:$PORT/health" > /dev/null; then fail 'left the old version running without its files'; fi

quiet "$Q/bin/quanta" uninstall --yes || fail uninstall
[ ! -e "$Q/app" ] && [ ! -e "$WORK/.local/bin/quanta" ] && [ -d "$Q/data" ] && [ -f "$Q/app.old/mine.txt" ] || fail 'uninstall removed too much or too little'
echo "Install test passed."
