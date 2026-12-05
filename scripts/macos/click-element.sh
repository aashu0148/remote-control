#!/usr/bin/env bash
# Usage: click-element.sh <pid> <window-id> <spec-json>
set -euo pipefail
PID="${1:?pid required}"
WIN_ID="${2:-}"
SPEC="${3:?spec json required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ -x "$HELPER" ]]; then
  exec "$HELPER" click-element "$PID" "$WIN_ID" "$SPEC"
fi
echo '{"clicked":false,"reason":"helper_missing"}'
