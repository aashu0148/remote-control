#!/usr/bin/env bash
# Usage: relay-message.sh <pid> <app-name> <message> [window-id] [bundle-id] [media-paths-json]
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
PID="${1:?pid required}"
APP="${2:?app required}"
MESSAGE="${3:-}"
WIN_ID="${4:-}"
MEDIA_JSON="${6:-}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

CURSOR="$ROOT/native/linux/steward_cursor.py"
if ! command -v xdotool >/dev/null || ! command -v python3 >/dev/null; then
  echo '{"ok":false,"sent":false,"pasted":false,"reason":"keyboard_unavailable"}'
  exit 1
fi
"$ROOT/scripts/linux/focus-window.sh" "$PID" "$APP" "$WIN_ID"
sleep 0.2

IS_TERMINAL=0
if echo "$APP" | grep -qiE 'terminal|alacritty|kitty|konsole|xterm|wezterm|ghostty'; then
  IS_TERMINAL=1
fi

# Safety net: strip leading Steward routing preambles ("New task in the X repo", "Ask Antigravity to ...", etc.)
if [[ -n "$MESSAGE" ]] && command -v node >/dev/null 2>&1; then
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

# Focus editable chat composer via AT-SPI2 for GUI agent apps
if [[ "$IS_TERMINAL" -eq 0 ]]; then
  if ! result="$(python3 "$ROOT/native/linux/steward_atspi.py" --focus-input "$PID" "$WIN_ID")"; then
    echo "$result"
    exit 4
  fi
fi

if [[ "$IS_TERMINAL" -eq 0 && "${#MEDIA_PATHS[@]}" -gt 0 ]]; then
  if ! command -v xclip >/dev/null; then
    echo '{"sent":false,"reason":"media_paste_unavailable"}'
    exit 4
  fi
  for mp in "${MEDIA_PATHS[@]}"; do
    MIME="$(file --mime-type -b "$mp" 2>/dev/null || echo 'application/octet-stream')"
    if [[ "$MIME" == image/* ]]; then
      xclip -selection clipboard -t "$MIME" -i "$mp"
    else
      printf 'file://%s\n' "$mp" | xclip -selection clipboard -t text/uri-list
    fi
    sleep 0.1
    python3 "$CURSOR" key "$PID" "$WIN_ID" ctrl+v
    sleep 0.45
  done
fi

if [[ -n "$MESSAGE" ]]; then
  if command -v xclip >/dev/null 2>&1; then
    PREV="$(xclip -o -selection clipboard 2>/dev/null || true)"
    trap 'printf "%s" "$PREV" | xclip -i -selection clipboard 2>/dev/null || true' EXIT
    printf '%s' "$MESSAGE" | xclip -i -selection clipboard
    sleep 0.08
    if [[ "$IS_TERMINAL" -eq 1 ]]; then
      python3 "$CURSOR" key "$PID" "$WIN_ID" ctrl+shift+v
    else
      python3 "$CURSOR" key "$PID" "$WIN_ID" ctrl+v
    fi
    sleep 0.1
    python3 "$CURSOR" key "$PID" "$WIN_ID" Return
    sleep 0.12
  else
    python3 "$CURSOR" type "$PID" "$WIN_ID" "$MESSAGE"
    python3 "$CURSOR" key "$PID" "$WIN_ID" Return
  fi
elif [[ "${#MEDIA_PATHS[@]}" -gt 0 ]]; then
  python3 "$CURSOR" key "$PID" "$WIN_ID" Return
fi
echo '{"sent":true}'
