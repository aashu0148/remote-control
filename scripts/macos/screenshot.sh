#!/usr/bin/env bash
# Usage: screenshot.sh <output-path> [window-id] [max-dim] [quality]
# Captures a specific window (mac-<CGWindowNumber>) or full screen (when window-id is empty/fullscreen),
# downscales Retina captures without upscaling, and encodes crisp mobile-friendly WebP (with JPEG fallback) or PNG.
# IMPORTANT: Never silently falls back to full-screen capture when a specific window-id was requested!
set -euo pipefail
OUT="${1:?output path required}"
WIN_ID="${2:-}"
MAX_DIM="${3:-0}"
QUALITY="${4:-80}"

EXT="$(printf '%s' "${OUT##*.}" | tr '[:upper:]' '[:lower:]')"

# Default to 1600px max dimension for compressed formats if caller didn't specify
if [[ "$MAX_DIM" == "0" || -z "$MAX_DIM" ]]; then
  if [[ "$EXT" == "webp" || "$EXT" == "jpg" || "$EXT" == "jpeg" ]]; then
    MAX_DIM=1600
  fi
fi

file_size_bytes() {
  stat -f%z "$1" 2>/dev/null || echo 0
}

# The host suppresses new marker frames until the display has settled. A single
# window capture already excludes the separate, nonactivating cursor panel.
hide_cursor_for_capture() {
  local base="${STEWARD_LOCAL_URL:-http://127.0.0.1:8443}"
  local auth="${STEWARD_INTERNAL_TOKEN:-}"
  local token_file="${STEWARD_HOME:-$HOME/.steward}/.internal-token"
  [[ "$base" =~ ^http://(127\.0\.0\.1|localhost):[0-9]+$ ]] || return 0
  if [[ -z "$auth" && -r "$token_file" ]]; then
    auth="$(<"$token_file")"
  fi
  [[ -n "$auth" ]] || return 0
  printf 'x-steward-internal-token: %s\n' "$auth" |
    curl -fs --max-time 0.5 --noproxy '*' -H @- -X POST "$base/internal/cursor/hide" -o /dev/null || true
}

capture_raw() {
  local dest="$1"
  if [[ -z "$WIN_ID" || "$WIN_ID" == "fullscreen" ]]; then
    hide_cursor_for_capture
    screencapture -x "$dest"
    if [[ ! -s "$dest" || "$(file_size_bytes "$dest")" -lt 200 ]]; then
      echo "Full-screen capture produced empty image (check Screen Recording permission)." >&2
      return 1
    fi
    return 0
  fi

  if [[ "$WIN_ID" =~ ^mac-([0-9]+)$ ]]; then
    local cg_id="${BASH_REMATCH[1]}"
    for attempt in 1 2; do
      if screencapture -x -o -l "$cg_id" "$dest" 2>/dev/null && [[ -s "$dest" && "$(file_size_bytes "$dest")" -ge 200 ]]; then
        return 0
      fi
      if [[ "$attempt" -eq 1 ]]; then
        sleep 0.35
      fi
    done
    echo "Could not capture window ${WIN_ID} (window may be minimized, closed, or on another macOS Desktop/Space)." >&2
    return 1
  fi

  echo "Unsupported window id for macOS capture: ${WIN_ID}" >&2
  return 1
}

shrink_if_needed() {
  local img="$1"
  local max_d="$2"
  if [[ "$max_d" -le 0 ]]; then
    return 0
  fi
  local dims w h
  dims="$(sips -g pixelWidth -g pixelHeight "$img" 2>/dev/null || true)"
  w="$(printf '%s\n' "$dims" | awk '/pixelWidth:/{print $2}')"
  h="$(printf '%s\n' "$dims" | awk '/pixelHeight:/{print $2}')"
  if [[ -n "$w" && -n "$h" ]] && (( w > max_d || h > max_d )); then
    sips -Z "$max_d" "$img" >/dev/null 2>&1 || true
  fi
}

# Pure PNG output (e.g. OCR callers passing .png)
if [[ "$EXT" == "png" ]]; then
  capture_raw "$OUT"
  if [[ "$MAX_DIM" -gt 0 ]]; then
    shrink_if_needed "$OUT" "$MAX_DIM"
  fi
  echo "$OUT"
  exit 0
fi

TMP_PNG="$(mktemp /tmp/steward-shot-XXXXXX.png)"
trap 'rm -f "$TMP_PNG"' EXIT

capture_raw "$TMP_PNG"
shrink_if_needed "$TMP_PNG" "$MAX_DIM"

# WebP output (sharp_yuv preserves crisp colored IDE/terminal text at ~80-180 KB)
if [[ "$EXT" == "webp" ]]; then
  if command -v cwebp >/dev/null 2>&1; then
    if cwebp -quiet -q "$QUALITY" -m 4 -sharp_yuv "$TMP_PNG" -o "$OUT" 2>/dev/null && [[ -s "$OUT" ]]; then
      echo "$OUT"
      exit 0
    fi
  fi
  # Clean zero-dependency fallback to JPEG via built-in macOS sips
  FALLBACK_JPG="${OUT%.webp}.jpg"
  if sips -s format jpeg -s formatOptions "$QUALITY" "$TMP_PNG" --out "$FALLBACK_JPG" >/dev/null 2>&1 && [[ -s "$FALLBACK_JPG" ]]; then
    echo "$FALLBACK_JPG"
    exit 0
  fi
  # Last-resort PNG fallback
  FALLBACK_PNG="${OUT%.webp}.png"
  cp "$TMP_PNG" "$FALLBACK_PNG"
  echo "$FALLBACK_PNG"
  exit 0
fi

# JPEG output via built-in macOS sips
if [[ "$EXT" == "jpg" || "$EXT" == "jpeg" ]]; then
  if sips -s format jpeg -s formatOptions "$QUALITY" "$TMP_PNG" --out "$OUT" >/dev/null 2>&1 && [[ -s "$OUT" ]]; then
    echo "$OUT"
    exit 0
  fi
  cp "$TMP_PNG" "$OUT"
  echo "$OUT"
  exit 0
fi

# Any other extension: copy raw capture
cp "$TMP_PNG" "$OUT"
echo "$OUT"
