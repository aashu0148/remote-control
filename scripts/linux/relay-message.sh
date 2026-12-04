#!/usr/bin/env bash
# Usage: relay-message.sh <pid> <app-name> <message>
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
PID="${1:?pid required}"
APP="${2:?app required}"
MESSAGE="${3:?message required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

"$ROOT/scripts/linux/focus-window.sh" "$PID" "$APP"
sleep 0.2

# Focus editable chat composer via AT-SPI2 for GUI agent apps
if command -v python3 >/dev/null 2>&1; then
  if ! echo "$APP" | grep -qiE 'terminal|alacritty|kitty|konsole|xterm|wezterm|ghostty'; then
    python3 "$ROOT/native/linux/steward_atspi.py" --focus-input "$PID" >/dev/null 2>&1 || true
    sleep 0.1
  fi
fi

if command -v xclip >/dev/null 2>&1 && command -v xdotool >/dev/null 2>&1; then
  PREV="$(xclip -o -selection clipboard 2>/dev/null || true)"
  printf '%s' "$MESSAGE" | xclip -i -selection clipboard
  sleep 0.08
  if echo "$APP" | grep -qiE 'terminal|alacritty|kitty|konsole|xterm|wezterm'; then
    xdotool key --clearmodifiers ctrl+shift+v
  else
    xdotool key --clearmodifiers ctrl+v
  fi
  sleep 0.1
  xdotool key --clearmodifiers Return
  sleep 0.12
  printf '%s' "$PREV" | xclip -i -selection clipboard 2>/dev/null || true
elif command -v xdotool >/dev/null 2>&1; then
  xdotool type --clearmodifiers --delay 12 "$MESSAGE"
  xdotool key --clearmodifiers Return
fi
echo '{"sent":true}'
