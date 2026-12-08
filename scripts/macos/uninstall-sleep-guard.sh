#!/usr/bin/env bash
# Uninstalls Steward's lid-closed keep-awake guard and restores normal macOS sleep behavior.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  exit 0
fi

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Must run as root (via sudo or macOS Administrator prompt)." >&2
  exit 1
fi

/usr/bin/pmset -a disablesleep 0 >/dev/null 2>&1 || true
rm -f /etc/sudoers.d/steward-keepawake
rm -f /usr/local/libexec/steward-sleep-guard
rm -f /Library/LaunchDaemons/com.steward.sleep-reset.plist

echo "Uninstalled Steward lid-closed keep-awake guard and restored normal sleep."
