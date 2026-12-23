#!/usr/bin/env bash
# Usage: perceive.sh [window-id] [pid]
set -euo pipefail
SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$SCRIPTS_DIR/lib/live-actions.mjs" perceive "$@"
