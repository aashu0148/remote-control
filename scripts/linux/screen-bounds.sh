#!/usr/bin/env bash
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
if command -v xdpyinfo >/dev/null 2>&1; then
  DIM="$(xdpyinfo 2>/dev/null | awk '/dimensions:/ {print $2; exit}' || true)"
  if [[ "$DIM" =~ ^([0-9]+)x([0-9]+)$ ]]; then
    echo "{\"width\":${BASH_REMATCH[1]},\"height\":${BASH_REMATCH[2]}}"
    exit 0
  fi
fi
echo '{"width":1920,"height":1080}'
