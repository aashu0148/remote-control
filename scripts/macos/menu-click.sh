#!/usr/bin/env bash
# Usage: menu-click.sh <pid> "<query>" [--search]
set -euo pipefail
PID="${1:?pid required}"
QUERY="${2:-}"
MODE="${3:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ ! -x "$HELPER" ]]; then
  echo '{"ok":false,"clicked":false,"error":"steward-helper binary not compiled"}'
  exit 1
fi

if [[ "$MODE" == "--search" ]]; then
  exec "$HELPER" menu-search "$PID" "$QUERY"
else
  exec "$HELPER" safe-menu-click "$PID" "$QUERY"
fi
