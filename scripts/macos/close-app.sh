#!/usr/bin/env bash
# Usage: close-app.sh <app-name> [pid]
set -euo pipefail
APP="${1:-}"
PID="${2:-}"
if [[ -n "$APP" ]]; then
  osascript -e "tell application \"$APP\" to quit" 2>/dev/null || true
elif [[ -n "$PID" ]]; then
  kill -TERM "$PID" 2>/dev/null || true
fi
echo '{"closed":true}'
