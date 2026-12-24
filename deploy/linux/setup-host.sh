#!/usr/bin/env bash
# Linux X11 Host Setup & Hardening Script for Steward
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STEWARD_HOME="${STEWARD_HOME:-$HOME/.steward}"
NODE_BIN="$(which node)"
UNIT_DIR="$HOME/.config/systemd/user"

echo "==> Checking Linux X11 dependencies..."
MISSING=()
for bin in wmctrl xdotool scrot xclip xprintidle x11vnc tesseract python3; do
  command -v "$bin" >/dev/null 2>&1 || MISSING+=("$bin")
done
python3 -c 'import gi, cairo, pyatspi; gi.require_foreign("cairo")' 2>/dev/null || MISSING+=("GTK drawing or AT-SPI bindings")
if [[ ${#MISSING[@]} -gt 0 ]]; then
  echo "Missing recommended X11 packages: ${MISSING[*]}"
  echo "Install on Debian/Ubuntu: sudo apt install -y wmctrl xdotool scrot xclip xprintidle x11vnc tesseract-ocr python3-pyatspi python3-gi python3-gi-cairo gir1.2-gtk-3.0"
fi

echo "==> Building Steward workspace..."
cd "$REPO_ROOT"
npm run build

mkdir -p "$STEWARD_HOME" "$UNIT_DIR"
TOKEN_FILE="$STEWARD_HOME/.internal-token"
if [[ ! -f "$TOKEN_FILE" ]]; then
  openssl rand -hex 24 > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
fi
INTERNAL_TOKEN="$(cat "$TOKEN_FILE")"

for svc in steward-host steward-watchdog steward-banner; do
  sed \
    -e "s|__NODE_BIN__|$NODE_BIN|g" \
    -e "s|__REPO_ROOT__|$REPO_ROOT|g" \
    -e "s|__STEWARD_HOME__|$STEWARD_HOME|g" \
    -e "s|__INTERNAL_TOKEN__|$INTERNAL_TOKEN|g" \
    "$REPO_ROOT/deploy/linux/${svc}.service.tpl" > "$UNIT_DIR/${svc}.service"
done

cat > "$UNIT_DIR/steward-x11vnc.service" <<'EOF'
[Unit]
Description=Steward Local-Only X11 VNC Server (for noVNC view-only live view)
After=graphical-session.target

[Service]
Type=simple
Environment=DISPLAY=:0
ExecStart=/usr/bin/x11vnc -display :0 -localhost -rfbport 5900 -forever -shared -viewonly -noxdamage
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF

echo "==> Installed systemd user units in $UNIT_DIR"
echo "    Enable and start:"
echo "      sudo loginctl enable-linger \"\$USER\""
echo "      systemctl --user daemon-reload"
echo "      systemctl --user enable --now steward-watchdog steward-host steward-banner steward-x11vnc"
echo "    Expose over Tailscale HTTPS:"
echo "      tailscale serve --bg http://127.0.0.1:8443"
echo "    Disable X11 sleep/screensaver:"
echo "      xset s off && xset -dpms && xset s noblank"
