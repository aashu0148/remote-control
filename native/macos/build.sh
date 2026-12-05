#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="$SCRIPT_DIR/bin"
mkdir -p "$OUT_DIR"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Skipping macOS native Swift build on non-macOS host."
  exit 0
fi

CACHE_DIR="${TMPDIR:-/tmp}/steward-swift-cache"
mkdir -p "$CACHE_DIR"

echo "Compiling steward-helper..."
swiftc -O -module-cache-path "$CACHE_DIR" "$SCRIPT_DIR/StewardHelper.swift" \
  -framework AppKit \
  -framework ApplicationServices \
  -framework CoreGraphics \
  -framework Vision \
  -o "$OUT_DIR/steward-helper"

echo "Compiling steward-banner..."
swiftc -O -module-cache-path "$CACHE_DIR" "$SCRIPT_DIR/StewardBanner.swift" \
  -framework AppKit \
  -o "$OUT_DIR/steward-banner"

echo "Compiling steward-stream..."
swiftc -O -module-cache-path "$CACHE_DIR" "$SCRIPT_DIR/StewardStream.swift" \
  -framework AppKit \
  -framework CoreGraphics \
  -framework CoreImage \
  -framework CoreMedia \
  -framework CoreVideo \
  -framework ImageIO \
  -framework ScreenCaptureKit \
  -framework VideoToolbox \
  -o "$OUT_DIR/steward-stream"

chmod +x "$OUT_DIR/steward-helper" "$OUT_DIR/steward-banner" "$OUT_DIR/steward-stream"
echo "Built macOS native binaries in $OUT_DIR"
