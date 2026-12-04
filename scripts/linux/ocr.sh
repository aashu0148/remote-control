#!/usr/bin/env bash
# Usage: ocr.sh <image-path>
set -euo pipefail
IMG="${1:?image path required}"
if command -v tesseract >/dev/null 2>&1; then
  exec tesseract "$IMG" stdout --oem 1 --psm 6 2>/dev/null
else
  echo ""
fi
