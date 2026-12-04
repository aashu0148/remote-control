#!/usr/bin/env bash
# Optional: Notarize and staple dist/Steward.app with Apple Notary Service so any Mac
# can open Steward.app downloaded over the internet with zero Gatekeeper warnings.
#
# Prereq (one-time):
#   xcrun notarytool store-credentials "steward-notary" \
#     --apple-id "YOUR_APPLE_ID" --team-id "XU2ACNS4J6" --password "APP_SPECIFIC_PASSWORD"
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP_DIR="$REPO_ROOT/dist/Steward.app"
ZIP_PATH="/tmp/Steward-notarize.zip"
PROFILE="${NOTARY_PROFILE:-steward-notary}"

if [[ ! -d "$APP_DIR" ]]; then
  echo "Missing $APP_DIR — run npm run build:app first." >&2
  exit 1
fi

echo "==> Zipping $APP_DIR for Apple notarization..."
rm -f "$ZIP_PATH"
ditto -c -k --keepParent "$APP_DIR" "$ZIP_PATH"

echo "==> Submitting to Apple Notary Service (profile: $PROFILE)..."
xcrun notarytool submit "$ZIP_PATH" --keychain-profile "$PROFILE" --wait

echo "==> Stapling notarization ticket to $APP_DIR..."
xcrun stapler staple "$APP_DIR"
xcrun stapler validate "$APP_DIR"
rm -f "$ZIP_PATH"

echo "Done! $APP_DIR is Developer ID signed, hardened, notarized, and stapled."
