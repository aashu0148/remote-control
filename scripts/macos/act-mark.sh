#!/usr/bin/env bash
# Usage: act-mark.sh <mark-id> [click|double|right] [--type "<text>"] [--enter]
set -euo pipefail
SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$SCRIPTS_DIR/lib/live-actions.mjs" act-mark "$@"
