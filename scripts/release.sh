#!/usr/bin/env bash
# Finish a MatchReady release after GitHub Actions has built the installers.
#
#   scripts/release.sh v1.0.1 "Short release notes"
#
# 1. Downloads the draft release's .dmg and Windows setup .exe
# 2. Makes the macOS update bundle (MatchReady.app.tar.gz) from the .dmg
# 3. Signs the update files with the private update key (stays on this computer)
# 4. Writes latest.json, uploads everything and publishes the release
#
# Needs: gh (logged in), node/npx, the key at ~/.matchready-keys/updater.key
set -euo pipefail

TAG="${1:?usage: scripts/release.sh vX.Y.Z \"notes\"}"
NOTES="${2:-See the release page for details.}"
VERSION="${TAG#v}"
REPO="${MR_REPO:-SyedAliAsghar-512/matchready}"
KEY="${MR_UPDATER_KEY:-$HOME/.matchready-keys/updater.key}"
[ -f "$KEY" ] || { echo "Update key not found at $KEY"; exit 1; }

WORK="$(mktemp -d)"
trap 'hdiutil detach "$WORK/mnt" >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT
echo "Working in $WORK"

gh release download "$TAG" -R "$REPO" -D "$WORK" -p 'MatchReady_*.dmg' -p 'MatchReady_*-setup.exe' -p 'MatchReady_*.msi'
DMG="$(ls "$WORK"/MatchReady_*.dmg | head -1)"
EXE="$(ls "$WORK"/MatchReady_*-setup.exe | head -1)"
MSI="$(ls "$WORK"/MatchReady_*.msi 2>/dev/null | head -1 || true)"
[ -f "$DMG" ] && [ -f "$EXE" ] || { echo "Missing .dmg or setup .exe in the draft release"; exit 1; }

# macOS update bundle: a tar.gz of the .app (same layout Tauri's updater expects)
mkdir -p "$WORK/mnt" "$WORK/mac"
hdiutil attach "$DMG" -nobrowse -readonly -mountpoint "$WORK/mnt" >/dev/null
cp -R "$WORK/mnt/MatchReady.app" "$WORK/mac/"
hdiutil detach "$WORK/mnt" >/dev/null
TARBALL="$WORK/MatchReady.app.tar.gz"
COPYFILE_DISABLE=1 tar -czf "$TARBALL" -C "$WORK/mac" MatchReady.app

sign() {
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD="" npx -y @tauri-apps/cli@2 signer sign -f "$KEY" "$1" >/dev/null
  cat "$1.sig"
}
MAC_SIG="$(sign "$TARBALL")"
WIN_SIG="$(sign "$EXE")"

BASE="https://github.com/$REPO/releases/download/$TAG"
EXE_NAME="$(basename "$EXE")"
node -e '
const [version, notes, macUrl, macSig, winUrl, winSig, out] = process.argv.slice(1);
const doc = {
  version, notes, pub_date: new Date().toISOString(),
  platforms: {
    "darwin-x86_64": { signature: macSig, url: macUrl },
    "darwin-aarch64": { signature: macSig, url: macUrl },
    "windows-x86_64": { signature: winSig, url: winUrl }
  }
};
require("fs").writeFileSync(out, JSON.stringify(doc, null, 2));
' "$VERSION" "$NOTES" "$BASE/MatchReady.app.tar.gz" "$MAC_SIG" "$BASE/$EXE_NAME" "$WIN_SIG" "$WORK/latest.json"

# Fixed-name copies: the website's direct-download buttons link to
# releases/latest/download/<these names>, so they never change between versions.
mkdir -p "$WORK/fixed"
cp "$DMG" "$WORK/fixed/MatchReady-macOS.dmg"
cp "$EXE" "$WORK/fixed/MatchReady-Windows-Setup.exe"
FIXED=("$WORK/fixed/MatchReady-macOS.dmg" "$WORK/fixed/MatchReady-Windows-Setup.exe")
if [ -n "$MSI" ] && [ -f "$MSI" ]; then cp "$MSI" "$WORK/fixed/MatchReady-Windows.msi"; FIXED+=("$WORK/fixed/MatchReady-Windows.msi"); fi

gh release upload "$TAG" -R "$REPO" --clobber "$TARBALL" "$TARBALL.sig" "$EXE.sig" "$WORK/latest.json" "${FIXED[@]}"
gh release edit "$TAG" -R "$REPO" --draft=false --latest
echo "Published $TAG. Apps check https://github.com/$REPO/releases/latest/download/latest.json for updates."
