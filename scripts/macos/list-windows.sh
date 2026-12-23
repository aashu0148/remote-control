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
      let minimized = false;
      try { minimized = Boolean(w.attributes.byName("AXMinimized").value()); } catch (e) {}
      let docPath = null;
      try {
        const rawDoc = String(w.attributes.byName("AXDocument").value() || "");
        if (rawDoc.startsWith("file://")) docPath = decodeURIComponent(rawDoc.replace(/^file:\/\//, ""));
        else if (rawDoc.startsWith("/")) docPath = rawDoc;
      } catch (e) {}
      if (minimized || (size[0] >= 80 && size[1] >= 60)) {
        out.push({
          id: `mac-ax-${pid}-${idx}`,
          app: appName,
          bundleId: proc.bundleIdentifier() || "",
          pid,
          title: w.name() || appName,
          x: pos[0], y: pos[1], width: size[0], height: size[1],
          focused: focused && idx === 0 && !minimized,
          onCurrentSpace: !minimized,
          minimized,
          documentPath: docPath
        });
      }
    } catch (e) {}
  });
}
console.log(JSON.stringify(out));
JXA
