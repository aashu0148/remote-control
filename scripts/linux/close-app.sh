#!/usr/bin/env bash
# Usage: close-app.sh <app-name> [pid]
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
APP="${1:-}"
PID="${2:-}"
if [[ -n "$PID" ]]; then
  kill -TERM "$PID" 2>/dev/null || true
elif [[ -n "$APP" ]]; then
  wmctrl -c "$APP" 2>/dev/null || pkill -TERM -i "$APP" 2>/dev/null || true
fi
echo '{"closed":true}'
