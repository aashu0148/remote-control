#!/usr/bin/env bash
# Usage: close-app.sh <app-name> [pid]
set -euo pipefail
APP="${1:-}"
PID="${2:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
exec node "$ROOT/scripts/lib/live-actions.mjs" quit-app "$APP" "$PID"
