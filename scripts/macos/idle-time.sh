#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ -x "$HELPER" ]]; then
  exec "$HELPER" idle-time
fi
# Fallback via ioreg HIDIdleTime (nanoseconds); default to high idle if unavailable
NS="$(ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print $NF; exit}' || true)"
node -e '
  const ns = Number(process.argv[1]);
  console.log(Number.isFinite(ns) && ns >= 0 ? (ns / 1e9).toFixed(2) : "9999.00");
' "${NS:-}"
