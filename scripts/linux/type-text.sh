#!/usr/bin/env bash
# Usage: type-text.sh <text> [--enter]
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
TEXT="${1:?text required}"
ENTER="${2:-}"

xdotool type --clearmodifiers --delay 12 "$TEXT"
if [[ "$ENTER" == "--enter" ]]; then
  xdotool key --clearmodifiers Return
fi
