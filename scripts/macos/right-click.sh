#!/usr/bin/env bash
# Usage: right-click.sh <x> <y>
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
exec "$ROOT/native/macos/bin/steward-helper" right-click "$1" "$2"
