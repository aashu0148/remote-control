#!/usr/bin/env bash
# Usage: mouse-scroll.sh <dy> [x] [y]   (negative = scroll down, positive = scroll up)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"
exec "$HELPER" scroll "$@"
