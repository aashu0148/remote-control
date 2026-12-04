#!/usr/bin/env bash
# Linux X11 window inventory via wmctrl + xdotool
set -euo pipefail
export DISPLAY="${DISPLAY:-:0}"

ACTIVE_HEX="$(xdotool getactivewindow 2>/dev/null | xargs -I{} printf '0x%08x' {} 2>/dev/null || echo "")"

if ! command -v wmctrl >/dev/null 2>&1; then
  echo "[]"
  exit 0
fi

wmctrl -lpGx | node -e '
const fs = require("node:fs");
const active = (process.argv[1] || "").toLowerCase();
const input = fs.readFileSync(0, "utf8").trim();
if (!input) { console.log("[]"); process.exit(0); }
const out = [];
for (const line of input.split("\n")) {
  const m = line.match(/^(0x[0-9a-f]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+\S+\s*(.*)$/i);
  if (!m) continue;
  const [, wid, , pidStr, xStr, yStr, wStr, hStr, wmClass, title] = m;
  const width = Number(wStr), height = Number(hStr);
  if (width < 80 || height < 60) continue;
  const app = (wmClass.split(".").pop() || wmClass || "Unknown").trim();
  if (app.toLowerCase().includes("steward")) continue;
  out.push({
    id: `x11-${wid.toLowerCase()}`,
    app,
    bundleId: wmClass,
    pid: Number(pidStr),
    title: (title || app).trim(),
    x: Number(xStr),
    y: Number(yStr),
    width,
    height,
    focused: wid.toLowerCase() === active
  });
}
console.log(JSON.stringify(out));
' "$ACTIVE_HEX"
