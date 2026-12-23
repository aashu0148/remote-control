#!/usr/bin/env bash
# Usage: read-window.sh <pid> <app-name> [window-id] [--no-ocr]
set -euo pipefail
PID="${1:-}"
APP="${2:-}"
WIN_ID="${3:-}"
NO_OCR="${4:-}"
if [[ "$WIN_ID" == "--no-ocr" ]]; then
  NO_OCR="--no-ocr"
  WIN_ID=""
fi
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

# 1. Terminal buffer direct read for Terminal.app / iTerm2 / tmux
# When WIN_ID is specified, match THAT exact window id (never silently fall back to front/current window).
case "$(echo "$APP" | tr '[:upper:]' '[:lower:]')" in
  terminal)
    TEXT=""
    if [[ "$WIN_ID" =~ ^mac-([0-9]+)$ ]]; then
      CG_ID="${BASH_REMATCH[1]}"
      TEXT="$(osascript -e "tell application \"Terminal\" to get contents of selected tab of window id $CG_ID" 2>/dev/null || true)"
    elif [[ -z "$WIN_ID" ]]; then
      TEXT="$(osascript -e 'tell application "Terminal" to get contents of selected tab of front window' 2>/dev/null || true)"
    fi
    if [[ -n "$TEXT" ]]; then
      node -e 'console.log(JSON.stringify({source:"terminal", text: process.argv[1], dialogs: [], windowId: process.argv[2] || undefined}))' "$TEXT" "$WIN_ID"
      exit 0
    fi
    ;;
  iterm2|iterm)
    TEXT=""
    if [[ "$WIN_ID" =~ ^mac-([0-9]+)$ ]]; then
      CG_ID="${BASH_REMATCH[1]}"
      TEXT="$(osascript -e "tell application \"iTerm2\" to get contents of current session of window id $CG_ID" 2>/dev/null || true)"
    elif [[ -z "$WIN_ID" ]]; then
      TEXT="$(osascript -e 'tell application "iTerm2" to get contents of current session of current window' 2>/dev/null || true)"
    fi
    if [[ -n "$TEXT" ]]; then
      node -e 'console.log(JSON.stringify({source:"terminal", text: process.argv[1], dialogs: [], windowId: process.argv[2] || undefined}))' "$TEXT" "$WIN_ID"
      exit 0
    fi
    ;;
esac

if [[ -z "$WIN_ID" ]] && command -v tmux >/dev/null 2>&1 && tmux list-panes >/dev/null 2>&1; then
  if echo "$APP" | grep -qiE 'terminal|iterm|warp|ghostty|alacritty|kitty|wezterm'; then
    TMUX_TEXT="$(tmux capture-pane -p -S -200 2>/dev/null || true)"
    if [[ -n "$TMUX_TEXT" ]]; then
      node -e 'console.log(JSON.stringify({source:"terminal", text: process.argv[1], dialogs: []}))' "$TMUX_TEXT"
      exit 0
    fi
  fi
fi

# 2. Accessibility API via Swift helper (strictly matched by window-id when provided)
AX_ERROR=""
if [[ -x "$HELPER" && -n "$PID" ]]; then
  AX_STATUS=0
  AX_JSON="$("$HELPER" read-ax "$PID" "$WIN_ID" 2>/dev/null)" || AX_STATUS=$?
  if [[ -n "$AX_JSON" ]]; then
    AX_EVAL="$(node -e '
      try {
        const d = JSON.parse(process.argv[1]);
        const winArg = process.argv[2] || undefined;
        const err = typeof d.error === "string" && d.error.trim() ? d.error.trim() : "";
        const cleanText = String(d.text || "").replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "").trim();
        const dialogs = Array.isArray(d.dialogs) ? d.dialogs : [];
        if (err) {
          console.log("ERR\t" + err);
        } else if (cleanText.length > 0 || dialogs.length > 0) {
          console.log("OK\t" + JSON.stringify({
            source: "accessibility",
            text: cleanText,
            dialogs,
            windowId: d.windowId || winArg,
            windowTitle: d.focusedTitle || undefined,
            truncated: Boolean(d.truncated) || undefined,
          }));
        } else {
          console.log("EMPTY\t");
        }
      } catch {
        console.log("EMPTY\t");
      }
    ' "$AX_JSON" "$WIN_ID")"
    AX_TAG="${AX_EVAL%%$'\t'*}"
    AX_REST="${AX_EVAL#*$'\t'}"

    if [[ "$AX_TAG" == "ERR" ]]; then
      AX_ERROR="$AX_REST"
      # Hard window mismatch (closed, wrong PID, invalid ID) or --no-ocr: fail explicitly instead of silently reading another window
      if [[ "$NO_OCR" == "--no-ocr" || "$AX_ERROR" == "window_not_found" || "$AX_ERROR" == "window_pid_mismatch" || "$AX_ERROR" == "invalid_window_id" ]]; then
        node -e 'console.log(JSON.stringify({source:"none", text:"", dialogs:[], windowId: process.argv[1] || undefined, matchedWindow: false, error: process.argv[2]}))' "$WIN_ID" "$AX_ERROR"
        exit 1
      fi
    elif [[ "$AX_TAG" == "OK" ]]; then
      echo "$AX_REST"
      exit 0
    fi
  elif [[ "$AX_STATUS" -ne 0 && -n "$WIN_ID" ]]; then
    AX_ERROR="window_read_failed"
    if [[ "$NO_OCR" == "--no-ocr" ]]; then
      node -e 'console.log(JSON.stringify({source:"none", text:"", dialogs:[], windowId: process.argv[1], matchedWindow: false, error: process.argv[2]}))' "$WIN_ID" "$AX_ERROR"
      exit 1
    fi
  fi
fi

# 2b. Tmux fallback for GPU terminals (Ghostty, Warp, Alacritty, Kitty, WezTerm, etc.)
# when AX yielded no text (even when WIN_ID is specified, unless there was a hard window mismatch)
if [[ "$AX_ERROR" != "window_not_found" && "$AX_ERROR" != "window_pid_mismatch" && "$AX_ERROR" != "invalid_window_id" && "$AX_ERROR" != "window_on_other_space" ]]; then
  if command -v tmux >/dev/null 2>&1 && tmux list-panes >/dev/null 2>&1; then
    if echo "$APP" | grep -qiE 'terminal|iterm|warp|ghostty|alacritty|kitty|wezterm'; then
      TMUX_TEXT="$(tmux capture-pane -p -S -200 2>/dev/null || true)"
      if [[ -n "$TMUX_TEXT" ]]; then
        node -e 'console.log(JSON.stringify({source:"terminal", text: process.argv[1], dialogs: [], windowId: process.argv[2] || undefined}))' "$TMUX_TEXT" "$WIN_ID"
        exit 0
      fi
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
  if [[ -n "${OCR_TEXT// /}" || -z "$AX_ERROR" ]]; then
    node -e 'console.log(JSON.stringify({source:"ocr", text: process.argv[1], dialogs: [], windowId: process.argv[2] || undefined}))' "$OCR_TEXT" "$WIN_ID"
    exit 0
  fi
fi

if [[ -n "$AX_ERROR" ]]; then
  node -e 'console.log(JSON.stringify({source:"none", text:"", dialogs:[], windowId: process.argv[1] || undefined, matchedWindow: false, error: process.argv[2]}))' "$WIN_ID" "$AX_ERROR"
  exit 1
fi

echo '{"source":"none","text":"","dialogs":[]}'
