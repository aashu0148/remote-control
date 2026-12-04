#!/usr/bin/env bash
# Usage: screenshot.sh <output-path> [window-id]
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
OUT="${1:?output path required}"
WIN_ID="${2:-}"

if [[ "$WIN_ID" =~ ^x11-(0x[0-9a-fA-F]+)$ ]] && command -v import >/dev/null 2>&1; then
  if import -window "${BASH_REMATCH[1]}" "$OUT" 2>/dev/null && [[ -s "$OUT" ]]; then
    echo "$OUT"
    exit 0
  fi
fi

if command -v scrot >/dev/null 2>&1; then
  scrot -o "$OUT"
elif command -v import >/dev/null 2>&1; then
  import -window root "$OUT"
else
  echo "Neither scrot nor ImageMagick import found" >&2
  exit 1
fi
echo "$OUT"
