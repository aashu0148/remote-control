#!/usr/bin/env bash
# Usage: type-text.sh <text> [--enter]
set -euo pipefail
TEXT="${1:?text required}"
ENTER="${2:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ -x "$HELPER" ]]; then
  if [[ "$ENTER" == "--enter" ]]; then
    "$HELPER" type "$TEXT" --enter
  else
    "$HELPER" type "$TEXT"
  fi
else
  PREV="$(pbpaste 2>/dev/null || true)"
  printf '%s' "$TEXT" | pbcopy
  osascript -e 'tell application "System Events" to keystroke "v" using command down'
  if [[ "$ENTER" == "--enter" ]]; then
    osascript -e 'tell application "System Events" to key code 36'
  fi
  sleep 0.1
  printf '%s' "$PREV" | pbcopy
fi
