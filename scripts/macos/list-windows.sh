#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"
if [[ -x "$HELPER" ]]; then
  exec "$HELPER" list-windows
fi
# Fallback via AppleScript if Swift helper hasn't been compiled yet
osascript -l JavaScript <<'JXA'
const se = Application("System Events");
const out = [];
for (const proc of se.applicationProcesses.whose({ backgroundOnly: false })()) {
  const appName = proc.name();
  const pid = proc.unixId();
  const focused = proc.frontmost();
  let wins = [];
  try { wins = proc.windows(); } catch (e) {}
  wins.forEach((w, idx) => {
    try {
      const pos = w.position();
      const size = w.size();
      if (size[0] >= 80 && size[1] >= 60) {
        out.push({
          id: `mac-ax-${pid}-${idx}`,
          app: appName,
          bundleId: proc.bundleIdentifier() || "",
          pid,
          title: w.name() || appName,
          x: pos[0], y: pos[1], width: size[0], height: size[1],
          focused
        });
      }
    } catch (e) {}
  });
}
console.log(JSON.stringify(out));
JXA
