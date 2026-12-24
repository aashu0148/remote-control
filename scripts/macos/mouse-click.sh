#!/usr/bin/env bash
# Usage: mouse-click.sh <x> <y> [double] --pid <pid> --window <window-id>
set -euo pipefail

POSITIONAL=()
EXPECTED_ROLE=""
TARGET_PID=""
TARGET_WIN=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --expected-role) EXPECTED_ROLE="${2:?role required}"; shift 2 ;;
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

X="${POSITIONAL[0]:-}"
Y="${POSITIONAL[1]:-}"
MODE="${POSITIONAL[2]:-single}"

if [[ -z "$X" || -z "$Y" ]]; then
  echo '{"ok":false,"refused":true,"reason":"invalid_args","error":"Usage: mouse-click.sh <x> <y> [double] --pid <pid> --window <window-id>"}'
  echo "Usage: mouse-click.sh <x> <y> [double] --pid <pid> --window <window-id>" >&2
  exit 1
fi

if [[ -z "$TARGET_PID" || ! "$TARGET_PID" =~ ^[0-9]+$ || -z "$TARGET_WIN" ]]; then
  echo '{"ok":false,"refused":true,"reason":"missing_target_window","error":"Refused mouse-click: --pid <pid> and --window <window-id> are required"}'
  echo "Refused mouse-click: --pid <pid> and --window <window-id> are required" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

if [[ -x "$HELPER" ]]; then
  if [[ "$MODE" == "double" ]]; then
    exec "$HELPER" safe-click "$X" "$Y" double --pid "$TARGET_PID" --window "$TARGET_WIN"
  elif [[ -n "$EXPECTED_ROLE" ]]; then
    exec "$HELPER" safe-click "$X" "$Y" --pid "$TARGET_PID" --window "$TARGET_WIN" --expected-role "$EXPECTED_ROLE"
  else
    exec "$HELPER" safe-click "$X" "$Y" --pid "$TARGET_PID" --window "$TARGET_WIN"
  fi
else
  echo '{"ok":false,"refused":true,"reason":"helper_missing","error":"steward-helper binary not compiled; run npm run build:native"}'
  echo "steward-helper binary not compiled; run npm run build:native" >&2
  exit 1
fi
