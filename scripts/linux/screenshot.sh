#!/usr/bin/env bash
# Usage: screenshot.sh <output-path> [window-id] [max-dim] [quality]
# Captures an X11 window or full screen, shrinks large captures without upscaling,
# and encodes crisp mobile-friendly WebP/JPEG (or lossless PNG when .png is requested).
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"
OUT="${1:?output path required}"
WIN_ID="${2:-}"
MAX_DIM="${3:-0}"
QUALITY="${4:-80}"

EXT="$(printf '%s' "${OUT##*.}" | tr '[:upper:]' '[:lower:]')"

if [[ "$MAX_DIM" == "0" || -z "$MAX_DIM" ]]; then
  if [[ "$EXT" == "webp" || "$EXT" == "jpg" || "$EXT" == "jpeg" ]]; then
    MAX_DIM=1600
  fi
fi

capture_raw() {
  local dest="$1"
  local root
  root="$(cd "$(dirname "$0")/../.." && pwd)"
  python3 "$root/native/linux/steward_cursor.py" hide
  if [[ "$WIN_ID" =~ ^x11-(0x[0-9a-fA-F]+)$ ]] && command -v import >/dev/null 2>&1; then
    if import -window "${BASH_REMATCH[1]}" "$dest" 2>/dev/null && [[ -s "$dest" ]]; then
      return 0
    fi
  fi
  if command -v scrot >/dev/null 2>&1; then
    scrot -o "$dest"
  elif command -v import >/dev/null 2>&1; then
    import -window root "$dest"
  else
    echo "Neither scrot nor ImageMagick import found" >&2
    exit 1
  fi
}

shrink_png_if_needed() {
  local img="$1"
  local max_d="$2"
  if [[ "$max_d" -le 0 ]]; then
    return 0
  fi
  if command -v magick >/dev/null 2>&1; then
    magick "$img" -resize "${max_d}x${max_d}>" "$img" 2>/dev/null || true
  elif command -v convert >/dev/null 2>&1; then
    convert "$img" -resize "${max_d}x${max_d}>" "$img" 2>/dev/null || true
  elif command -v ffmpeg >/dev/null 2>&1; then
    local resized="${img}.resized.png"
    if ffmpeg -y -loglevel error -i "$img" -vf "scale='min(${max_d},iw)':'min(${max_d},ih)':force_original_aspect_ratio=decrease" "$resized" 2>/dev/null && [[ -s "$resized" ]]; then
      mv "$resized" "$img"
    else
      rm -f "$resized"
    fi
  fi
}

if [[ "$EXT" == "png" ]]; then
  capture_raw "$OUT"
  if [[ "$MAX_DIM" -gt 0 ]]; then
    shrink_png_if_needed "$OUT" "$MAX_DIM"
  fi
  echo "$OUT"
  exit 0
fi

TMP_PNG="$(mktemp /tmp/steward-shot-XXXXXX.png)"
trap 'rm -f "$TMP_PNG"' EXIT

capture_raw "$TMP_PNG"
shrink_png_if_needed "$TMP_PNG" "$MAX_DIM"

if [[ "$EXT" == "webp" ]]; then
  if command -v cwebp >/dev/null 2>&1; then
    if cwebp -quiet -q "$QUALITY" -m 4 -sharp_yuv "$TMP_PNG" -o "$OUT" 2>/dev/null && [[ -s "$OUT" ]]; then
      echo "$OUT"
      exit 0
    fi
  fi
  FALLBACK_JPG="${OUT%.webp}.jpg"
  if command -v magick >/dev/null 2>&1 && magick "$TMP_PNG" -quality "$QUALITY" -sampling-factor 4:4:4 "$FALLBACK_JPG" 2>/dev/null && [[ -s "$FALLBACK_JPG" ]]; then
    echo "$FALLBACK_JPG"
    exit 0
  elif command -v convert >/dev/null 2>&1 && convert "$TMP_PNG" -quality "$QUALITY" -sampling-factor 4:4:4 "$FALLBACK_JPG" 2>/dev/null && [[ -s "$FALLBACK_JPG" ]]; then
    echo "$FALLBACK_JPG"
    exit 0
  elif command -v ffmpeg >/dev/null 2>&1 && ffmpeg -y -loglevel error -i "$TMP_PNG" -q:v 4 "$FALLBACK_JPG" 2>/dev/null && [[ -s "$FALLBACK_JPG" ]]; then
    echo "$FALLBACK_JPG"
    exit 0
  fi
  FALLBACK_PNG="${OUT%.webp}.png"
  cp "$TMP_PNG" "$FALLBACK_PNG"
  echo "$FALLBACK_PNG"
  exit 0
fi

if [[ "$EXT" == "jpg" || "$EXT" == "jpeg" ]]; then
  if command -v magick >/dev/null 2>&1 && magick "$TMP_PNG" -quality "$QUALITY" -sampling-factor 4:4:4 "$OUT" 2>/dev/null && [[ -s "$OUT" ]]; then
    echo "$OUT"
    exit 0
  elif command -v convert >/dev/null 2>&1 && convert "$TMP_PNG" -quality "$QUALITY" -sampling-factor 4:4:4 "$OUT" 2>/dev/null && [[ -s "$OUT" ]]; then
    echo "$OUT"
    exit 0
  elif command -v ffmpeg >/dev/null 2>&1 && ffmpeg -y -loglevel error -i "$TMP_PNG" -q:v 4 "$OUT" 2>/dev/null && [[ -s "$OUT" ]]; then
    echo "$OUT"
    exit 0
  fi
  FALLBACK_PNG="${OUT%.*}.png"
  cp "$TMP_PNG" "$FALLBACK_PNG"
  echo "$FALLBACK_PNG"
  exit 0
fi

cp "$TMP_PNG" "$OUT"
echo "$OUT"
