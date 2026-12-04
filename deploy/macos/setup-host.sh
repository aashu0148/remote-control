#!/usr/bin/env bash
# macOS Host Setup & Hardening Script for Steward
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STEWARD_HOME="${STEWARD_HOME:-$HOME/.steward}"
NODE_BIN="$(which node)"
LAUNCH_AGENTS="$HOME/Library/LaunchAgents"

echo "==> Building Steward workspace & macOS native binaries..."
cd "$REPO_ROOT"
npm run build:native
npm run build

mkdir -p "$STEWARD_HOME" "$LAUNCH_AGENTS"

# Ensure internal token exists
TOKEN_FILE="$STEWARD_HOME/.internal-token"
if [[ ! -f "$TOKEN_FILE" ]]; then
  openssl rand -hex 24 > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
fi
INTERNAL_TOKEN="$(cat "$TOKEN_FILE")"

render_plist() {
  local tpl="$1"
  local dest="$2"
  sed \
    -e "s|__NODE_BIN__|$NODE_BIN|g" \
    -e "s|__REPO_ROOT__|$REPO_ROOT|g" \
    -e "s|__STEWARD_HOME__|$STEWARD_HOME|g" \
    -e "s|__INTERNAL_TOKEN__|$INTERNAL_TOKEN|g" \
    "$tpl" > "$dest"
}

render_plist "$REPO_ROOT/deploy/macos/com.steward.host.plist.tpl" "$LAUNCH_AGENTS/com.steward.host.plist"
render_plist "$REPO_ROOT/deploy/macos/com.steward.watchdog.plist.tpl" "$LAUNCH_AGENTS/com.steward.watchdog.plist"
render_plist "$REPO_ROOT/deploy/macos/com.steward.banner.plist.tpl" "$LAUNCH_AGENTS/com.steward.banner.plist"

echo "==> Installed LaunchAgents in $LAUNCH_AGENTS"
echo "    Load with:"
echo "      launchctl bootstrap gui/\$(id -u) $LAUNCH_AGENTS/com.steward.watchdog.plist"
echo "      launchctl bootstrap gui/\$(id -u) $LAUNCH_AGENTS/com.steward.host.plist"
echo "      launchctl bootstrap gui/\$(id -u) $LAUNCH_AGENTS/com.steward.banner.plist"
echo ""
echo "==> Recommended macOS always-on host checklist (run with sudo as needed):"
echo "  1. Disable sleep & display sleep:"
echo "       sudo pmset -a sleep 0 displaysleep 0 disksleep 0 autorestart 1 womp 1"
echo "  2. Enable macOS Screen Sharing (VNC on localhost:5900) for noVNC live view:"
echo "       System Settings -> General -> Sharing -> Screen Sharing (ON)"
echo "  3. Expose Steward over Tailscale HTTPS (required for PWA Install, Passkeys/Face ID & Web Push):"
echo "       tailscale serve --bg https / http://127.0.0.1:8443"
echo "  4. Grant Accessibility & Screen Recording permissions to:"
echo "       $NODE_BIN and $REPO_ROOT/native/macos/bin/steward-helper"
echo "  5. For a headless Mac, attach an HDMI/USB-C dummy display plug and enable Auto-Login for your dedicated non-admin steward user."
