#!/usr/bin/env bash
# ==============================================================================
# Build "Steward Dev" and run it — one command, one isolated dev copy on this
# Mac that NEVER touches your installed release /Applications/Steward.app.
#
# Usage:
#   ./run.sh          build TypeScript + PWA + SwiftUI, sign, install & launch Steward Dev
#   ./run.sh --fast   skip npm build (Swift-only UI rebuild in ~3s) and relaunch Steward Dev
#   ./run.sh --force  restart immediately without waiting for active Steward chat runs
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

wait_for_idle_host() {
  local wait_sec="${STEWARD_RESTART_WAIT_SECONDS:-120}"
  local token_file="${STEWARD_HOME:-$HOME/.steward-dev}/.internal-token"
  local port="${STEWARD_DEV_PORT:-8444}"
  if [[ "$FORCE_RESTART" == "1" ]] || [[ "$wait_sec" -le 0 ]] || [[ ! -f "$token_file" ]]; then
    return 0
  fi
  local token
  token="$(tr -d '\r\n' < "$token_file" 2>/dev/null || true)"
  if [[ -z "$token" ]]; then
    return 0
  fi

  local deadline=$(( $(date +%s) + wait_sec ))
  local announced=0
  while true; do
    local status_json
    status_json="$(curl -fsS --max-time 2 -H "x-steward-internal-token: ${token}" "http://127.0.0.1:${port}/internal/status" 2>/dev/null || true)"
    if [[ -z "$status_json" ]]; then
      return 0
    fi
    local active_info
    active_info="$(node -e '
      try {
        const d = JSON.parse(process.argv[1]);
        const count = Number(d.activeRunCount || (Array.isArray(d.activeRuns) ? d.activeRuns.length : 0));
        const desc = Array.isArray(d.activeRuns)
          ? d.activeRuns.map((r) => `${r.channel}:${r.statusText || "running"}`).join(", ")
          : "";
        console.log(`${count}|${desc}`);
      } catch {
        console.log("0|");
      }
    ' "$status_json" 2>/dev/null || echo "0|")"
    local count="${active_info%%|*}"
    local desc="${active_info#*|}"
    if [[ "${count:-0}" -le 0 ]]; then
      if [[ "$announced" == "1" ]]; then
        echo "==> Active Steward run(s) finished; restarting now."
      fi
      return 0
    fi
    if [[ "$announced" == "0" ]]; then
      echo "==> Waiting up to ${wait_sec}s for ${count} active Steward run(s) to finish (${desc:-running}); pass --force to interrupt immediately..."
      announced=1
    fi
    if [[ "$(date +%s)" -ge "$deadline" ]]; then
      echo "==> Wait limit (${wait_sec}s) reached; stopping host gracefully (in-flight progress will be saved for recovery)."
      return 0
    fi
    sleep 2
  done
}

kill_dev() {
  pkill -TERM -f "^${INSTALLED}/Contents/MacOS/Steward\$" 2>/dev/null || true
  pkill -TERM -f "${INSTALLED}/Contents/Resources/runtime/(host|watchdog)\.mjs" 2>/dev/null || true
  pkill -TERM -f "${INSTALLED}/Contents/MacOS/steward-helper serve" 2>/dev/null || true
  for _ in $(seq 1 150); do
    if ! pgrep -f "^${INSTALLED}/Contents/MacOS/Steward\$" >/dev/null 2>&1 \
      && ! pgrep -f "${INSTALLED}/Contents/Resources/runtime/host\.mjs" >/dev/null 2>&1; then
      break
    fi
    sleep 0.1
  done
}

SKIP_NPM=0
FORCE_RESTART=0
CMD="run"
for arg in "$@"; do
  case "$arg" in
    --fast) SKIP_NPM=1 ;;
    --force|--no-wait) FORCE_RESTART=1 ;;
    stop|clean) CMD="$arg" ;;
    -h|--help) sed -n '2,19p' "$0"; exit 0 ;;
    *) echo "usage: $0 [--fast] [--force] [stop|clean]" >&2; exit 2 ;;
  esac
done

if [[ "$CMD" == "stop" ]]; then
  wait_for_idle_host
  kill_dev
  echo "Stopped ${APP_NAME}. (${RELEASE_INSTALLED} untouched.)"
  exit 0
fi

if [[ "$CMD" == "clean" ]]; then
  wait_for_idle_host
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

wait_for_idle_host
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
