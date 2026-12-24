#!/usr/bin/env bash
# Usage: click-element.sh <pid> <window-id> <spec-json>
set -euo pipefail
PID="${1:-}"
WIN_ID="${2:-}"
SPEC="${3:-}"
if [[ -z "$PID" || -z "$SPEC" ]]; then
  echo '{"ok":false,"clicked":false,"method":"none","reason":"invalid_arguments","error":"Usage: click-element.sh <pid> <window-id> <spec-json>","candidates":[]}'
  exit 1
fi
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ -x "$HELPER" ]]; then
  exec "$HELPER" safe-click-element "$PID" "$WIN_ID" "$SPEC"
fi
echo '{"ok":false,"clicked":false,"method":"none","reason":"helper_missing","error":"steward-helper binary not found","candidates":[]}'
exit 1
