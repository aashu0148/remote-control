#!/usr/bin/env bash
# Usage: screenshot.sh <output-path> [window-id]
set -euo pipefail
OUT="${1:?output path required}"
WIN_ID="${2:-}"

# If window-id is mac-<CGWindowNumber>, capture just that window cleanly
if [[ "$WIN_ID" =~ ^mac-([0-9]+)$ ]]; then
  CG_ID="${BASH_REMATCH[1]}"
  if screencapture -x -o -l "$CG_ID" "$OUT" 2>/dev/null && [[ -s "$OUT" ]]; then
    echo "$OUT"
    exit 0
  fi
fi

# Fallback to full screen capture
screencapture -x "$OUT"
echo "$OUT"
