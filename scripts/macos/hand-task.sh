#!/usr/bin/env bash
# Usage: hand-task.sh <target-query-or-window-id> <message> [--new-chat] [--panel <claude|codex|auto>] [--chat <title>] [--media <json-array>]
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$SCRIPT_DIR/../lib/fast-flows.mjs" hand-task "$@"
