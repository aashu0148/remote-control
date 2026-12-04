#!/usr/bin/env bash
# Usage: read-window.sh <pid> <app-name> [window-id] [--no-ocr]
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
PID="${1:-}"
APP="${2:-}"
WIN_ID="${3:-}"
NO_OCR="${4:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# 1. Terminal buffer via tmux if available
if command -v tmux >/dev/null 2>&1 && tmux list-panes >/dev/null 2>&1; then
  if echo "$APP" | grep -qiE 'terminal|alacritty|kitty|konsole|xterm|wezterm|ghostty'; then
    TMUX_TEXT="$(tmux capture-pane -p -S -200 2>/dev/null || true)"
    if [[ -n "$TMUX_TEXT" ]]; then
      node -e 'console.log(JSON.stringify({source:"terminal", text: process.argv[1], dialogs: []}))' "$TMUX_TEXT"
      exit 0
    fi
  fi
fi

# 2. Accessibility API via AT-SPI2 Python helper
if command -v python3 >/dev/null 2>&1 && [[ -n "$PID" ]]; then
  AX_JSON="$(python3 "$ROOT/native/linux/steward_atspi.py" "$PID" 2>/dev/null || true)"
  if [[ -n "$AX_JSON" ]]; then
    HAS_TEXT="$(node -e 'try{const d=JSON.parse(process.argv[1]); console.log((d.text||"").trim().length > 10 || (d.dialogs||[]).length > 0 ? "1" : "0")}catch{console.log("0")}' "$AX_JSON")"
    if [[ "$HAS_TEXT" == "1" ]]; then
      node -e 'const d=JSON.parse(process.argv[1]); console.log(JSON.stringify({source:"accessibility", text:d.text, dialogs:d.dialogs||[]}))' "$AX_JSON"
      exit 0
    fi
  fi
fi

# 3. Screenshot + Tesseract OCR fallback
if [[ "$NO_OCR" == "--no-ocr" ]]; then
  echo '{"source":"none","text":"","dialogs":[]}'
  exit 0
fi

TMP_IMG="$(mktemp /tmp/steward-read-XXXXXX.png)"
trap 'rm -f "$TMP_IMG"' EXIT
"$ROOT/scripts/linux/screenshot.sh" "$TMP_IMG" "$WIN_ID" >/dev/null 2>&1 || true
if [[ -s "$TMP_IMG" ]]; then
  OCR_TEXT="$("$ROOT/scripts/linux/ocr.sh" "$TMP_IMG" 2>/dev/null || true)"
  node -e 'console.log(JSON.stringify({source:"ocr", text: process.argv[1], dialogs: []}))' "$OCR_TEXT"
  exit 0
fi

echo '{"source":"none","text":"","dialogs":[]}'
