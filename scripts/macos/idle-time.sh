#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ -x "$HELPER" ]]; then
  exec "$HELPER" idle-time
fi
# Fallback via ioreg HIDIdleTime (nanoseconds)
NS="$(ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print $NF; exit}' || echo 0)"
node -e 'console.log((Number(process.argv[1] || 0) / 1e9).toFixed(2))' "$NS"
