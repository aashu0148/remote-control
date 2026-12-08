#!/usr/bin/env bash
# Unified cross-platform Steward OS script dispatcher (macOS & Linux X11).
set -euo pipefail

SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACTION="${1:-}"
shift || true

if [[ -z "$ACTION" ]]; then
  echo "Usage: steward-os.sh <list-windows|read-window|focus-window|switch-window|hand-task|ide-action|click-element|inspect-ui|relay-message|paste-media|recipe|open-app|close-app|screenshot|mouse-click|type-text|idle-time|ocr|host-health> [args...]" >&2
  exit 1
fi

# Cross-platform reusable recipes CLI (`recipe list|save|run|show|delete`)
if [[ "$ACTION" == "recipe" ]]; then
  SUB="${1:-list}"
  if [[ "$SUB" == "run" ]]; then
    ACTIVITY_DIR="${STEWARD_HOME:-$HOME/.steward}/.synthetic-activity"
    LEASE_FILE="$ACTIVITY_DIR/active.$$.$RANDOM"
    mkdir -p "$ACTIVITY_DIR" 2>/dev/null || true
    : > "$LEASE_FILE" 2>/dev/null || true
    : > "$ACTIVITY_DIR/last" 2>/dev/null || true
    cleanup_recipe_lease() {
      : > "$ACTIVITY_DIR/last" 2>/dev/null || true
      rm -f "$LEASE_FILE" 2>/dev/null || true
    }
    trap cleanup_recipe_lease EXIT INT TERM
    status=0
    node "$SCRIPTS_DIR/lib/fast-flows.mjs" recipe "$@" || status=$?
    exit "$status"
  fi
  exec node "$SCRIPTS_DIR/lib/fast-flows.mjs" recipe "$@"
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

# Track mutating / input-generating Steward OS actions via $STEWARD_HOME/.synthetic-activity
# so the host ControlManager suppresses human-input auto-yield during execution (even when
# steward-os.sh is invoked directly by Claude CLI or skills outside ScriptRunner) and for
# a settling grace window afterward.
is_mutating_action() {
  case "$1" in
    focus-window|switch-window|hand-task|relay-message|paste-media|open-app|close-app|mouse-click|mouse-move|right-click|mouse-drag|mouse-scroll|click-button|click-element|type-text|hotkey|chrome|ide-action)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

if is_mutating_action "$ACTION"; then
  ACTIVITY_DIR="${STEWARD_HOME:-$HOME/.steward}/.synthetic-activity"
  LEASE_FILE="$ACTIVITY_DIR/active.$$.$RANDOM"
  mkdir -p "$ACTIVITY_DIR" 2>/dev/null || true
  : > "$LEASE_FILE" 2>/dev/null || true
  : > "$ACTIVITY_DIR/last" 2>/dev/null || true

  cleanup_synthetic_lease() {
    : > "$ACTIVITY_DIR/last" 2>/dev/null || true
    rm -f "$LEASE_FILE" 2>/dev/null || true
  }
  trap cleanup_synthetic_lease EXIT INT TERM

  status=0
  "$TARGET" "$@" || status=$?
  exit "$status"
fi

exec "$TARGET" "$@"
