#!/usr/bin/env bash
# Usage: switch-window.sh <query-or-window-id>
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$SCRIPT_DIR/../lib/fast-flows.mjs" switch-window "$@"
