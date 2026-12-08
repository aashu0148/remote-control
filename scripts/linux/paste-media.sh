#!/usr/bin/env bash
# Usage: paste-media.sh <pid> <app-name> <file-path> [window-id] [bundle-id]
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
PID="${1:?pid required}"
APP="${2:?app required}"
FILE_PATH="${3:?file path required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if [[ ! -f "$FILE_PATH" ]]; then
  echo '{"pasted":false,"error":"Media file does not exist"}'
  exit 1
fi

"$ROOT/scripts/linux/focus-window.sh" "$PID" "$APP"
sleep 0.2

if echo "$APP" | grep -qiE 'terminal|alacritty|kitty|konsole|xterm|wezterm|ghostty'; then
  if command -v xclip >/dev/null 2>&1 && command -v xdotool >/dev/null 2>&1; then
    printf '%s ' "$FILE_PATH" | xclip -i -selection clipboard
    sleep 0.08
    xdotool key --clearmodifiers ctrl+shift+v
  elif command -v xdotool >/dev/null 2>&1; then
    xdotool type --clearmodifiers --delay 10 "$FILE_PATH "
  fi
  echo '{"pasted":true,"mode":"terminal_path"}'
  exit 0
fi

if command -v python3 >/dev/null 2>&1; then
  python3 "$ROOT/native/linux/steward_atspi.py" --focus-input "$PID" >/dev/null 2>&1 || true
  sleep 0.1
fi

MIME="$(file --mime-type -b "$FILE_PATH" 2>/dev/null || echo 'application/octet-stream')"
if command -v xclip >/dev/null 2>&1 && command -v xdotool >/dev/null 2>&1; then
  if [[ "$MIME" == image/* ]]; then
    xclip -selection clipboard -t "$MIME" -i "$FILE_PATH"
  else
    printf 'file://%s\n' "$FILE_PATH" | xclip -selection clipboard -t text/uri-list
  fi
  sleep 0.1
  xdotool key --clearmodifiers ctrl+v
  sleep 0.45
  echo '{"pasted":true,"mode":"xclip"}'
else
  echo '{"pasted":false,"error":"xclip and xdotool are required on Linux for media paste"}'
  exit 1
fi
