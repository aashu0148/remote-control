#!/usr/bin/env bash
# Returns JSON host health (power, battery, thermal, lid, screen lock, CPU, RAM) on macOS
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"

POWER_JSON="{}"
if [[ -x "$HELPER" ]]; then
  POWER_JSON="$("$HELPER" power-state 2>/dev/null || echo "{}")"
fi

node -e '
const os = require("node:os");
const { execFileSync } = require("node:child_process");
let power = {};
try { power = JSON.parse(process.argv[1] || "{}"); } catch {}

let powerSource = power.powerSource || "unknown";
let batteryPercent = power.batteryPercent ?? null;
if (powerSource === "unknown" || batteryPercent === null) {
  try {
    const pm = execFileSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 1500 });
    if (/AC Power/i.test(pm)) powerSource = "ac";
    else if (/Battery Power/i.test(pm)) powerSource = "battery";
    const m = pm.match(/(\d+)%/);
    if (m) batteryPercent = Number(m[1]);
  } catch {}
}

const totalMb = Math.round(os.totalmem() / (1024 * 1024));
const freeMb = Math.round(os.freemem() / (1024 * 1024));
const freePct = totalMb > 0 ? Math.round((freeMb / totalMb) * 100) : 0;
const cpus = Math.max(1, os.cpus().length);
const cpuPercent = Math.min(100, Math.round((os.loadavg()[0] / cpus) * 100));

console.log(JSON.stringify({
  hostname: os.hostname(),
  platform: process.platform,
  arch: process.arch,
  powerSource,
  batteryPercent,
  thermalState: power.thermalState || "unknown",
  lidClosed: typeof power.lidClosed === "boolean" ? power.lidClosed : null,
  screenLocked: typeof power.screenLocked === "boolean" ? power.screenLocked : null,
  sleepDisabled: typeof power.sleepDisabled === "boolean" ? power.sleepDisabled : null,
  memoryTotalMb: totalMb,
  memoryFreeMb: freeMb,
  memoryFreePercent: freePct,
  cpuPercent,
}));
' "$POWER_JSON"
