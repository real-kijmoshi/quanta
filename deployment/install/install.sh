#!/usr/bin/env sh
# Install the Quanta command on macOS or Linux.
#   curl -fsSL https://github.com/real-kijmoshi/quanta/releases/latest/download/install.sh | sh
# Options (environment variables):
#   QUANTA_VERSION=1.2.3   install a specific version (default: latest release)
#   QUANTA_HOME=~/.quanta  install location
#   QUANTA_REPO=owner/name fetch releases from a fork
#   QUANTA_BIN=DIR         optional folder for a `quanta` launcher link
#   QUANTA_BASE_URL=...    fetch releases from a mirror or local directory (testing)
set -eu

REPO="${QUANTA_REPO:-real-kijmoshi/quanta}"
HOME_DIR="${QUANTA_HOME:-$HOME/.quanta}"
VERSION="${QUANTA_VERSION:-latest}"
BIN_DIR="${QUANTA_BIN:-$HOME/.local/bin}"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ -n "$HOME_DIR" ] && [ "$HOME_DIR" != "/" ] || die "invalid install location."

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *) die "Quanta supports macOS and Linux. On Windows use install.ps1." ;;
esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=x86_64 ;;
  arm64|aarch64) ARCH=aarch64 ;;
  *) die "Unsupported processor: $(uname -m)" ;;
esac
if [ "$OS" = linux ]; then TARGET="$ARCH-unknown-linux-musl"; else TARGET="$ARCH-apple-darwin"; fi
NAME="quanta-$TARGET.tar.gz"

if command -v curl >/dev/null 2>&1; then
  fetch_remote() { curl -fsSL "$1" -o "$2"; }
elif command -v wget >/dev/null 2>&1; then
  fetch_remote() { wget -q "$1" -O "$2"; }
else
  die "curl or wget is required."
fi
fetch() {
  case "$1" in
    file://*) cp "${1#file://}" "$2" ;;
    *) fetch_remote "$1" "$2" ;;
  esac
}
command -v tar >/dev/null 2>&1 || die "tar is required."

if [ -n "${QUANTA_BASE_URL:-}" ]; then
  if [ -d "$QUANTA_BASE_URL" ]; then BASE="file://$(cd "$QUANTA_BASE_URL" && pwd)"; else BASE="${QUANTA_BASE_URL%/}"; fi
elif [ "$VERSION" = "latest" ]; then
  BASE="https://github.com/$REPO/releases/latest/download"
else
  BASE="https://github.com/$REPO/releases/download/v${VERSION#v}"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM

say "Downloading Quanta ($VERSION)..."
fetch "$BASE/$NAME" "$TMP/$NAME" || die "could not download $BASE/$NAME"
fetch "$BASE/SHA256SUMS.txt" "$TMP/SHA256SUMS.txt" || die "could not download checksums"
EXPECTED="$(awk -v n="$NAME" '{ f=$2; sub(/^\*/, "", f); if (f == n) { print $1; exit } }' "$TMP/SHA256SUMS.txt" | tr 'A-F' 'a-f')"
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "$TMP/$NAME" | awk '{print $1}' | tr 'A-F' 'a-f')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL="$(shasum -a 256 "$TMP/$NAME" | awk '{print $1}' | tr 'A-F' 'a-f')"
else
  die "sha256sum or shasum is required to verify the download."
fi
[ -n "$EXPECTED" ] && [ "$EXPECTED" = "$ACTUAL" ] || die "checksum mismatch; refusing to install."

mkdir -p "$TMP/unpack"
tar -xzf "$TMP/$NAME" -C "$TMP/unpack" || die "could not unpack the download."
[ -f "$TMP/unpack/quanta" ] || die "the download did not contain the quanta program."

BIN="$HOME_DIR/bin"
mkdir -p "$BIN"
cp "$TMP/unpack/quanta" "$BIN/quanta.new"
chmod 755 "$BIN/quanta.new"
mv -f "$BIN/quanta.new" "$BIN/quanta"

# Upgrade from a Node install (0.14 and older): replace its launcher and remove only its app folder.
UPGRADE=0
for old in "$HOME_DIR/app" "$HOME_DIR/app.new" "$HOME_DIR/app.old"; do
  # Not the small file this installer leaves behind below.
  if [ -f "$old/bin/quanta.mjs" ] && ! grep -q 'Quanta is a single program now' "$old/bin/quanta.mjs"; then UPGRADE=1; rm -rf "$old"; fi
done
if [ "$UPGRADE" = 1 ]; then
  # `quanta update` in the old version still checks and starts this file after the install.
  mkdir -p "$HOME_DIR/app/bin"
  cat > "$HOME_DIR/app/bin/quanta.mjs" <<'EOF'
#!/usr/bin/env node
// Quanta is a single program now. This only passes commands from the old version on to it.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
const program = fileURLToPath(new URL("../../bin/quanta", import.meta.url));
spawn(program, process.argv.slice(2), { stdio: "inherit" })
  .on("error", error => { console.error(`quanta: ${error.message}`); process.exit(1); })
  .on("exit", code => process.exit(code ?? 1));
EOF
fi
replace_launcher() {
  link="$1"
  if [ -L "$link" ]; then
    target="$(readlink "$link")"
    case "$target" in
      "$HOME_DIR"/app/bin/quanta.mjs|*/app/bin/quanta.mjs) ln -sfn "$BIN/quanta" "$link" ;;
    esac
  elif [ -n "${QUANTA_BIN:-}" ] && [ ! -e "$link" ]; then
    mkdir -p "$(dirname "$link")"
    ln -sfn "$BIN/quanta" "$link"
  fi
}
replace_launcher "$BIN_DIR/quanta"
if [ "$BIN_DIR" != "$HOME/.local/bin" ]; then replace_launcher "$HOME/.local/bin/quanta"; fi

# Add the install folder to PATH once, for new terminal sessions.
PATH_LINE="export PATH=\"$BIN:\$PATH\""
case "${SHELL:-}" in */zsh) OWN_RC="$HOME/.zshrc" ;; *) OWN_RC="$HOME/.profile" ;; esac # zsh never reads .profile
for rc in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.zshrc"; do
  [ -e "$rc" ] || [ "$rc" = "$HOME/.profile" ] || [ "$rc" = "$OWN_RC" ] || continue
  if ! grep -Fqx "$PATH_LINE" "$rc" 2>/dev/null; then
    printf '\n# Quanta\n%s\n' "$PATH_LINE" >> "$rc"
  fi
done

if [ "$OS" = linux ]; then
  APPS_DIR="$HOME/.local/share/applications"
  mkdir -p "$APPS_DIR"
  cat > "$APPS_DIR/quanta.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Quanta
Comment=Whiteboard for maths, physics and code
Exec="$BIN/quanta"
Terminal=false
Categories=Graphics;Office;
X-Quanta=1
EOF
  chmod 644 "$APPS_DIR/quanta.desktop" 2>/dev/null || true
fi

say ""
say "Installed Quanta $("$BIN/quanta" --version) to $BIN/quanta"
say "Your boards live in $HOME_DIR/data and are kept when you update."
# The old `quanta update` sets both variables and starts the workspace itself, in the mode it had.
if [ "$UPGRADE" = 1 ] && [ -n "${QUANTA_VERSION:-}" ] && [ -n "${QUANTA_HOME:-}" ]; then QUANTA_NO_START=1; fi
if [ "${QUANTA_NO_START:-0}" != "1" ]; then
  "$BIN/quanta" --no-ui || true
elif [ "$UPGRADE" = 1 ]; then
  # A workspace from the old version cannot go on without its files.
  "$BIN/quanta" stop || true
fi
say "Start it any time with: quanta"
