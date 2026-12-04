#!/usr/bin/env bash
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
if command -v xprintidle >/dev/null 2>&1; then
  MS="$(xprintidle 2>/dev/null || echo 0)"
  node -e 'console.log((Number(process.argv[1] || 0) / 1000).toFixed(2))' "$MS"
else
  echo "999.00"
fi
