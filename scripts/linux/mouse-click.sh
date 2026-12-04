#!/usr/bin/env bash
# Usage: mouse-click.sh <x> <y> [double]
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
X="${1:?x required}"
Y="${2:?y required}"
MODE="${3:-single}"

xdotool mousemove "$X" "$Y"
if [[ "$MODE" == "double" ]]; then
  xdotool click --repeat 2 --delay 60 1
else
  xdotool click 1
fi
