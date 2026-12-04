#!/usr/bin/env bash
# Usage: hotkey.sh <combo> (e.g. cmd+c, ctrl+c, escape, cmd+k)
set -euo pipefail
COMBO="${1:?hotkey combo required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"
if [[ -x "$HELPER" ]]; then
  exec "$HELPER" hotkey "$COMBO"
else
  echo "steward-helper binary not compiled" >&2
  exit 1
fi
