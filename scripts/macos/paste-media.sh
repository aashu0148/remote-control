#!/usr/bin/env bash
# Usage: paste-media.sh <pid> <app-name> <file-path> <window-id> [bundle-id]
# Injects a local image or file into the target app's active chat input / window:
# - For GUI/Electron coding agents & apps: focuses window + chat composer, writes image/file to NSPasteboard, sends target-guarded Cmd+V.
# - For terminal apps: focuses window and pastes the shell-safe local file path via target-guarded type.
set -euo pipefail
PID="${1:?pid required}"
APP="${2:?app required}"
FILE_PATH="${3:?file path required}"
WIN_ID="${4:-}"
BUNDLE_ID="${5:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

emit_failure() {
  local win_id="$1"
  local raw_out="$2"
  local fallback_err="$3"
  node -e '
    const [winId, rawOut, fallbackErr] = process.argv.slice(1);
    let parsed = {};
    try {
      const line = String(rawOut || "").trim().split("\n").filter((l) => l.trim().startsWith("{")).pop() || "";
      if (line) parsed = JSON.parse(line);
    } catch {}
    const reason = parsed.reason || "input_refused";
    const error = parsed.error || `${fallbackErr} (${reason})`;
    console.log(JSON.stringify({
      pasted: false,
      refused: parsed.refused !== false,
      windowId: winId || parsed.targetWindowId || undefined,
      reason,
      error,
    }));
  ' "$win_id" "$raw_out" "$fallback_err"
}

if [[ ! -f "$FILE_PATH" ]]; then
  echo '{"pasted":false,"error":"Media file does not exist"}'
  exit 1
fi

if [[ ! -x "$HELPER" ]]; then
  echo '{"pasted":false,"refused":true,"reason":"helper_missing","error":"steward-helper binary not compiled; refusing blind paste fallback"}'
  exit 1
fi

if [[ -z "$WIN_ID" ]]; then
  LIST_OUT="$("$HELPER" list-windows 2>/dev/null || echo '[]')"
  WIN_ID="$(node -e '
    try {
      const pid = Number(process.argv[1]);
      const wins = JSON.parse(process.argv[2] || "[]");
      const matches = Array.isArray(wins) ? wins.filter((w) => Number(w.pid) === pid && w.id) : [];
      if (matches.length === 1) console.log(String(matches[0].id));
    } catch {}
  ' "$PID" "$LIST_OUT")"
  if [[ -z "$WIN_ID" ]]; then
    echo '{"pasted":false,"refused":true,"reason":"missing_target_window","error":"Target window-id is required for paste-media"}'
    exit 1
  fi
fi

FOCUS_STATUS=0
FOCUS_OUT="$("$ROOT/scripts/macos/focus-window.sh" "$PID" "$APP" "$WIN_ID" "$BUNDLE_ID" 2>/dev/null)" || FOCUS_STATUS=$?
if [[ "$FOCUS_STATUS" -ne 0 ]]; then
  emit_failure "$WIN_ID" "$FOCUS_OUT" "Failed to focus target window before pasting media"
  exit 1
fi
sleep 0.18

# Terminal apps accept file paths directly (CLI coding agents like claude, codex, aider)
if echo "$APP" | grep -qiE 'terminal|iterm|warp|ghostty|alacritty|kitty|wezterm'; then
  TYPE_STATUS=0
  TYPE_OUT="$("$HELPER" type --pid "$PID" --window "$WIN_ID" -- "$FILE_PATH " 2>/dev/null)" || TYPE_STATUS=$?
  if [[ "$TYPE_STATUS" -ne 0 ]]; then
    emit_failure "$WIN_ID" "$TYPE_OUT" "Refused pasting path because target terminal is not frontmost and visible on screen"
    exit 1
  fi
  echo '{"pasted":true,"mode":"terminal_path"}'
  exit 0
fi

# GUI/Electron apps: locate editable chat composer first, then paste native image/file clipboard payload
FOCUS_INPUT_STATUS=0
FOCUS_INPUT_JSON="$("$HELPER" safe-focus-chat-input "$PID" "$WIN_ID" 2>/dev/null)" || FOCUS_INPUT_STATUS=$?
FOCUS_INPUT_OK="$(node -e 'try{const line=String(process.argv[1]||"").trim().split("\n").filter((l)=>l.trim().startsWith("{")).pop()||""; const d=line?JSON.parse(line):{}; console.log(d.focused===true?"1":"0")}catch{console.log("0")}' "$FOCUS_INPUT_JSON")"
if [[ "$FOCUS_INPUT_STATUS" -ne 0 || "$FOCUS_INPUT_OK" != "1" ]]; then
  FOCUS_INPUT_REASON="$(node -e 'try{const line=String(process.argv[1]||"").trim().split("\n").filter((l)=>l.trim().startsWith("{")).pop()||""; const d=line?JSON.parse(line):{}; console.log(d.reason||"window_focus_mismatch")}catch{console.log("window_focus_mismatch")}' "$FOCUS_INPUT_JSON")"
  node -e 'console.log(JSON.stringify({pasted:false, refused:true, windowId: process.argv[1], reason: process.argv[2], error:`Target window ${process.argv[1]} could not be focused/matched before pasting media (${process.argv[2]})`}))' "$WIN_ID" "$FOCUS_INPUT_REASON"
  exit 1
fi
sleep 0.12

PASTE_STATUS=0
PASTE_OUT="$("$HELPER" paste-media --pid "$PID" --window "$WIN_ID" -- "$FILE_PATH" 2>/dev/null)" || PASTE_STATUS=$?
PASTE_OK="$(node -e 'try{const line=String(process.argv[1]||"").trim().split("\n").filter((l)=>l.trim().startsWith("{")).pop()||""; const d=line?JSON.parse(line):{}; console.log(d.pasted===false||d.refused===true||d.ok===false?"0":"1")}catch{console.log("1")}' "$PASTE_OUT")"
if [[ "$PASTE_STATUS" -ne 0 || "$PASTE_OK" != "1" ]]; then
  emit_failure "$WIN_ID" "$PASTE_OUT" "Refused pasting media because target window is not frontmost and visible on screen"
  exit 1
fi
echo "$PASTE_OUT"
