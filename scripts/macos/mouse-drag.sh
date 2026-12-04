#!/usr/bin/env bash
# Usage: mouse-drag.sh <x1> <y1> <x2> <y2> [steps]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"
exec "$HELPER" drag "$@"
