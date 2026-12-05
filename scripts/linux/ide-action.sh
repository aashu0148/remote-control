#!/usr/bin/env bash
# Linux stub for ide-action.sh
set -euo pipefail
ACTION="${1:-unknown}"
AGENT_KIND="${2:-unknown}"
echo "{\"ok\":false,\"verified\":false,\"action\":\"$ACTION\",\"adapter\":\"$AGENT_KIND\",\"error\":\"Direct IDE quick-action adapters are currently implemented for macOS.\"}"
exit 1
