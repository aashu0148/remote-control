#!/usr/bin/env bash
# ==============================================================================
# Build "Steward Dev" and run it — one command, one isolated dev copy on this
# Mac that NEVER touches your installed release /Applications/Steward.app.
#
# Usage:
#   ./run.sh          build TypeScript + PWA + SwiftUI, sign, install & launch Steward Dev
#   ./run.sh --fast   skip npm build (Swift-only UI rebuild in ~3s) and relaunch Steward Dev
#   ./run.sh stop     stop Steward Dev (leaves /Applications/Steward.app untouched)
#   ./run.sh clean    wipe dev build artifacts & /Applications/Steward Dev.app (spares release)
#
# Isolation guarantees:
#   - Separate bundle ID: com.steward.app.dev (own TCC entries, own Spotlight entry, own DEV badge)
#   - Separate data dir:  ~/.steward-dev
#   - Separate port:      127.0.0.1:8444 (release uses 8443)
#   - Signed with your Apple Developer ID so Accessibility/Screen Recording permissions persist
#     across every rebuild without breaking TCC!
# ==============================================================================
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$REPO_ROOT"

APP_NAME="Steward Dev"
BUNDLE_ID="com.steward.app.dev"
INSTALLED="/Applications/${APP_NAME}.app"
RELEASE_INSTALLED="/Applications/Steward.app"
DEV_BUILD_DIR="$REPO_ROOT/dist/dev.noindex"
DEV_APP_OUT="$DEV_BUILD_DIR/Steward Dev.app"
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister

unregister_ghosts() {
  "$LSREGISTER" -dump 2>/dev/null \
    | grep -oE '/[^ ]*Steward( Dev)?\.app' \
    | sort -u \
    | grep -v "^${INSTALLED}\$" \
    | grep -v "^${RELEASE_INSTALLED}\$" \
    | while read -r ghost; do
        "$LSREGISTER" -u "$ghost" 2>/dev/null || true
      done || true
  return 0
}

kill_dev() {
  pkill -f "^${INSTALLED}/Contents/MacOS/Steward\$" 2>/dev/null || true
  pkill -f "^/opt/homebrew/bin/node ${INSTALLED}/Contents/Resources/runtime/" 2>/dev/null || true
  for _ in $(seq 1 30); do
    pgrep -f "^${INSTALLED}/Contents/MacOS/Steward\$" >/dev/null 2>&1 || break
    sleep 0.1
  done
}

SKIP_NPM=0
CMD="run"
for arg in "$@"; do
  case "$arg" in
    --fast) SKIP_NPM=1 ;;
    stop|clean) CMD="$arg" ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "usage: $0 [--fast|stop|clean]" >&2; exit 2 ;;
  esac
done

if [[ "$CMD" == "stop" ]]; then
  kill_dev
  echo "Stopped ${APP_NAME}. (${RELEASE_INSTALLED} untouched.)"
  exit 0
fi

if [[ "$CMD" == "clean" ]]; then
  kill_dev
  rm -rf "$DEV_BUILD_DIR"
  if [[ -e "$INSTALLED" ]]; then
    rm -rf "$INSTALLED"
    echo "Removed $INSTALLED"
  fi
  unregister_ghosts
  echo "Clean. ${RELEASE_INSTALLED} is untouched."
  exit 0
fi

mkdir -p "$DEV_BUILD_DIR"
touch "$REPO_ROOT/dist/.metadata_never_index" "$DEV_BUILD_DIR/.metadata_never_index"

echo "==> Building ${APP_NAME} (${BUNDLE_ID})..."
STEWARD_APP_NAME="$APP_NAME" \
STEWARD_BUNDLE_ID="$BUNDLE_ID" \
STEWARD_APP_OUT="$DEV_APP_OUT" \
EMBED_SPARKLE=0 \
SKIP_NPM_BUILD="$SKIP_NPM" \
  bash "$REPO_ROOT/native/macos/build-app.sh"

kill_dev

if [[ "$INSTALLED" == "$RELEASE_INSTALLED" ]]; then
  echo "error: refusing to overwrite ${RELEASE_INSTALLED}" >&2
  exit 1
fi

echo "==> Installing to ${INSTALLED}"
rm -rf "$INSTALLED"
/usr/bin/ditto "$DEV_APP_OUT" "$INSTALLED"
unregister_ghosts

echo "==> Launching ${APP_NAME}"
open "$INSTALLED"

echo ""
echo "Running: ${INSTALLED} (port 8444, data in ~/.steward-dev)"
if [[ -e "$RELEASE_INSTALLED" ]]; then
  echo "Release app at ${RELEASE_INSTALLED} (port 8443, ~/.steward) is untouched."
fi
echo "Stop with: ./run.sh stop    Fast UI rebuild: ./run.sh --fast"
