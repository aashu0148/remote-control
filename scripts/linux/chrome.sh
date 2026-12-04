#!/usr/bin/env bash
# Linux X11 Chrome helper (uses xdg-open / CDP port 9222 when available)
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
cmd="${1:-}"; shift || true
case "$cmd" in
  open)
    URL="${2:-$1}"
    nohup google-chrome "$URL" >/dev/null 2>&1 || nohup chromium "$URL" >/dev/null 2>&1 || nohup xdg-open "$URL" >/dev/null 2>&1 &
    echo "opened"
    ;;
  windows)
    curl -sS http://127.0.0.1:9222/json/list 2>/dev/null || wmctrl -lx | grep -i chrome || true
    ;;
  *)
    echo "Usage: chrome.sh <windows|open [window-id] <url>>" >&2; exit 2
    ;;
esac
