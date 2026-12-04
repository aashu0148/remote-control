#!/usr/bin/env bash
# Usage: click-button.sh <pid> <comma-separated-button-labels>
set -euo pipefail
PID="${1:?pid required}"
LABELS="${2:-OK,Allow,Continue,Not Now,Later,Dismiss,Close}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="$ROOT/native/macos/bin/steward-helper"

if [[ -x "$HELPER" ]]; then
  exec "$HELPER" click-button "$PID" "$LABELS"
fi
echo '{"clicked":false,"reason":"helper_missing"}'
