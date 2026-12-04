#!/usr/bin/env bash
# Builds a 100% self-contained, shippable native macOS Steward.app bundle at dist/Steward.app
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
APP_DIR="$REPO_ROOT/dist/Steward.app"
CONTENTS="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RES_DIR="$CONTENTS/Resources"
RUNTIME_DIR="$RES_DIR/runtime"
NODE_BIN="$(which node)"
CACHE_DIR="${TMPDIR:-/tmp}/steward-swift-cache"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Steward.app bundle build is macOS-only."
  exit 0
fi

rm -rf "$APP_DIR"
mkdir -p "$CACHE_DIR" "$MACOS_DIR" "$RES_DIR" "$RUNTIME_DIR" "$SCRIPT_DIR/bin"

echo "==> Generating high-resolution macOS squircle AppIcon..."
swiftc -O -module-cache-path "$CACHE_DIR" "$SCRIPT_DIR/GenerateIcon.swift" \
  -framework AppKit \
  -framework CoreGraphics \
  -o "$CACHE_DIR/generate-icon"

"$CACHE_DIR/generate-icon" 128 "$CACHE_DIR/icon-128.png"
"$CACHE_DIR/generate-icon" 192 "$REPO_ROOT/packages/pwa/public/icon-192.png"
"$CACHE_DIR/generate-icon" 256 "$CACHE_DIR/icon-256.png"
"$CACHE_DIR/generate-icon" 512 "$REPO_ROOT/packages/pwa/public/icon-512.png"
"$CACHE_DIR/generate-icon" 1024 "$CACHE_DIR/icon-1024.png"

"$NODE_BIN" -e '
  const fs = require("node:fs");
  const entries = [
    ["ic07", process.argv[1]],
    ["ic08", process.argv[2]],
    ["ic09", process.argv[3]],
    ["ic10", process.argv[4]],
  ];
  const parts = entries.map(([type, file]) => {
    const data = fs.readFileSync(file);
    const hdr = Buffer.alloc(8);
    hdr.write(type, 0, 4, "ascii");
    hdr.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([hdr, data]);
  });
  const body = Buffer.concat(parts);
  const root = Buffer.alloc(8);
  root.write("icns", 0, 4, "ascii");
  root.writeUInt32BE(body.length + 8, 4);
  fs.writeFileSync(process.argv[5], Buffer.concat([root, body]));
' "$CACHE_DIR/icon-128.png" "$CACHE_DIR/icon-256.png" "$REPO_ROOT/packages/pwa/public/icon-512.png" "$CACHE_DIR/icon-1024.png" "$RES_DIR/AppIcon.icns"

echo "==> Building Steward TypeScript packages & React PWA..."
cd "$REPO_ROOT"
npm run build

echo "==> Bundling self-contained runtime (host.mjs, watchdog.mjs, PWA, scripts, skills) into Steward.app..."
ESBUILD_BIN="$REPO_ROOT/node_modules/.bin/esbuild"
CJS_BANNER='import { createRequire as __stewardCreateRequire } from "node:module"; const require = __stewardCreateRequire(import.meta.url);'

"$ESBUILD_BIN" "$REPO_ROOT/packages/host/src/index.ts" \
  --bundle \
  --platform=node \
  --format=esm \
  --target=node20 \
  --banner:js="$CJS_BANNER" \
  --outfile="$RUNTIME_DIR/host.mjs"

"$ESBUILD_BIN" "$REPO_ROOT/packages/watchdog/src/index.ts" \
  --bundle \
  --platform=node \
  --format=esm \
  --target=node20 \
  --banner:js="$CJS_BANNER" \
  --outfile="$RUNTIME_DIR/watchdog.mjs"

mkdir -p "$RUNTIME_DIR/packages/pwa"
cp -R "$REPO_ROOT/packages/pwa/dist" "$RUNTIME_DIR/packages/pwa/dist"
cp -R "$REPO_ROOT/scripts" "$RUNTIME_DIR/scripts"
cp -R "$REPO_ROOT/skills" "$RUNTIME_DIR/skills"
chmod +x "$RUNTIME_DIR/scripts/steward-os.sh" "$RUNTIME_DIR/scripts/steward-tool-guard.mjs" "$RUNTIME_DIR/scripts/macos/"*.sh "$RUNTIME_DIR/scripts/linux/"*.sh

echo "==> Building StewardHelper binary..."
swiftc -O -module-cache-path "$CACHE_DIR" "$SCRIPT_DIR/StewardHelper.swift" \
  -framework AppKit \
  -framework ApplicationServices \
  -framework CoreGraphics \
  -framework Vision \
  -o "$SCRIPT_DIR/bin/steward-helper"
cp "$SCRIPT_DIR/bin/steward-helper" "$MACOS_DIR/steward-helper"

echo "==> Compiling native SwiftUI Steward.app executable..."
swiftc -O -module-cache-path "$CACHE_DIR" "$SCRIPT_DIR/StewardApp.swift" \
  -framework SwiftUI \
  -framework AppKit \
  -framework ApplicationServices \
  -framework CoreGraphics \
  -framework CoreImage \
  -framework Network \
  -framework Security \
  -o "$MACOS_DIR/Steward"

chmod +x "$MACOS_DIR/Steward" "$MACOS_DIR/steward-helper"

cat > "$CONTENTS/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Steward</string>
  <key>CFBundleExecutable</key>
  <string>Steward</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.steward.app</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Steward</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <false/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAccessibilityUsageDescription</key>
  <string>Steward uses Accessibility to read coding agent chat outputs and relay your instructions.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>Steward captures window and screen snapshots for live view and action verification.</string>
</dict>
</plist>
EOF

echo "==> Code-signing Steward.app..."
# Auto-detect Developer ID Application first, then Apple Development, else ad-hoc ("-")
if [[ -n "${STEWARD_CODESIGN_IDENTITY:-}" ]]; then
  SIGN_ID="$STEWARD_CODESIGN_IDENTITY"
else
  DETECTED_ID="$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Developer ID Application:/ {print $2; exit}' || true)"
  if [[ -z "$DETECTED_ID" ]]; then
    DETECTED_ID="$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Apple Development:/ {print $2; exit}' || true)"
  fi
  SIGN_ID="${DETECTED_ID:--}"
fi

ENTITLEMENTS="$SCRIPT_DIR/Steward.entitlements"
if [[ "$SIGN_ID" != "-" ]]; then
  echo "    Using identity: $SIGN_ID (Hardened Runtime + Timestamp)"
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$SIGN_ID" "$MACOS_DIR/steward-helper"
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$SIGN_ID" "$APP_DIR"
else
  echo "    No Apple Developer certificate accessible; falling back to ad-hoc signature."
  codesign --force --deep --identifier com.steward.app --sign - "$APP_DIR"
fi

echo ""
echo "Built 100% self-contained macOS app: $APP_DIR"
echo "Bundle size: $(du -sh "$APP_DIR" | awk '{print $1}')"
echo "Launch with:  open \"$APP_DIR\""
echo "Ship/Install: cp -R \"$APP_DIR\" /Applications/Steward.app"
