#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="$ROOT/native/macos/bin/steward-helper"
if [[ -x "$HELPER" ]]; then
  exec "$HELPER" screen-bounds
else
  echo '{"width":1440,"height":900}'
fi
