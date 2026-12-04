#!/usr/bin/env bash
# ==============================================================================
# Steward One-Command macOS Release Pipeline
# (Bump + Build + Sparkle 2 + Developer ID Sign + Apple Notarize & Staple + ULMO DMG/ZIP + Appcast + Publish + Install)
#
# Usage:
#   npm run release                                          # builds, signs, notarizes & staples DMG+ZIP + appcast.xml
#   bash scripts/release-macos.sh --bump --publish --install # bumps patch version, releases, publishes & installs DMG
#   bash scripts/release-macos.sh --version 1.1.0 --publish
#   bash scripts/release-macos.sh --no-notarize --skip-tests
#
# Defaults:
#   DEVELOPER_ID   = Developer ID Application: Anshul . (XU2ACNS4J6)
#   NOTARY_PROFILE = diurnal (Keychain notarytool profile)
#
# Flags:
#   --version <x.y.z>    Set release version (default: version in package.json)
#   --bump               Auto-increment the patch version in package.json (e.g. 1.0.1 -> 1.0.2)
#   --skip-tests         Skip vitest test run
#   --no-notarize        Skip Apple notarization & stapling (on by default)
#   --publish            Create/update GitHub Release v<version> with DMG, ZIP, and appcast.xml
#   --install            Install the newly built DMG into /Applications/Steward.app and launch it
# ==============================================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

VERSION=""
AUTO_BUMP=0
SKIP_TESTS=0
DO_NOTARIZE=1
DO_PUBLISH=0
DO_INSTALL=0
SPARKLE_VERSION="${SPARKLE_VERSION:-2.7.0}"
SPARKLE_DIR="$REPO_ROOT/.build-tools/sparkle"
RELEASE_DIR="$REPO_ROOT/dist/release"
GITHUB_REPO="${GITHUB_REPO:-aashu0148/remote-control}"
DEVELOPER_ID="${STEWARD_CODESIGN_IDENTITY:-${DEVELOPER_ID:-Developer ID Application: Anshul . (XU2ACNS4J6)}}"
NOTARY_PROFILE="${NOTARY_PROFILE:-diurnal}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --bump) AUTO_BUMP=1; shift ;;
    --skip-tests) SKIP_TESTS=1; shift ;;
    --notarize) DO_NOTARIZE=1; shift ;;
    --no-notarize) DO_NOTARIZE=0; shift ;;
    --publish) DO_PUBLISH=1; shift ;;
    --install) DO_INSTALL=1; shift ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$VERSION" ]]; then
  if [[ "$AUTO_BUMP" == "1" ]]; then
    VERSION="$(node -e 'const [a,b,c] = require("./package.json").version.split(".").map(Number); console.log(`${a}.${b}.${(c||0)+1}`)')"
  else
    VERSION="$(node -e 'console.log(require("./package.json").version)')"
  fi
fi
BUILD_NUMBER="$(date +%Y%m%d%H%M)"

mkdir -p "$RELEASE_DIR" "$SPARKLE_DIR"
LOG_FILE="$RELEASE_DIR/release-${VERSION}.log"
exec > >(tee -a "$LOG_FILE") 2>&1

TOTAL_STEPS=9
log_step() {
  local idx="$1"; shift
  printf '\n[%s] [%d/%d] %s\n' "$(date '+%H:%M:%S')" "$idx" "$TOTAL_STEPS" "$*"
}
log_info() {
  printf '  [%s] %s\n' "$(date '+%H:%M:%S')" "$*"
}

echo "=================================================================="
echo " Steward macOS Release Pipeline · v${VERSION} (build ${BUILD_NUMBER})"
echo " Signing:  $DEVELOPER_ID"
echo " Notarize: $([[ "$DO_NOTARIZE" == "1" ]] && echo "ON (profile: $NOTARY_PROFILE)" || echo "OFF")"
echo " Log file: $LOG_FILE"
echo "=================================================================="

# Preflight publish credentials up front (before spending time building & notarizing)
if [[ "$DO_PUBLISH" == "1" ]]; then
  command -v gh >/dev/null || { echo "error: gh CLI not installed" >&2; exit 1; }
  gh auth status >/dev/null 2>&1 || { echo "error: gh CLI not authenticated (run gh auth login)" >&2; exit 1; }
fi

# [1/9] Sync package.json version if --version / --bump changed it
log_step 1 "Preparing version v${VERSION} (build ${BUILD_NUMBER})"
CURRENT_PKG_VER="$(node -e 'console.log(require("./package.json").version)')"
if [[ "$CURRENT_PKG_VER" != "$VERSION" ]]; then
  node -e '
    const fs = require("node:fs");
    const p = JSON.parse(fs.readFileSync("package.json", "utf8"));
    p.version = process.argv[1];
    fs.writeFileSync("package.json", JSON.stringify(p, null, 2) + "\n");
  ' "$VERSION"
  log_info "Updated package.json version: ${CURRENT_PKG_VER} -> ${VERSION}"
else
  log_info "Using package.json version: ${VERSION}"
fi

# [2/9] Ensure Sparkle 2 framework & zero-prompt Ed25519 signing key file
log_step 2 "Ensuring Sparkle ${SPARKLE_VERSION} framework & zero-prompt Ed25519 key"
if [[ ! -d "$SPARKLE_DIR/Sparkle.framework" ]] || [[ ! -x "$SPARKLE_DIR/bin/sign_update" ]]; then
  SPARKLE_URL="https://github.com/sparkle-project/Sparkle/releases/download/${SPARKLE_VERSION}/Sparkle-${SPARKLE_VERSION}.tar.xz"
  TAR_PATH="/tmp/Sparkle-${SPARKLE_VERSION}.tar.xz"
  log_info "Downloading ${SPARKLE_URL}..."
  curl -fL --progress-bar "$SPARKLE_URL" -o "$TAR_PATH"
  rm -rf "$SPARKLE_DIR"
  mkdir -p "$SPARKLE_DIR"
  tar -xf "$TAR_PATH" -C "$SPARKLE_DIR"
  rm -f "$TAR_PATH"
  log_info "Cached Sparkle ${SPARKLE_VERSION} in ${SPARKLE_DIR}"
else
  log_info "Using cached Sparkle in ${SPARKLE_DIR}"
fi

SPARKLE_KEY_FILE="${SPARKLE_KEY_FILE:-$HOME/.steward/sparkle-ed25519.key}"
mkdir -p "$(dirname "$SPARKLE_KEY_FILE")"
SPARKLE_PUBLIC_ED_KEY="$(node -e '
  const crypto = require("node:crypto");
  const fs = require("node:fs");
  const keyFile = process.argv[1];
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  let seed;
  if (fs.existsSync(keyFile)) {
    const raw = fs.readFileSync(keyFile, "utf8").trim();
    seed = Buffer.from(raw, "base64");
    if (seed.length !== 32) {
      throw new Error("Expected 32-byte Ed25519 seed in " + keyFile);
    }
  } else {
    const { privateKey } = crypto.generateKeyPairSync("ed25519");
    const privDer = privateKey.export({ format: "der", type: "pkcs8" });
    seed = privDer.subarray(privDer.length - 32);
    fs.writeFileSync(keyFile, seed.toString("base64") + "\n", { mode: 0o600 });
    fs.chmodSync(keyFile, 0o600);
  }
  const privKeyObj = crypto.createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, seed]),
    format: "der",
    type: "pkcs8",
  });
  const pubDer = crypto.createPublicKey(privKeyObj).export({ format: "der", type: "spki" });
  console.log(pubDer.subarray(pubDer.length - 32).toString("base64"));
' "$SPARKLE_KEY_FILE")"
log_info "Sparkle Ed25519 key ready at ${SPARKLE_KEY_FILE} (pub: ${SPARKLE_PUBLIC_ED_KEY:0:14}…, zero Keychain prompts)"

# [3/9] Typecheck & Automated Tests
log_step 3 "Running TypeScript build, typecheck & automated test suite"
npm run build:shared
npm run typecheck
if [[ "$SKIP_TESTS" == "0" ]]; then
  npm test
  log_info "All tests passed."
else
  log_info "Tests skipped (--skip-tests)."
fi

# [4/9] Build self-contained Steward.app with embedded Sparkle.framework & Developer ID signature
log_step 4 "Building & Developer-ID signing self-contained Steward.app"
FEED_URL="https://github.com/${GITHUB_REPO}/releases/latest/download/appcast.xml"
STEWARD_VERSION="$VERSION" \
STEWARD_BUILD_NUMBER="$BUILD_NUMBER" \
STEWARD_CODESIGN_IDENTITY="$DEVELOPER_ID" \
SPARKLE_DIR="$SPARKLE_DIR" \
SPARKLE_FEED_URL="$FEED_URL" \
SPARKLE_PUBLIC_ED_KEY="$SPARKLE_PUBLIC_ED_KEY" \
  bash "$REPO_ROOT/native/macos/build-app.sh"

# Mark dist/ as never-index so Spotlight only shows /Applications/Steward.app
touch "$REPO_ROOT/dist/.metadata_never_index"

# [5/9] Strict Code Signature Verification
log_step 5 "Verifying code signature & Hardened Runtime"
codesign --verify --deep --strict --verbose=2 "$REPO_ROOT/dist/Steward.app"
codesign -dv --verbose=2 "$REPO_ROOT/dist/Steward.app" 2>&1 | grep -E "Authority=|Identifier=|TeamIdentifier=|Timestamp=" || true

# [6/9] Create Sparkle ZIP & Notarize/Staple Steward.app
log_step 6 "Packaging Sparkle ZIP & Apple Notarization for Steward.app"
ZIP_FILE="$RELEASE_DIR/Steward-${VERSION}.zip"
DMG_FILE="$RELEASE_DIR/Steward-${VERSION}.dmg"
rm -f "$ZIP_FILE" "$DMG_FILE"

log_info "Creating Sparkle ZIP: $ZIP_FILE"
/usr/bin/ditto -c -k --keepParent --sequesterRsrc "$REPO_ROOT/dist/Steward.app" "$ZIP_FILE"

if [[ "$DO_NOTARIZE" == "1" ]]; then
  log_info "Submitting Steward.app ZIP to Apple Notary Service (profile: $NOTARY_PROFILE)..."
  xcrun notarytool submit "$ZIP_FILE" --keychain-profile "$NOTARY_PROFILE" --wait
  log_info "Stapling notarization ticket to Steward.app..."
  xcrun stapler staple "$REPO_ROOT/dist/Steward.app"
  xcrun stapler validate "$REPO_ROOT/dist/Steward.app"
  spctl --assess --type execute --verbose=2 "$REPO_ROOT/dist/Steward.app"
  # Re-zip the stapled .app so Sparkle updates also carry the stapled ticket
  rm -f "$ZIP_FILE"
  /usr/bin/ditto -c -k --keepParent --sequesterRsrc "$REPO_ROOT/dist/Steward.app" "$ZIP_FILE"
  log_info "Notarized, stapled, and Gatekeeper-verified Steward.app!"
else
  log_info "Skipping notarization (--no-notarize)."
fi

# [7/9] Build ULMO APFS DMG, Sign, Notarize & Staple DMG
log_step 7 "Creating signed drag-to-Applications DMG (APFS + ULMO)"
DMG_STAGE="/tmp/steward-dmg-stage-${VERSION}"
rm -rf "$DMG_STAGE"
mkdir -p "$DMG_STAGE"
/usr/bin/ditto "$REPO_ROOT/dist/Steward.app" "$DMG_STAGE/Steward.app"
ln -s /Applications "$DMG_STAGE/Applications"
hdiutil create -volname "Steward ${VERSION}" -srcfolder "$DMG_STAGE" -ov -fs APFS -format ULMO "$DMG_FILE" >/dev/null
rm -rf "$DMG_STAGE"

codesign --force --timestamp --sign "$DEVELOPER_ID" "$DMG_FILE"
log_info "Signed DMG with: $DEVELOPER_ID"

if [[ "$DO_NOTARIZE" == "1" ]]; then
  log_info "Submitting DMG to Apple Notary Service (profile: $NOTARY_PROFILE)..."
  xcrun notarytool submit "$DMG_FILE" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$DMG_FILE"
  xcrun stapler validate "$DMG_FILE"
  log_info "Notarized and stapled DMG!"
fi

# [8/9] Sign Sparkle update archive & generate appcast.xml
log_step 8 "Generating Sparkle EdDSA signature & appcast.xml"
ED_SIG=""
ZIP_LEN="$(stat -f%z "$ZIP_FILE")"
if [[ -x "$SPARKLE_DIR/bin/sign_update" ]]; then
  SIGN_OUT="$("$SPARKLE_DIR/bin/sign_update" --ed-key-file "$SPARKLE_KEY_FILE" "$ZIP_FILE" 2>/dev/null || true)"
  ED_SIG="$(echo "$SIGN_OUT" | sed -n 's/.*sparkle:edSignature="\([^"]*\)".*/\1/p')"
  if [[ -n "$ED_SIG" ]]; then
    log_info "Sparkle EdDSA signature generated (${ED_SIG:0:18}…)"
  else
    log_info "Warning: Sparkle EdDSA signature not generated."
  fi
fi

PUB_DATE="$(LC_ALL=C date -u '+%a, %d %b %Y %H:%M:%S +0000')"
DOWNLOAD_URL="https://github.com/${GITHUB_REPO}/releases/download/v${VERSION}/Steward-${VERSION}.zip"
APPCAST_FILE="$RELEASE_DIR/appcast.xml"

SIG_ATTR=""
if [[ -n "$ED_SIG" ]]; then
  SIG_ATTR="sparkle:edSignature=\"${ED_SIG}\""
fi

cat > "$APPCAST_FILE" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Steward Updates</title>
    <link>https://github.com/${GITHUB_REPO}/releases</link>
    <description>Automatic updates for Steward macOS Host App</description>
    <language>en</language>
    <item>
      <title>Steward ${VERSION}</title>
      <pubDate>${PUB_DATE}</pubDate>
      <sparkle:version>${BUILD_NUMBER}</sparkle:version>
      <sparkle:shortVersionString>${VERSION}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>14.0</sparkle:minimumSystemVersion>
      <enclosure
        url="${DOWNLOAD_URL}"
        length="${ZIP_LEN}"
        type="application/octet-stream"
        ${SIG_ATTR}
      />
    </item>
  </channel>
</rss>
EOF
log_info "Wrote Sparkle appcast: $APPCAST_FILE"

# [9/9] Optional GitHub Release Publishing & Local DMG Install
log_step 9 "Finalizing release artifacts"
if [[ "$DO_PUBLISH" == "1" ]]; then
  TAG="v${VERSION}"
  log_info "Publishing GitHub Release ${TAG} to ${GITHUB_REPO}..."
  if gh release view "$TAG" --repo "$GITHUB_REPO" >/dev/null 2>&1; then
    gh release upload "$TAG" "$DMG_FILE" "$ZIP_FILE" "$APPCAST_FILE" --clobber --repo "$GITHUB_REPO"
  else
    gh release create "$TAG" "$DMG_FILE" "$ZIP_FILE" "$APPCAST_FILE" \
      --repo "$GITHUB_REPO" \
      --title "Steward ${VERSION}" \
      --notes "Steward ${VERSION} — Signed & notarized self-contained macOS app with Sparkle auto-updates, Memory Guardian watchdog, and mobile PWA."
  fi
  log_info "Published release ${TAG}: https://github.com/${GITHUB_REPO}/releases/tag/${TAG}"
else
  log_info "Local release ready (pass --publish to upload DMG, ZIP, and appcast.xml to GitHub Releases)."
fi

if [[ "$DO_INSTALL" == "1" ]]; then
  log_info "Installing $DMG_FILE into /Applications/Steward.app..."
  pkill -f "^/Applications/Steward\.app/Contents/MacOS/Steward$" 2>/dev/null || true
  sleep 0.4
  MNT_DIR="/tmp/steward-dmg-install-${VERSION}"
  rm -rf "$MNT_DIR" && mkdir -p "$MNT_DIR"
  hdiutil attach -nobrowse -readonly -quiet -mountpoint "$MNT_DIR" "$DMG_FILE"
  rm -rf /Applications/Steward.app
  /usr/bin/ditto "$MNT_DIR/Steward.app" /Applications/Steward.app
  hdiutil detach -quiet "$MNT_DIR" || true
  rmdir "$MNT_DIR" 2>/dev/null || true
  open /Applications/Steward.app
  log_info "Installed and launched /Applications/Steward.app!"
fi

echo ""
echo "=================================================================="
echo " Release v${VERSION} Complete!"
echo "   App:     $REPO_ROOT/dist/Steward.app"
echo "   DMG:     $DMG_FILE ($(du -sh "$DMG_FILE" | awk '{print $1}'))"
echo "   ZIP:     $ZIP_FILE ($(du -sh "$ZIP_FILE" | awk '{print $1}'))"
echo "   Appcast: $APPCAST_FILE"
echo "   SHA256:  $(shasum -a 256 "$DMG_FILE" | cut -d' ' -f1)"
echo "   Log:     $LOG_FILE"
echo "=================================================================="
