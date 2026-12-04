#!/usr/bin/env bash
# Creates a dedicated non-sudo Linux OS user ("steward") for running Steward safely.
set -euo pipefail

USERNAME="${1:-steward}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run with sudo: sudo bash deploy/linux/create-steward-user.sh [username]"
  exit 1
fi

if id "$USERNAME" >/dev/null 2>&1; then
  echo "User '$USERNAME' already exists."
else
  # Standard non-sudo user (intentionally NOT in sudo/wheel group)
  useradd -m -s /bin/bash "$USERNAME"
  passwd "$USERNAME"
  echo "Created dedicated non-sudo Linux user '$USERNAME'."
fi

loginctl enable-linger "$USERNAME" || true
echo ""
echo "Next steps:"
echo "  1. Configure your X11 display manager (LightDM/GDM) for Auto-Login as '$USERNAME'."
echo "  2. Sign into Claude CLI as '$USERNAME' (keep production/payment credentials off the host)."
echo "  3. Run: bash deploy/linux/setup-host.sh as '$USERNAME'."
