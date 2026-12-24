#!/usr/bin/env bash
# Usage: type-text.sh <text> [--enter] [--pid <pid> --window <window-id>]
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
exec python3 "$ROOT/native/linux/steward_cursor.py" type-text "${1:?text required}" "${@:2}"
