#!/usr/bin/env bash
# Unified cross-platform Steward OS script dispatcher (macOS & Linux X11).
set -euo pipefail

SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACTION="${1:-}"
shift || true

if [[ -z "$ACTION" ]]; then
  echo "Usage: steward-os.sh <list-windows|read-window|focus-window|relay-message|open-app|close-app|screenshot|mouse-click|type-text|idle-time|ocr|host-health> [args...]" >&2
  exit 1
fi

OS_NAME="$(uname -s)"
case "$OS_NAME" in
  Darwin)
    TARGET="$SCRIPTS_DIR/macos/${ACTION}.sh"
    ;;
  Linux)
    TARGET="$SCRIPTS_DIR/linux/${ACTION}.sh"
    ;;
  *)
    echo "Unsupported OS: $OS_NAME" >&2
    exit 1
    ;;
esac

if [[ ! -x "$TARGET" ]]; then
  echo "Missing executable script for action '$ACTION' on $OS_NAME: $TARGET" >&2
  exit 1
fi

exec "$TARGET" "$@"
