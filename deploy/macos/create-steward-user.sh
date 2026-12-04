#!/usr/bin/env bash
# Creates a dedicated non-admin macOS OS user ("steward") for running Steward safely
# without exposing your personal admin password or personal accounts.
set -euo pipefail

USERNAME="${1:-steward}"
REALNAME="${2:-Steward Operator}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run with sudo: sudo bash deploy/macos/create-steward-user.sh [username]"
  exit 1
fi

if id "$USERNAME" >/dev/null 2>&1; then
  echo "User '$USERNAME' already exists."
else
  # Standard (non-admin) user — intentionally NOT added to the 'admin' group
  sysadminctl -addUser "$USERNAME" -fullName "$REALNAME" -password -
  echo "Created dedicated non-admin macOS user '$USERNAME'."
fi

echo ""
echo "Next steps:"
echo "  1. Enable Auto-Login for '$USERNAME' in System Settings -> Users & Groups."
echo "  2. Sign into Claude CLI under '$USERNAME' (without production/payment secrets)."
echo "  3. Grant Accessibility & Screen Recording permissions to Node & steward-helper under '$USERNAME'."
echo "  4. Run: bash deploy/macos/setup-host.sh as '$USERNAME'."
