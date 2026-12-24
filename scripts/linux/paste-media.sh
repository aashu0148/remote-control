#!/usr/bin/env bash
# Usage: paste-media.sh <pid> <app-name> <file-path> [window-id] [bundle-id]
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
PID="${1:?pid required}"
APP="${2:?app required}"
FILE_PATH="${3:?file path required}"
WIN_ID="${4:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if [[ ! -f "$FILE_PATH" ]]; then
  echo '{"pasted":false,"error":"Media file does not exist"}'
  exit 1
fi

CURSOR="$ROOT/native/linux/steward_cursor.py"
if ! command -v xdotool >/dev/null || ! command -v python3 >/dev/null; then
  echo '{"ok":false,"sent":false,"pasted":false,"reason":"keyboard_unavailable"}'
  exit 1
fi
"$ROOT/scripts/linux/focus-window.sh" "$PID" "$APP" "$WIN_ID"
sleep 0.2

if echo "$APP" | grep -qiE 'terminal|alacritty|kitty|konsole|xterm|wezterm|ghostty'; then
  if command -v xclip >/dev/null 2>&1 && command -v xdotool >/dev/null 2>&1; then
    printf '%s ' "$FILE_PATH" | xclip -i -selection clipboard
    sleep 0.08
    python3 "$CURSOR" key "$PID" "$WIN_ID" ctrl+shift+v
  elif command -v xdotool >/dev/null 2>&1; then
    python3 "$CURSOR" type "$PID" "$WIN_ID" "$FILE_PATH "
  fi
  echo '{"pasted":true,"mode":"terminal_path"}'
  exit 0
fi

if ! result="$(python3 "$ROOT/native/linux/steward_atspi.py" --focus-input "$PID" "$WIN_ID")"; then
  echo "$result"
  exit 4
fi

MIME="$(file --mime-type -b "$FILE_PATH" 2>/dev/null || echo 'application/octet-stream')"
if command -v xclip >/dev/null 2>&1 && command -v xdotool >/dev/null 2>&1; then
  if [[ "$MIME" == image/* ]]; then
    xclip -selection clipboard -t "$MIME" -i "$FILE_PATH"
  else
    printf 'file://%s\n' "$FILE_PATH" | xclip -selection clipboard -t text/uri-list
  fi
  sleep 0.1
  python3 "$CURSOR" key "$PID" "$WIN_ID" ctrl+v
  sleep 0.45
  echo '{"pasted":true,"mode":"xclip"}'
else
  echo '{"pasted":false,"error":"xclip and xdotool are required on Linux for media paste"}'
  exit 1
fi
