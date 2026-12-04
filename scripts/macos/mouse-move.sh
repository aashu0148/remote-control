#!/usr/bin/env bash
# Usage: mouse-move.sh <x> <y>
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"
exec "$HELPER" move "$1" "$2"
