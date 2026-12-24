#!/usr/bin/env bash
# Usage: relay-message.sh <pid> <app-name> <message> <window-id> [bundle-id] [media-paths-json]
set -euo pipefail
PID="${1:?pid required}"
APP="${2:?app required}"
MESSAGE="${3:-}"
WIN_ID="${4:-}"
BUNDLE_ID="${5:-}"
MEDIA_JSON="${6:-}"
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
      sent: false,
      refused: parsed.refused !== false,
      windowId: winId || parsed.targetWindowId || undefined,
      reason,
      frontmostApp: parsed.frontmostApp || undefined,
      frontmostPid: typeof parsed.frontmostPid === "number" ? parsed.frontmostPid : undefined,
      error,
    }));
  ' "$win_id" "$raw_out" "$fallback_err"
}

if [[ ! -x "$HELPER" ]]; then
  echo '{"sent":false,"refused":true,"reason":"helper_missing","error":"steward-helper binary not compiled; refusing blind typing fallback"}'
  exit 1
fi

# If window-id was omitted, only auto-resolve when the PID owns exactly one window.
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
    echo '{"sent":false,"refused":true,"reason":"missing_target_window","error":"Target window-id is required for relay-message (PID has zero or multiple windows)"}'
    exit 1
  fi
fi

FOCUS_STATUS=0
FOCUS_OUT="$("$ROOT/scripts/macos/focus-window.sh" "$PID" "$APP" "$WIN_ID" "$BUNDLE_ID" 2>/dev/null)" || FOCUS_STATUS=$?
if [[ "$FOCUS_STATUS" -ne 0 ]]; then
  emit_failure "$WIN_ID" "$FOCUS_OUT" "Failed to focus target window before sending message"
  exit 1
fi
sleep 0.18

IS_TERMINAL=0
if echo "$APP" | grep -qiE 'terminal|iterm|warp|ghostty|alacritty|kitty|wezterm'; then
  IS_TERMINAL=1
fi

# Safety net: strip leading Steward routing preambles ("New task in the X repo", "Ask Antigravity to ...", etc.)
if [[ -n "$MESSAGE" ]]; then
  SANITIZED_MSG="$(node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const [rootDir, rawMsg] = process.argv.slice(1);
    try {
      const mod = await import(pathToFileURL(`${rootDir}/scripts/macos/ide-adapters.mjs`).href);
      process.stdout.write(mod.stripRoutingPreamble(rawMsg).text);
    } catch {
      process.stdout.write(rawMsg);
    }
  ' "$ROOT" "$MESSAGE" 2>/dev/null || printf '%s' "$MESSAGE")"
  if [[ -n "$SANITIZED_MSG" ]]; then
    MESSAGE="$SANITIZED_MSG"
  fi
fi

MEDIA_PATHS=()
if [[ -n "$MEDIA_JSON" && "$MEDIA_JSON" != "[]" ]]; then
  while IFS= read -r line; do
    if [[ -n "$line" && -f "$line" ]]; then
      MEDIA_PATHS+=("$line")
    fi
  done < <(node -e '
    try {
      const arr = JSON.parse(process.argv[1] || "[]");
      if (Array.isArray(arr)) {
        for (const p of arr) if (typeof p === "string" && p.trim()) console.log(p.trim());
      }
    } catch {}
  ' "$MEDIA_JSON")
fi

# For terminal coding agents (claude, codex, aider), append local file paths into the message text
if [[ "$IS_TERMINAL" -eq 1 && "${#MEDIA_PATHS[@]}" -gt 0 ]]; then
  JOINED_PATHS=""
  for mp in "${MEDIA_PATHS[@]}"; do
    JOINED_PATHS+="${JOINED_PATHS:+ }$mp"
  done
  if [[ -n "$MESSAGE" ]]; then
    MESSAGE="$MESSAGE [Attached media: $JOINED_PATHS]"
  else
    MESSAGE="Please inspect this attached media: $JOINED_PATHS"
  fi
fi

# Pre-send idempotency check (non-terminal GUI apps): read target window AX text and skip resend
# if the message (or its first ~80 chars) is already present in the chat.
BEFORE_AX_JSON=""
if [[ "$IS_TERMINAL" -eq 0 && -n "$MESSAGE" ]]; then
  BEFORE_AX_JSON="$("$HELPER" read-ax "$PID" "$WIN_ID" 2>/dev/null || true)"
  if [[ -n "$BEFORE_AX_JSON" ]]; then
    ALREADY_THERE="$(node --input-type=module -e '
      import { pathToFileURL } from "node:url";
      const [rootDir, axRaw, msg] = process.argv.slice(1);
      try {
        const line = String(axRaw || "").trim().split("\n").filter((l) => l.trim().startsWith("{")).pop() || "";
        const ax = line ? JSON.parse(line) : null;
        if (ax && typeof ax.text === "string" && ax.text.trim() && ax.matchedWindow !== false) {
          const mod = await import(pathToFileURL(`${rootDir}/scripts/macos/ide-adapters.mjs`).href);
          const chat = mod.extractChatContent(ax.text, { windowTitle: ax.focusedTitle || "" }, null);
          if (mod.messageAlreadyInChat(chat, msg)) {
            console.log("1");
            process.exit(0);
          }
        }
      } catch {}
      console.log("0");
    ' "$ROOT" "$BEFORE_AX_JSON" "$MESSAGE" 2>/dev/null || echo "0")"
    if [[ "$ALREADY_THERE" == "1" ]]; then
      echo '{"sent":true,"delivered":true,"alreadyDelivered":true,"method":"already_in_chat"}'
      exit 0
    fi
  fi
fi

# Locate and focus the editable chat composer via Accessibility API if non-terminal app
if [[ "$IS_TERMINAL" -eq 0 ]]; then
  FOCUS_INPUT_STATUS=0
  FOCUS_INPUT_JSON="$("$HELPER" safe-focus-chat-input "$PID" "$WIN_ID" 2>/dev/null)" || FOCUS_INPUT_STATUS=$?
  FOCUS_INPUT_OK="$(node -e 'try{const line=String(process.argv[1]||"").trim().split("\n").filter((l)=>l.trim().startsWith("{")).pop()||""; const d=line?JSON.parse(line):{}; console.log(d.focused===true?"1":"0")}catch{console.log("0")}' "$FOCUS_INPUT_JSON")"
  if [[ "$FOCUS_INPUT_STATUS" -ne 0 || "$FOCUS_INPUT_OK" != "1" ]]; then
    FOCUS_INPUT_REASON="$(node -e 'try{const line=String(process.argv[1]||"").trim().split("\n").filter((l)=>l.trim().startsWith("{")).pop()||""; const d=line?JSON.parse(line):{}; console.log(d.reason||"window_focus_mismatch")}catch{console.log("window_focus_mismatch")}' "$FOCUS_INPUT_JSON")"
    node -e 'console.log(JSON.stringify({sent:false, refused:true, windowId: process.argv[1], reason: process.argv[2], error:`Target window ${process.argv[1]} could not be focused/matched for input (${process.argv[2]})`}))' "$WIN_ID" "$FOCUS_INPUT_REASON"
    exit 1
  fi
  sleep 0.12
fi

# For GUI apps, paste each media file into the focused composer via target-guarded NSPasteboard + Cmd+V
if [[ "$IS_TERMINAL" -eq 0 && "${#MEDIA_PATHS[@]}" -gt 0 ]]; then
  for mp in "${MEDIA_PATHS[@]}"; do
    PASTE_STATUS=0
    PASTE_OUT="$("$HELPER" paste-media --pid "$PID" --window "$WIN_ID" -- "$mp" 2>/dev/null)" || PASTE_STATUS=$?
    PASTE_OK="$(node -e 'try{const line=String(process.argv[1]||"").trim().split("\n").filter((l)=>l.trim().startsWith("{")).pop()||""; const d=line?JSON.parse(line):{}; console.log(d.pasted===false||d.refused===true||d.ok===false?"0":"1")}catch{console.log("1")}' "$PASTE_OUT")"
    if [[ "$PASTE_STATUS" -ne 0 || "$PASTE_OK" != "1" ]]; then
      emit_failure "$WIN_ID" "$PASTE_OUT" "Refused pasting media because target window focus was lost"
      exit 1
    fi
    sleep 0.2
  done
fi

if [[ -n "$MESSAGE" ]]; then
  TYPE_STATUS=0
  TYPE_OUT="$("$HELPER" type --pid "$PID" --window "$WIN_ID" --enter -- "$MESSAGE" 2>/dev/null)" || TYPE_STATUS=$?
  if [[ "$TYPE_STATUS" -ne 0 ]]; then
    # Before declaring failure, re-read target window AX text to check whether the message
    # actually landed before focus was lost or an error occurred (prevents duplicate retries).
    if [[ "$IS_TERMINAL" -eq 0 ]]; then
      sleep 0.35
      AFTER_AX_JSON="$("$HELPER" read-ax "$PID" "$WIN_ID" 2>/dev/null || true)"
      if [[ -n "$AFTER_AX_JSON" ]]; then
        RECOVERED="$(node --input-type=module -e '
          import { pathToFileURL } from "node:url";
          const [rootDir, beforeRaw, afterRaw, msg] = process.argv.slice(1);
          try {
            const parseLast = (s) => {
              const line = String(s || "").trim().split("\n").filter((l) => l.trim().startsWith("{")).pop() || "";
              return line ? JSON.parse(line) : null;
            };
            const beforeAx = parseLast(beforeRaw);
            const afterAx = parseLast(afterRaw);
            if (afterAx && typeof afterAx.text === "string" && afterAx.text.trim() && afterAx.matchedWindow !== false) {
              const mod = await import(pathToFileURL(`${rootDir}/scripts/macos/ide-adapters.mjs`).href);
              const beforeChat = mod.extractChatContent(beforeAx?.text || "", { windowTitle: beforeAx?.focusedTitle || "" }, null);
              const afterChat = mod.extractChatContent(afterAx.text, { windowTitle: afterAx.focusedTitle || "" }, null);
              if (mod.messageNewlyAppearedInChat(beforeChat, afterChat, msg)) {
                console.log("1");
                process.exit(0);
              }
            }
          } catch {}
          console.log("0");
        ' "$ROOT" "$BEFORE_AX_JSON" "$AFTER_AX_JSON" "$MESSAGE" 2>/dev/null || echo "0")"
        if [[ "$RECOVERED" == "1" ]]; then
          echo '{"sent":true,"delivered":true,"recoveredAfterFocusLoss":true,"method":"post_error_ax_verified"}'
          exit 0
        fi
      fi
    fi
    emit_failure "$WIN_ID" "$TYPE_OUT" "Refused typing message because target window is not frontmost and visible on screen"
    exit 1
  fi
elif [[ "${#MEDIA_PATHS[@]}" -gt 0 ]]; then
  # Media-only send: press Enter to submit attached media (still target-guarded!)
  KEY_STATUS=0
  KEY_OUT="$("$HELPER" hotkey --pid "$PID" --window "$WIN_ID" -- return 2>/dev/null)" || KEY_STATUS=$?
  if [[ "$KEY_STATUS" -ne 0 ]]; then
    emit_failure "$WIN_ID" "$KEY_OUT" "Refused sending Enter because target window is not frontmost and visible on screen"
    exit 1
  fi
fi
echo '{"sent":true}'
