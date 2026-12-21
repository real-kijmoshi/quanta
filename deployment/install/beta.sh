#!/bin/sh
set -eu
version=1.0.0-beta.4
base=https://github.com/real-kijmoshi/quanta/releases/download/$version
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) asset=Quanta-$version-Linux-x86_64.tar.gz ;;
  Darwin-arm64|Darwin-x86_64) asset=Quanta-$version-macOS.zip ;;
  *) echo "Unsupported platform. Build from the release source." >&2; exit 1 ;;
esac
bin=${QUANTA_BIN_DIR:-"$HOME/.local/bin"}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
fetch() { curl -fsSL --proto '=https' --proto-redir '=https' "$base/$1" -o "$1"; }
fetch SHA256SUMS
fetch "$asset"
awk -v file="$asset" '$2 == file { print $1 "  " file }' SHA256SUMS > check
test -s check
if command -v sha256sum >/dev/null; then sha256sum -c check; else shasum -a 256 -c check; fi
case "$asset" in
  *.zip) unzip -q "$asset" Quanta.app/Contents/MacOS/quanta; exe=Quanta.app/Contents/MacOS/quanta ;;
  *) tar -xzf "$asset" quanta; exe=quanta ;;
esac
test "$(./"$exe" --version)" = "$version"
mkdir -p "$bin"
stage=$(mktemp "$bin/.quanta.XXXXXXXX")
trap 'rm -rf "$tmp"; rm -f "$stage"' EXIT
install -m 755 "$exe" "$stage"
mv -f "$stage" "$bin/quanta"
printf 'Quanta %s installed. Start with %s/quanta\n' "$version" "$bin"
case ":${PATH}:" in *":$bin:"*) ;; *) printf 'For this shell: export PATH="%s:$PATH"\n' "$bin";; esac
