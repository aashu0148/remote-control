#!/usr/bin/env bash
# Usage: batch-act.sh '<steps-json>'
set -euo pipefail
SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$SCRIPTS_DIR/lib/live-actions.mjs" batch-act "$@"
