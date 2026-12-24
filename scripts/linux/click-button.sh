#!/usr/bin/env bash
# Usage: click-button.sh <pid> <comma-separated-button-labels>
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
PID="${1:?pid required}"
LABELS="${2:-OK,Allow,Continue,Not Now,Later,Dismiss,Close}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if command -v python3 >/dev/null 2>&1; then
  exec python3 "$ROOT/native/linux/steward_atspi.py" --click-button "$PID" "$LABELS" "${3:-}"
fi
echo '{"clicked":false,"reason":"python3_missing"}'
exit 1
