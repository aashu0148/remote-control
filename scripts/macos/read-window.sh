#!/usr/bin/env bash
# Usage: read-window.sh <pid> <app-name> [window-id] [--no-ocr]
set -euo pipefail
PID="${1:-}"
APP="${2:-}"
WIN_ID="${3:-}"
NO_OCR="${4:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

# 1. Terminal buffer direct read for Terminal.app / iTerm2 / tmux
case "$(echo "$APP" | tr '[:upper:]' '[:lower:]')" in
  terminal)
    TEXT="$(osascript -e 'tell application "Terminal" to get contents of selected tab of front window' 2>/dev/null || true)"
    if [[ -n "$TEXT" ]]; then
      node -e 'console.log(JSON.stringify({source:"terminal", text: process.argv[1], dialogs: []}))' "$TEXT"
      exit 0
    fi
    ;;
  iterm2|iterm)
    TEXT="$(osascript -e 'tell application "iTerm2" to get contents of current session of current window' 2>/dev/null || true)"
    if [[ -n "$TEXT" ]]; then
      node -e 'console.log(JSON.stringify({source:"terminal", text: process.argv[1], dialogs: []}))' "$TEXT"
      exit 0
    fi
    ;;
esac

if command -v tmux >/dev/null 2>&1 && tmux list-panes >/dev/null 2>&1; then
  if echo "$APP" | grep -qiE 'terminal|iterm|warp|ghostty|alacritty|kitty|wezterm'; then
    TMUX_TEXT="$(tmux capture-pane -p -S -200 2>/dev/null || true)"
    if [[ -n "$TMUX_TEXT" ]]; then
      node -e 'console.log(JSON.stringify({source:"terminal", text: process.argv[1], dialogs: []}))' "$TMUX_TEXT"
      exit 0
    fi
  fi
fi

# 2. Accessibility API via Swift helper
if [[ -x "$HELPER" && -n "$PID" ]]; then
  AX_JSON="$("$HELPER" read-ax "$PID" "$WIN_ID" 2>/dev/null || true)"
  if [[ -n "$AX_JSON" ]]; then
    HAS_TEXT="$(node -e 'try{const d=JSON.parse(process.argv[1]); console.log((d.text||"").trim().length > 10 || (d.dialogs||[]).length > 0 ? "1" : "0")}catch{console.log("0")}' "$AX_JSON")"
    if [[ "$HAS_TEXT" == "1" ]]; then
      node -e 'const d=JSON.parse(process.argv[1]); console.log(JSON.stringify({source:"accessibility", text:d.text, dialogs:d.dialogs||[]}))' "$AX_JSON"
      exit 0
    fi
  fi
fi

# 3. Screenshot + OCR fallback (skipped if caller wants to try DOM/transcript first)
if [[ "$NO_OCR" == "--no-ocr" ]]; then
  echo '{"source":"none","text":"","dialogs":[]}'
  exit 0
fi

TMP_IMG="$(mktemp /tmp/steward-read-XXXXXX.png)"
trap 'rm -f "$TMP_IMG"' EXIT
"$ROOT/scripts/macos/screenshot.sh" "$TMP_IMG" "$WIN_ID" >/dev/null 2>&1 || true
if [[ -s "$TMP_IMG" ]]; then
  OCR_TEXT="$("$ROOT/scripts/macos/ocr.sh" "$TMP_IMG" 2>/dev/null || true)"
  node -e 'console.log(JSON.stringify({source:"ocr", text: process.argv[1], dialogs: []}))' "$OCR_TEXT"
  exit 0
fi

echo '{"source":"none","text":"","dialogs":[]}'
