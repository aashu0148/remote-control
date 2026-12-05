#!/usr/bin/env bash
# Usage: relay-message.sh <pid> <app-name> <message> [window-id] [bundle-id]
set -euo pipefail
PID="${1:?pid required}"
APP="${2:?app required}"
MESSAGE="${3:?message required}"
WIN_ID="${4:-}"
BUNDLE_ID="${5:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if ! "$ROOT/scripts/macos/focus-window.sh" "$PID" "$APP" "$WIN_ID" "$BUNDLE_ID" >/dev/null 2>&1; then
  echo '{"sent":false,"error":"Failed to focus target window before sending message"}'
  exit 1
fi
sleep 0.18

# Locate and focus the editable chat composer via Accessibility API if non-terminal app
if [[ -x "$HELPER" ]]; then
  if ! echo "$APP" | grep -qiE 'terminal|iterm|warp|ghostty|alacritty|kitty|wezterm'; then
    "$HELPER" focus-chat-input "$PID" "$WIN_ID" >/dev/null 2>&1 || true
    sleep 0.12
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
