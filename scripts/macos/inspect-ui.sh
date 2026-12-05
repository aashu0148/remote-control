#!/usr/bin/env bash
# Usage: inspect-ui.sh <pid> [window-id] [--all]
set -euo pipefail
PID="${1:?pid required}"
WIN_ID="${2:-}"
EXTRA="${3:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ -x "$HELPER" ]]; then
  if [[ -n "$EXTRA" ]]; then
    exec "$HELPER" inspect-ui "$PID" "$WIN_ID" "$EXTRA"
  elif [[ -n "$WIN_ID" ]]; then
    exec "$HELPER" inspect-ui "$PID" "$WIN_ID"
  else
    exec "$HELPER" inspect-ui "$PID"
  fi
fi
echo '{"trusted":false,"elements":[]}'
