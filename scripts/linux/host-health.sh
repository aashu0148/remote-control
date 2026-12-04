#!/usr/bin/env bash
# Returns JSON power/battery status on Linux
set -euo pipefail
SOURCE="ac"
BATT="null"
for bat in /sys/class/power_supply/BAT*; do
  if [[ -d "$bat" ]]; then
    [[ -f "$bat/capacity" ]] && BATT="$(cat "$bat/capacity")"
    if [[ -f "$bat/status" ]] && grep -qi "Discharging" "$bat/status"; then
      SOURCE="battery"
    fi
    break
  fi
done
echo "{\"powerSource\":\"$SOURCE\",\"batteryPercent\":$BATT}"
