#!/usr/bin/env bash
# One-time privileged installer for Steward's crash-safe lid-closed keep-awake guard.
# Installs:
#   1. /usr/local/libexec/steward-sleep-guard (root:wheel 0755)
#   2. /etc/sudoers.d/steward-keepawake (root:wheel 0440, validated via visudo -cf)
#   3. /Library/LaunchDaemons/com.steward.sleep-reset.plist (boot safety reset)
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "steward-sleep-guard is macOS-only." >&2
  exit 1
fi

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Must run as root (via sudo or macOS Administrator prompt)." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

SRC_BIN="${1:-$REPO_ROOT/native/macos/bin/steward-sleep-guard}"
TARGET_USER="${2:-${SUDO_USER:-}}"

if [[ -z "$TARGET_USER" || "$TARGET_USER" == "root" ]]; then
  TARGET_USER="$(stat -f '%Su' /dev/console 2>/dev/null || true)"
fi

if [[ -z "$TARGET_USER" || ! "$TARGET_USER" =~ ^[a-zA-Z0-9._-]+$ ]]; then
  echo "Invalid target username: '$TARGET_USER'" >&2
  exit 1
fi

if ! id -u "$TARGET_USER" >/dev/null 2>&1; then
  echo "User '$TARGET_USER' does not exist." >&2
  exit 1
fi

if [[ ! -f "$SRC_BIN" || ! -x "$SRC_BIN" ]]; then
  echo "Sleep guard binary not found or not executable: $SRC_BIN" >&2
  exit 1
fi

DEST_DIR="/usr/local/libexec"
DEST_BIN="$DEST_DIR/steward-sleep-guard"
SUDOERS_FILE="/etc/sudoers.d/steward-keepawake"
PLIST_FILE="/Library/LaunchDaemons/com.steward.sleep-reset.plist"

mkdir -p "$DEST_DIR"
chown root:wheel "$DEST_DIR"
chmod 755 "$DEST_DIR"

# Install root-owned binary atomically
TMP_BIN="$(mktemp "$DEST_DIR/.steward-sleep-guard.XXXXXX")"
cp "$SRC_BIN" "$TMP_BIN"
chown root:wheel "$TMP_BIN"
chmod 755 "$TMP_BIN"
xattr -dr com.apple.quarantine "$TMP_BIN" 2>/dev/null || true
mv -f "$TMP_BIN" "$DEST_BIN"

# Write and validate narrow sudoers rule (only ping, release, and hold <numeric-pid>)
mkdir -p /etc/sudoers.d
TMP_SUDOERS="$(mktemp /tmp/steward-keepawake.XXXXXX)"
trap 'rm -f "$TMP_SUDOERS"' EXIT
cat > "$TMP_SUDOERS" <<EOF
# Managed by Steward — allows passwordless clamshell sleep guard only
${TARGET_USER} ALL=(root) NOPASSWD: ${DEST_BIN} ping
${TARGET_USER} ALL=(root) NOPASSWD: ${DEST_BIN} release
${TARGET_USER} ALL=(root) NOPASSWD: ${DEST_BIN} hold [0-9]*
EOF
chown root:wheel "$TMP_SUDOERS"
chmod 440 "$TMP_SUDOERS"
/usr/sbin/visudo -cf "$TMP_SUDOERS" >/dev/null
mv -f "$TMP_SUDOERS" "$SUDOERS_FILE"
chown root:wheel "$SUDOERS_FILE"
chmod 440 "$SUDOERS_FILE"

# Install boot-time safety reset LaunchDaemon so power loss / panic never leaves SleepDisabled=1
cat > "$PLIST_FILE" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.steward.sleep-reset</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/pmset</string>
    <string>-a</string>
    <string>disablesleep</string>
    <string>0</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
EOF
chown root:wheel "$PLIST_FILE"
chmod 644 "$PLIST_FILE"

# Ensure normal sleep state right now
/usr/bin/pmset -a disablesleep 0 >/dev/null 2>&1 || true

echo "Installed Steward lid-closed keep-awake guard for user '${TARGET_USER}'."
