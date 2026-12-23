#!/usr/bin/env bash
# Usage: annotate.sh <callout|box|circle|pointer|clear> [args...]
set -euo pipefail
SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$SCRIPTS_DIR/lib/live-actions.mjs" annotate "$@"
