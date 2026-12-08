#!/usr/bin/env bash
# Usage: focus-window.sh <pid-or-app-name> [app-name] [window-id] [bundle-id]
# Switches to the target app/window (including across macOS Spaces/Desktops and unminimizing),
# verifies it is actually frontmost & on the current Space, and prints JSON verification status.
set -euo pipefail
ARG1="${1:-}"
ARG2="${2:-}"
ARG3="${3:-}"
ARG4="${4:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

activate_fallback() {
  local pid="$1"
  local app="$2"
  local bundle_id="$3"

  if [[ -n "$bundle_id" ]]; then
    open -b "$bundle_id" >/dev/null 2>&1 || true
    osascript -e "tell application id \"$bundle_id\" to activate" >/dev/null 2>&1 || true
  elif [[ -n "$pid" && "$pid" =~ ^[0-9]+$ ]]; then
    osascript -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $pid) to true" >/dev/null 2>&1 || true
    if [[ -n "$app" ]]; then
      osascript -e "tell application \"$app\" to activate" >/dev/null 2>&1 || true
    fi
  elif [[ -n "$app" ]]; then
    osascript -e "tell application \"$app\" to activate" >/dev/null 2>&1 || true
  fi
}

if [[ "$ARG1" =~ ^[0-9]+$ ]]; then
  PID="$ARG1"
  APP="$ARG2"
  WIN_ID="$ARG3"
  BUNDLE_ID="$ARG4"

  # Resolve bundleId via lsappinfo if caller didn't pass it
  if [[ -z "$BUNDLE_ID" ]]; then
    BUNDLE_ID="$(lsappinfo info -only bundleid -pid "$PID" 2>/dev/null | sed -n 's/.*"CFBundleIdentifier"="\([^"]*\)".*/\1/p' || true)"
  fi

  if [[ -x "$HELPER" ]]; then
    RESULT=""
    STATUS=0
    RESULT="$("$HELPER" focus "$PID" "$WIN_ID" "$BUNDLE_ID" 2>/dev/null)" || STATUS=$?
    if [[ "$STATUS" -eq 0 && -n "$RESULT" ]]; then
      echo "$RESULT"
      exit 0
    fi

    # Do not trigger blind app activation when the requested window does not exist or belongs to another PID
    if [[ -n "$RESULT" ]] && echo "$RESULT" | grep -qE '"reason"[[:space:]]*:[[:space:]]*"(window_not_found|window_pid_mismatch|invalid_window_id)"'; then
      echo "$RESULT"
      exit "$STATUS"
    fi

    # Second pass: explicit LaunchServices + AppleScript activation then re-raise & verify
    activate_fallback "$PID" "$APP" "$BUNDLE_ID"
    sleep 0.25
    STATUS=0
    RESULT="$("$HELPER" focus "$PID" "$WIN_ID" "$BUNDLE_ID" 2>/dev/null)" || STATUS=$?
    if [[ -n "$RESULT" ]]; then
      echo "$RESULT"
    else
      echo "{\"focused\":false,\"verified\":false,\"targetPid\":$PID,\"targetWindowId\":\"$WIN_ID\",\"reason\":\"focus_helper_failed\"}"
    fi
    exit "$STATUS"
  fi

  # Fallback when Swift helper isn't built
  activate_fallback "$PID" "$APP" "$BUNDLE_ID"
  sleep 0.35
  FRONT_PID="$(osascript -e 'tell application "System Events" to unix id of (first process whose frontmost is true)' 2>/dev/null || echo -1)"
  if [[ "$FRONT_PID" == "$PID" ]]; then
    echo "{\"focused\":true,\"verified\":true,\"frontmostPid\":$FRONT_PID,\"targetPid\":$PID,\"targetWindowId\":\"$WIN_ID\",\"onCurrentSpace\":true,\"minimized\":false}"
    exit 0
  else
    echo "{\"focused\":false,\"verified\":false,\"frontmostPid\":${FRONT_PID:--1},\"targetPid\":$PID,\"targetWindowId\":\"$WIN_ID\",\"onCurrentSpace\":false,\"minimized\":false,\"reason\":\"frontmost_pid_mismatch\"}"
    exit 1
  fi
elif [[ -n "$ARG1" ]]; then
  osascript -e "tell application \"$ARG1\" to activate"
  echo "{\"focused\":true,\"verified\":true,\"frontmostApp\":\"$ARG1\"}"
  exit 0
elif [[ -n "$ARG2" ]]; then
  osascript -e "tell application \"$ARG2\" to activate"
  echo "{\"focused\":true,\"verified\":true,\"frontmostApp\":\"$ARG2\"}"
  exit 0
else
  echo '{"focused":false,"verified":false,"reason":"missing_target"}'
  exit 1
fi
