#!/usr/bin/env bash
# Usage: mouse-click.sh <x> <y> [double]
set -euo pipefail
X="${1:?x required}"
Y="${2:?y required}"
MODE="${3:-single}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ -x "$HELPER" ]]; then
  if [[ "$MODE" == "double" ]]; then
    "$HELPER" click "$X" "$Y" double
  else
    "$HELPER" click "$X" "$Y"
  fi
else
  echo "steward-helper binary not compiled; run npm run build:native" >&2
  exit 1
fi
