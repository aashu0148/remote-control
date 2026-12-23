#!/usr/bin/env bash
# Builds a 100% self-contained, shippable native macOS Steward.app bundle at dist/Steward.app
# Embeds Sparkle.framework automatically when present in .build-tools/sparkle (or SPARKLE_DIR).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
APP_DISPLAY_NAME="${STEWARD_APP_NAME:-Steward}"
APP_BUNDLE_ID="${STEWARD_BUNDLE_ID:-com.steward.app}"
APP_DIR="${STEWARD_APP_OUT:-$REPO_ROOT/dist/Steward.app}"
CONTENTS="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS/MacOS"
FRAMEWORKS_DIR="$CONTENTS/Frameworks"
RES_DIR="$CONTENTS/Resources"
RUNTIME_DIR="$RES_DIR/runtime"
NODE_BIN="$(which node)"
CACHE_DIR="/tmp/steward-swift-cache"

APP_VERSION="${STEWARD_VERSION:-$("$NODE_BIN" -e 'console.log(require(process.argv[1]).version)' "$REPO_ROOT/package.json")}"
BUILD_NUMBER="${STEWARD_BUILD_NUMBER:-$(date +%Y%m%d%H%M)}"
EMBED_SPARKLE="${EMBED_SPARKLE:-1}"
SKIP_NPM_BUILD="${SKIP_NPM_BUILD:-0}"
SPARKLE_DIR="${SPARKLE_DIR:-$REPO_ROOT/.build-tools/sparkle}"
SPARKLE_FEED_URL="${SPARKLE_FEED_URL:-https://github.com/aashu0148/remote-control/releases/latest/download/appcast.xml}"
SPARKLE_PUBLIC_ED_KEY="${SPARKLE_PUBLIC_ED_KEY:-}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Steward.app bundle build is macOS-only."
  exit 0
fi

rm -rf "$APP_DIR"
mkdir -p "$CACHE_DIR" "$MACOS_DIR" "$FRAMEWORKS_DIR" "$RES_DIR" "$RUNTIME_DIR" "$SCRIPT_DIR/bin"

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

if [[ "$SKIP_NPM_BUILD" != "1" ]] || [[ ! -d "$REPO_ROOT/packages/pwa/dist" ]]; then
  echo "==> Building Steward TypeScript packages & React PWA..."
  cd "$REPO_ROOT"
  npm run build
else
  echo "==> Skipping npm run build (SKIP_NPM_BUILD=1)..."
  cd "$REPO_ROOT"
fi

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
chmod +x "$RUNTIME_DIR/scripts/steward-os.sh" "$RUNTIME_DIR/scripts/steward-tool-guard.mjs" "$RUNTIME_DIR/scripts/lib/"*.mjs "$RUNTIME_DIR/scripts/macos/"*.sh "$RUNTIME_DIR/scripts/macos/"*.mjs "$RUNTIME_DIR/scripts/linux/"*.sh

echo "==> Building StewardHelper binary..."
swiftc -O -module-cache-path "$CACHE_DIR" \
  "$SCRIPT_DIR/StewardHelper.swift" \
  "$SCRIPT_DIR/StewardHelperSocket.swift" \
  "$SCRIPT_DIR/StewardHelperLive.swift" \
  -framework AppKit \
  -framework ApplicationServices \
  -framework CoreGraphics \
  -framework ImageIO \
  -framework IOKit \
  -framework ScreenCaptureKit \
  -framework UniformTypeIdentifiers \
  -framework Vision \
  -o "$SCRIPT_DIR/bin/steward-helper"
cp "$SCRIPT_DIR/bin/steward-helper" "$MACOS_DIR/steward-helper"

echo "==> Building StewardSleepGuard binary..."
swiftc -O -module-cache-path "$CACHE_DIR" "$SCRIPT_DIR/StewardSleepGuard.swift" \
  -framework Foundation \
  -framework IOKit \
  -o "$SCRIPT_DIR/bin/steward-sleep-guard"
cp "$SCRIPT_DIR/bin/steward-sleep-guard" "$MACOS_DIR/steward-sleep-guard"

echo "==> Building StewardStream (ScreenCaptureKit + VideoToolbox) binary..."
swiftc -O -module-cache-path "$CACHE_DIR" "$SCRIPT_DIR/StewardStream.swift" \
  -framework AppKit \
  -framework CoreGraphics \
  -framework CoreImage \
  -framework CoreMedia \
  -framework CoreVideo \
  -framework ImageIO \
  -framework ScreenCaptureKit \
  -framework VideoToolbox \
  -o "$SCRIPT_DIR/bin/steward-stream"
cp "$SCRIPT_DIR/bin/steward-stream" "$MACOS_DIR/steward-stream"

if [[ "${REBUILD_STT:-0}" == "1" ]] || [[ ! -x "$SCRIPT_DIR/bin/steward-stt" ]] || [[ "$SCRIPT_DIR/stt/Sources/StewardSTT/StewardSTTCLI.swift" -nt "$SCRIPT_DIR/bin/steward-stt" ]] || [[ "$SCRIPT_DIR/stt/Package.swift" -nt "$SCRIPT_DIR/bin/steward-stt" ]]; then
  echo "==> Building StewardSTT (FluidAudio Parakeet + WhisperKit) binary..."
  (cd "$SCRIPT_DIR/stt" && swift build -c release)
  cp "$SCRIPT_DIR/stt/.build/release/steward-stt" "$SCRIPT_DIR/bin/steward-stt"
else
  echo "==> Reusing up-to-date StewardSTT binary..."
fi
cp "$SCRIPT_DIR/bin/steward-stt" "$MACOS_DIR/steward-stt"

SWIFT_EXTRA_FLAGS=()
HAS_SPARKLE=0
if [[ "$EMBED_SPARKLE" == "1" ]] && [[ -d "$SPARKLE_DIR/Sparkle.framework" ]]; then
  echo "==> Embedding Sparkle.framework for auto-updates..."
  ditto "$SPARKLE_DIR/Sparkle.framework" "$FRAMEWORKS_DIR/Sparkle.framework"
  SWIFT_EXTRA_FLAGS+=(
    -F "$FRAMEWORKS_DIR"
    -framework Sparkle
    -Xlinker -rpath -Xlinker @executable_path/../Frameworks
  )
  HAS_SPARKLE=1
fi

echo "==> Compiling native SwiftUI Steward.app executable (v${APP_VERSION}, build ${BUILD_NUMBER})..."
swiftc -O -module-cache-path "$CACHE_DIR" \
  "$SCRIPT_DIR/StewardOverlayWindow.swift" \
  "$SCRIPT_DIR/StewardApp.swift" \
  -framework SwiftUI \
  -framework AppKit \
  -framework ApplicationServices \
  -framework CoreGraphics \
  -framework CoreImage \
  -framework Network \
  -framework Security \
  -framework ServiceManagement \
  ${SWIFT_EXTRA_FLAGS[@]+"${SWIFT_EXTRA_FLAGS[@]}"} \
  -o "$MACOS_DIR/Steward"

chmod +x "$MACOS_DIR/Steward" "$MACOS_DIR/steward-helper" "$MACOS_DIR/steward-sleep-guard" "$MACOS_DIR/steward-stream" "$MACOS_DIR/steward-stt"

SPARKLE_PLIST_BLOCK=""
if [[ "$HAS_SPARKLE" == "1" ]]; then
  SPARKLE_PLIST_BLOCK=$(cat <<SPK
  <key>SUFeedURL</key>
  <string>${SPARKLE_FEED_URL}</string>
  <key>SUEnableAutomaticChecks</key>
  <true/>
  <key>SUScheduledCheckInterval</key>
  <integer>86400</integer>
SPK
)
  if [[ -n "$SPARKLE_PUBLIC_ED_KEY" ]]; then
    SPARKLE_PLIST_BLOCK="${SPARKLE_PLIST_BLOCK}
  <key>SUPublicEDKey</key>
  <string>${SPARKLE_PUBLIC_ED_KEY}</string>"
  fi
fi

cat > "$CONTENTS/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_DISPLAY_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>Steward</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>${APP_BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_DISPLAY_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${BUILD_NUMBER}</string>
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
${SPARKLE_PLIST_BLOCK}
</dict>
</plist>
EOF

echo "==> Code-signing Steward.app..."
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
  if [[ "$HAS_SPARKLE" == "1" ]]; then
    SPK_FW="$FRAMEWORKS_DIR/Sparkle.framework"
    for item in \
      "$SPK_FW/Versions/B/XPCServices/Installer.xpc" \
      "$SPK_FW/Versions/B/XPCServices/Downloader.xpc" \
      "$SPK_FW/Versions/B/Autoupdate" \
      "$SPK_FW/Versions/B/Updater.app" \
      "$SPK_FW"; do
      if [[ -e "$item" ]]; then
        codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$item"
      fi
    done
  fi
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$SIGN_ID" "$MACOS_DIR/steward-helper"
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$SIGN_ID" "$MACOS_DIR/steward-sleep-guard"
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$SIGN_ID" "$MACOS_DIR/steward-stream"
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$SIGN_ID" "$MACOS_DIR/steward-stt"
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$SIGN_ID" "$APP_DIR"
else
  echo "    No Apple Developer certificate accessible; falling back to ad-hoc signature."
  codesign --force --deep --identifier "$APP_BUNDLE_ID" --sign - "$APP_DIR"
fi

echo ""
echo "Built 100% self-contained macOS app: $APP_DIR (v${APP_VERSION}, Sparkle=${HAS_SPARKLE})"
echo "Bundle size: $(du -sh "$APP_DIR" | awk '{print $1}')"
