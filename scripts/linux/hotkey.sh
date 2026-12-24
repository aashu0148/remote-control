#!/usr/bin/env bash
# Usage: hotkey.sh <combo> (e.g. ctrl+c, Escape, ctrl+k)
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
COMBO="${1:?hotkey combo required}"
MAPPED="$(echo "$COMBO" | sed -E 's/\bcmd\b/ctrl/gi; s/\besc(ape)?\b/Escape/gi; s/\benter\b/Return/gi')"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
python3 "$ROOT/native/linux/steward_cursor.py" hotkey "$MAPPED" "${@:2}"
echo '{"sent":true}'
