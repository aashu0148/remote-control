#!/usr/bin/env bash
# Usage: click-button.sh <pid> <comma-separated-button-labels> [window-id]
set -euo pipefail
PID="${1:?pid required}"
LABELS="${2:-OK,Allow,Continue,Not Now,Later,Dismiss,Close}"
WIN_ID="${3:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ -x "$HELPER" ]]; then
  exec "$HELPER" safe-click-button "$PID" "$LABELS" "$WIN_ID"
fi
echo '{"clicked":false,"reason":"helper_missing"}'
