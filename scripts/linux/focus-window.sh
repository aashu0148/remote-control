#!/usr/bin/env bash
# Usage: focus-window.sh <pid> [app-name] [window-id]
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
PID="${1:-}"
APP="${2:-}"
WIN_ID="${3:-}"

if [[ "$WIN_ID" =~ ^x11-(0x[0-9a-fA-F]+)$ ]]; then
  xdotool windowactivate --sync "${BASH_REMATCH[1]}" 2>/dev/null || wmctrl -i -a "${BASH_REMATCH[1]}"
elif [[ -n "$PID" ]]; then
  WID="$(xdotool search --pid "$PID" 2>/dev/null | head -n1 || true)"
  if [[ -n "$WID" ]]; then
    xdotool windowactivate --sync "$WID"
  fi
elif [[ -n "$APP" ]]; then
  wmctrl -a "$APP" 2>/dev/null || true
fi
