#!/usr/bin/env bash
# Usage: type-text.sh <text> [--enter] --pid <pid> --window <window-id>
set -euo pipefail

POSITIONAL=()
TARGET_PID=""
TARGET_WIN=""
ENTER=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --pid|--target-pid)
      TARGET_PID="${2:-}"
      shift 2
      ;;
    --pid=*)
      TARGET_PID="${1#--pid=}"
      shift
      ;;
    --target-pid=*)
      TARGET_PID="${1#--target-pid=}"
      shift
      ;;
    --window|--target-window)
      TARGET_WIN="${2:-}"
      shift 2
      ;;
    --window=*)
      TARGET_WIN="${1#--window=}"
      shift
      ;;
    --target-window=*)
      TARGET_WIN="${1#--target-window=}"
      shift
      ;;
    --enter)
      ENTER="--enter"
      shift
      ;;
    --)
      shift
      POSITIONAL+=("$@")
      break
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

TEXT="${POSITIONAL[0]:-}"
if [[ -z "$TEXT" ]]; then
  echo '{"ok":false,"refused":true,"reason":"invalid_args","error":"Usage: type-text.sh <text> [--enter] --pid <pid> --window <window-id>"}'
  echo "Usage: type-text.sh <text> [--enter] --pid <pid> --window <window-id>" >&2
  exit 1
fi

if [[ -z "$TARGET_PID" || ! "$TARGET_PID" =~ ^[0-9]+$ || -z "$TARGET_WIN" ]]; then
  echo '{"ok":false,"refused":true,"reason":"missing_target_window","error":"Refused type-text: --pid <pid> and --window <window-id> are required"}'
  echo "Refused type-text: --pid <pid> and --window <window-id> are required" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ -x "$HELPER" ]]; then
  if [[ "$ENTER" == "--enter" ]]; then
    exec "$HELPER" type --pid "$TARGET_PID" --window "$TARGET_WIN" --enter -- "$TEXT"
  else
    exec "$HELPER" type --pid "$TARGET_PID" --window "$TARGET_WIN" -- "$TEXT"
  fi
else
  echo '{"ok":false,"refused":true,"reason":"helper_missing","error":"steward-helper binary not compiled; refusing blind typing fallback"}'
  echo "steward-helper binary not compiled; run npm run build:native" >&2
  exit 1
fi
