#!/usr/bin/env bash
# ==============================================================================
# Steward One-Command macOS Release Pipeline (Build + Sparkle + Sign + DMG/ZIP + Appcast + Publish)
#
# Usage:
#   npm run release                         # builds, signs, packages DMG+ZIP + Sparkle appcast.xml
#   bash scripts/release-macos.sh --version 1.0.1 --publish
#   bash scripts/release-macos.sh --skip-tests --notarize
#
# Flags:
#   --version <x.y.z>    Set release version (default: version in package.json)
#   --bump               Auto-increment the patch version in package.json (e.g. 1.0.0 -> 1.0.1)
#   --skip-tests         Skip vitest test run
#   --notarize           Submit to Apple Notary Service (requires NOTARY_PROFILE in Keychain)
#   --publish            Create/update GitHub Release v<version> with DMG, ZIP, and appcast.xml
# ==============================================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

VERSION=""
AUTO_BUMP=0
SKIP_TESTS=0
DO_NOTARIZE=0
DO_PUBLISH=0
SPARKLE_VERSION="${SPARKLE_VERSION:-2.7.0}"
SPARKLE_DIR="$REPO_ROOT/.build-tools/sparkle"
RELEASE_DIR="$REPO_ROOT/dist/release"
GITHUB_REPO="${GITHUB_REPO:-aashu0148/remote-control}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --bump) AUTO_BUMP=1; shift ;;
    --skip-tests) SKIP_TESTS=1; shift ;;
    --notarize) DO_NOTARIZE=1; shift ;;
    --publish) DO_PUBLISH=1; shift ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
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
echo " Log file: $LOG_FILE"
echo "=================================================================="

# [1/9] Sync package.json version if --version was bumped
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

# [2/9] Ensure Sparkle 2 framework & EdDSA signing tools are cached
log_step 2 "Ensuring Sparkle ${SPARKLE_VERSION} framework & EdDSA signing tools"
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

# Ensure Sparkle Ed25519 signing key file exists (stored chmod 600 in ~/.steward, zero Keychain password prompts)
SPARKLE_KEY_FILE="${SPARKLE_KEY_FILE:-$HOME/.steward/sparkle-ed25519.key}"
SPARKLE_PUBLIC_ED_KEY=""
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
SPARKLE_DIR="$SPARKLE_DIR" \
SPARKLE_FEED_URL="$FEED_URL" \
SPARKLE_PUBLIC_ED_KEY="$SPARKLE_PUBLIC_ED_KEY" \
  bash "$REPO_ROOT/native/macos/build-app.sh"

# Mark dist/ as never-index so Spotlight only shows the installed /Applications/Steward.app
touch "$REPO_ROOT/dist/.metadata_never_index"

# [5/9] Strict Code Signature Verification
log_step 5 "Verifying code signature & Hardened Runtime"
codesign --verify --deep --strict --verbose=2 "$REPO_ROOT/dist/Steward.app"
codesign -dv --verbose=2 "$REPO_ROOT/dist/Steward.app" 2>&1 | grep -E "Authority=|Identifier=|TeamIdentifier=|Timestamp=" || true

# [6/9] Create Sparkle ZIP & Shareable Drag-to-Applications DMG
log_step 6 "Packaging shareable DMG and Sparkle ZIP archive"
ZIP_FILE="$RELEASE_DIR/Steward-${VERSION}.zip"
DMG_FILE="$RELEASE_DIR/Steward-${VERSION}.dmg"
rm -f "$ZIP_FILE" "$DMG_FILE"

log_info "Creating Sparkle ZIP: $ZIP_FILE"
ditto -c -k --keepParent "$REPO_ROOT/dist/Steward.app" "$ZIP_FILE"

DMG_STAGE="/tmp/steward-dmg-stage-${VERSION}"
rm -rf "$DMG_STAGE"
mkdir -p "$DMG_STAGE"
ditto "$REPO_ROOT/dist/Steward.app" "$DMG_STAGE/Steward.app"
ln -s /Applications "$DMG_STAGE/Applications"
log_info "Creating drag-to-Applications DMG: $DMG_FILE"
hdiutil create -volname "Steward ${VERSION}" -srcfolder "$DMG_STAGE" -ov -format UDZO "$DMG_FILE" >/dev/null
rm -rf "$DMG_STAGE"

# Sign the DMG with Developer ID if available
SIGN_ID="${STEWARD_CODESIGN_IDENTITY:-$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Developer ID Application:/ {print $2; exit}' || true)}"
if [[ -n "$SIGN_ID" ]]; then
  codesign --force --timestamp --sign "$SIGN_ID" "$DMG_FILE"
  log_info "Signed DMG with: $SIGN_ID"
fi

# [7/9] Optional Apple Notarization & Stapling
log_step 7 "Apple Notarization check"
if [[ "$DO_NOTARIZE" == "1" ]]; then
  PROFILE="${NOTARY_PROFILE:-steward-notary}"
  log_info "Submitting $DMG_FILE to Apple Notary Service (profile: $PROFILE)..."
  xcrun notarytool submit "$DMG_FILE" --keychain-profile "$PROFILE" --wait
  xcrun stapler staple "$REPO_ROOT/dist/Steward.app"
  xcrun stapler staple "$DMG_FILE"
  # Re-zip the stapled app so Sparkle updates also carry the stapled ticket
  rm -f "$ZIP_FILE"
  ditto -c -k --keepParent "$REPO_ROOT/dist/Steward.app" "$ZIP_FILE"
  log_info "Notarized and stapled Steward.app, DMG, and ZIP!"
else
  log_info "Skipping notarization (pass --notarize once notarytool profile 'steward-notary' is stored)."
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

# [9/9] Optional GitHub Release Publishing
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
      --notes "Steward ${VERSION} — Self-contained signed macOS app with Sparkle auto-updates, Memory Guardian watchdog, and mobile PWA."
  fi
  log_info "Published release ${TAG}: https://github.com/${GITHUB_REPO}/releases/tag/${TAG}"
else
  log_info "Local release ready (pass --publish to upload DMG, ZIP, and appcast.xml to GitHub Releases)."
fi

echo ""
echo "=================================================================="
echo " Release v${VERSION} Complete!"
echo "   App:     $REPO_ROOT/dist/Steward.app"
echo "   DMG:     $DMG_FILE ($(du -sh "$DMG_FILE" | awk '{print $1}'))"
echo "   ZIP:     $ZIP_FILE ($(du -sh "$ZIP_FILE" | awk '{print $1}'))"
echo "   Appcast: $APPCAST_FILE"
echo "   Log:     $LOG_FILE"
echo "=================================================================="
