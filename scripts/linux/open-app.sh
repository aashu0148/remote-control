#!/usr/bin/env bash
# Usage: open-app.sh <app-name> [folder-or-path]
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
APP="${1:?app required}"
TARGET="${2:-}"

BIN="$(echo "$APP" | tr '[:upper:]' '[:lower:]' | tr ' ' '-')"
if [[ -n "$TARGET" ]]; then
  EXPANDED="${TARGET/#\~/$HOME}"
  mkdir -p "$EXPANDED" 2>/dev/null || true
  if command -v "$BIN" >/dev/null 2>&1; then
    nohup "$BIN" "$EXPANDED" >/dev/null 2>&1 &
  else
    nohup xdg-open "$EXPANDED" >/dev/null 2>&1 &
  fi
else
  if command -v "$BIN" >/dev/null 2>&1; then
    nohup "$BIN" >/dev/null 2>&1 &
  else
    nohup gtk-launch "$BIN" >/dev/null 2>&1 &
  fi
fi
echo '{"opened":true}'
