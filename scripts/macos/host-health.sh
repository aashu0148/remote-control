#!/usr/bin/env bash
# Returns quick JSON power/battery status on macOS
set -euo pipefail
PM="$(pmset -g batt 2>/dev/null || true)"
SOURCE="unknown"
BATT="null"
if echo "$PM" | grep -qi "AC Power"; then
  SOURCE="ac"
elif echo "$PM" | grep -qi "Battery Power"; then
  SOURCE="battery"
fi
PCT="$(echo "$PM" | grep -Eo '[0-9]+%' | head -n1 | tr -d '%' || true)"
if [[ -n "$PCT" ]]; then
  BATT="$PCT"
fi
echo "{\"powerSource\":\"$SOURCE\",\"batteryPercent\":$BATT}"
