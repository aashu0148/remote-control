#!/usr/bin/env bash
# Usage: open-app.sh <app-name> [folder-or-path] [--background]
# The batch runner resolves the window on its existing helper connection.
set -euo pipefail
APP="${1:?app required}"
TARGET=""
BG_FLAG=()
shift || true
for arg in "$@"; do
  if [[ "$arg" == "--background" || "$arg" == "-g" ]]; then
    BG_FLAG=("-g")
  elif [[ -z "$TARGET" ]]; then
    TARGET="$arg"
  fi
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if [[ -n "$TARGET" ]]; then
  EXPANDED="${TARGET/#\~/$HOME}"
  # A missing path must not create a new project or folder on the user's disk.
  if [[ ! -e "$EXPANDED" ]]; then
    echo "Cannot open missing target" >&2
    exit 1
  fi
  open "${BG_FLAG[@]+"${BG_FLAG[@]}"}" -a "$APP" "$EXPANDED"
else
  open "${BG_FLAG[@]+"${BG_FLAG[@]}"}" -a "$APP"
fi

if [[ "${STEWARD_BATCH_LAUNCH:-0}" != 1 ]]; then
  exec node "$ROOT/scripts/lib/live-actions.mjs" resolve-open-app "$APP"
fi
