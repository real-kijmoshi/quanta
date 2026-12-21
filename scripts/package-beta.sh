#!/usr/bin/env bash
# Package a native build without touching the user's existing installation.
set -euo pipefail
version=$(node -p "require('./package.json').version")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$ ]]
os=${RUNNER_OS:-$(uname -s)}
arch=${RUNNER_ARCH:-$(uname -m)}
bin=${1:-target/release/quanta}
if [[ "$os" == Windows ]]; then bin+=.exe; fi
test "$("$bin" --version | tr -d '\r')" = "$version"
mkdir -p dist
dest="$PWD/dist/Quanta-$version-$os-$arch"
case "$os" in
  macOS|Darwin)
    app=$(mktemp -d)/Quanta.app
    mkdir -p "$app/Contents/MacOS"
    cp "$bin" "$app/Contents/MacOS/quanta"
    cat > "$app/Contents/Info.plist" <<PLIST
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>quanta</string>
<key>CFBundleName</key><string>Quanta</string>
<key>CFBundleIdentifier</key><string>io.github.real-kijmoshi.quanta</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${version%-*}</string>
<key>CFBundleVersion</key><string>${version%-*}</string>
</dict></plist>
PLIST
    plutil -lint "$app/Contents/Info.plist"
    codesign --force --sign - "$app"
    ditto -c -k --keepParent "$app" "$dest.zip"
    ;;
  Windows)
    powershell.exe -NoProfile -Command "Compress-Archive -Path 'target/release/quanta.exe','LICENSE' -DestinationPath 'dist/Quanta-$version-Windows-$arch.zip' -Force"
    ;;
  Linux)
    tar -czf "$dest.tar.gz" LICENSE -C "$(dirname "$bin")" quanta
    ;;
  *) exit 1 ;;
esac
