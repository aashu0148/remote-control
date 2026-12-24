#!/usr/bin/env bash
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
exec python3 "$ROOT/native/linux/steward_atspi.py" --click "$@"
