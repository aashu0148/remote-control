#!/usr/bin/env bash
# Usage: mouse-scroll.sh <dy> [x] [y] (negative = scroll down, positive = scroll up)
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
DY="${1:?dy required}"
if [[ -n "${2:-}" && -n "${3:-}" ]]; then
  xdotool mousemove "$2" "$3"
fi
BTN=5
[[ "$DY" -gt 0 ]] && BTN=4
STEPS=$(( ${DY#-} / 40 ))
(( STEPS < 1 )) && STEPS=1
xdotool click --repeat "$STEPS" --delay 40 "$BTN"
