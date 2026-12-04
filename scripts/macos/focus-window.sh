#!/usr/bin/env bash
# Usage: focus-window.sh <pid> [app-name]
set -euo pipefail
PID="${1:-}"
APP="${2:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ -x "$HELPER" && -n "$PID" ]]; then
  "$HELPER" focus "$PID"
elif [[ -n "$APP" ]]; then
  osascript -e "tell application \"$APP\" to activate"
fi
