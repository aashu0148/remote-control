#!/usr/bin/env bash
# Usage: relay-message.sh <pid> <app-name> <message>
set -euo pipefail
PID="${1:?pid required}"
APP="${2:?app required}"
MESSAGE="${3:?message required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

"$ROOT/scripts/macos/focus-window.sh" "$PID" "$APP"
sleep 0.2

# Locate and focus the editable chat composer via Accessibility API if non-terminal app
if [[ -x "$HELPER" ]]; then
  if ! echo "$APP" | grep -qiE 'terminal|iterm|warp|ghostty|alacritty|kitty|wezterm'; then
    "$HELPER" focus-chat-input "$PID" >/dev/null 2>&1 || true
    sleep 0.1
  fi
  "$HELPER" type "$MESSAGE" --enter
else
  PREV="$(pbpaste 2>/dev/null || true)"
  printf '%s' "$MESSAGE" | pbcopy
  sleep 0.08
  osascript -e 'tell application "System Events" to keystroke "v" using command down'
  sleep 0.1
  osascript -e 'tell application "System Events" to key code 36'
  sleep 0.12
  printf '%s' "$PREV" | pbcopy
fi
echo '{"sent":true}'
