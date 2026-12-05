#!/usr/bin/env bash
# Usage: ide-action.sh <action> <agent-kind> <pid> <app-name> <window-id> [bundle-id] [extra-json]
# Direct per-app IDE quick-action dispatcher (no AI agent!).
set -euo pipefail
ACTION="${1:?action required}"
AGENT_KIND="${2:?agent-kind required}"
PID="${3:?pid required}"
APP="${4:?app required}"
WIN_ID="${5:-}"
BUNDLE_ID="${6:-}"
EXTRA_JSON="${7:-}"
if [[ -z "$EXTRA_JSON" ]]; then
  EXTRA_JSON="{}"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

PAYLOAD="$(node -e '
  const [action, agentKind, pidStr, app, windowId, bundleId, extraRaw] = process.argv.slice(1);
  let extra = {};
  try { extra = extraRaw ? JSON.parse(extraRaw) : {}; } catch {}
  console.log(JSON.stringify({
    ...extra,
    action,
    agentKind,
    pid: Number(pidStr),
    app,
    windowId,
    bundleId,
  }));
' "$ACTION" "$AGENT_KIND" "$PID" "$APP" "$WIN_ID" "$BUNDLE_ID" "$EXTRA_JSON")"

exec node "$SCRIPT_DIR/ide-adapters.mjs" "$PAYLOAD"
