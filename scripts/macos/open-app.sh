#!/usr/bin/env bash
# Usage: open-app.sh <app-name> [folder-or-path]
set -euo pipefail
APP="${1:?app required}"
TARGET="${2:-}"

if [[ -n "$TARGET" ]]; then
  EXPANDED="${TARGET/#\~/$HOME}"
  mkdir -p "$EXPANDED" 2>/dev/null || true
  open -a "$APP" "$EXPANDED"
else
  open -a "$APP"
fi
echo '{"opened":true}'
