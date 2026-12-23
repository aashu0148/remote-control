#!/usr/bin/env bash
# Unified cross-platform Steward OS script dispatcher (macOS & Linux X11).
set -euo pipefail

SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACTION="${1:-}"
shift || true

if [[ -z "$ACTION" ]]; then
  echo "Usage: steward-os.sh <list-windows|read-window|focus-window|switch-window|hand-task|ide-action|click-element|inspect-ui|perceive|act-mark|batch-act|menu-click|annotate|relay-message|paste-media|recipe|open-app|close-app|screenshot|mouse-click|type-text|idle-time|ocr|host-health> [args...]" >&2
  exit 1
fi

enforce_live_pause_if_needed() {
  if [[ "${STEWARD_ENFORCE_LIVE_PAUSE:-0}" == "1" ]]; then
    local runtime_file="${STEWARD_HOME:-$HOME/.steward}/.control-runtime.json"
    if [[ -f "$runtime_file" ]] && grep -Eq '"state"\s*:\s*"(paused|quit)"' "$runtime_file" 2>/dev/null; then
      echo '{"ok":false,"refused":true,"reason":"steward_paused","error":"Steward is paused (read-only mode). Resume Steward to run mutating OS actions."}'
      echo "Steward is paused (read-only mode). Resume Steward to run mutating OS actions." >&2
      exit 3
    fi
  fi
}

# Cross-platform reusable recipes CLI (`recipe list|save|run|show|delete`)
if [[ "$ACTION" == "recipe" ]]; then
  SUB="${1:-list}"
  if [[ "$SUB" == "run" ]]; then
    enforce_live_pause_if_needed
    ACTIVITY_DIR="${STEWARD_HOME:-$HOME/.steward}/.synthetic-activity"
    LEASE_FILE="$ACTIVITY_DIR/active.$$.$RANDOM"
    mkdir -p "$ACTIVITY_DIR" 2>/dev/null || true
    : 2>/dev/null > "$LEASE_FILE" || true
    : 2>/dev/null > "$ACTIVITY_DIR/last" || true
    cleanup_recipe_lease() {
      : 2>/dev/null > "$ACTIVITY_DIR/last" || true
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
# a settling grace window afterward. Silence stderr before attempting best-effort
# marker writes. A read-only model sandbox may deny them even on successful actions.
is_mutating_action() {
  case "$1" in
    focus-window|switch-window|hand-task|relay-message|paste-media|open-app|close-app|mouse-click|mouse-move|right-click|mouse-drag|mouse-scroll|click-button|click-element|act-mark|batch-act|type-text|hotkey)
      return 0
      ;;
    chrome)
      case "${2:-}" in
        windows|list-tabs|url|get|wait) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    ide-action)
      case "${2:-}" in
        inspect|read-reply|read-chats) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    menu-click)
      [[ " ${*:2} " == *" --search "* ]] && return 1
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

if is_mutating_action "$ACTION" "$@"; then
  enforce_live_pause_if_needed
  ACTIVITY_DIR="${STEWARD_HOME:-$HOME/.steward}/.synthetic-activity"
  LEASE_FILE="$ACTIVITY_DIR/active.$$.$RANDOM"
  mkdir -p "$ACTIVITY_DIR" 2>/dev/null || true
  : 2>/dev/null > "$LEASE_FILE" || true
  : 2>/dev/null > "$ACTIVITY_DIR/last" || true

  cleanup_synthetic_lease() {
    : 2>/dev/null > "$ACTIVITY_DIR/last" || true
    rm -f "$LEASE_FILE" 2>/dev/null || true
  }
  trap cleanup_synthetic_lease EXIT INT TERM

  status=0
  "$TARGET" "$@" || status=$?
  exit "$status"
fi

exec "$TARGET" "$@"
