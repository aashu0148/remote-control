#!/usr/bin/env bash
# Background & foreground Google Chrome control on macOS (adapted from tools/chrome).
# Works on your real logged-in Chrome without stealing mouse/keyboard for background ops.
# Requires Chrome: View > Developer > Allow JavaScript from Apple Events.
#
#   chrome.sh windows                    list windows: index, window-id, tab-count, active-url
#   chrome.sh open <window-id> <url>     open background tab, print tab-id
#   chrome.sh goto <tab-id> <url>        navigate tab
#   chrome.sh js <tab-id> <file|->       run JS in tab, print result
#   chrome.sh get <tab-id> <path>        same-origin GET with cookies
#   chrome.sh url <tab-id>               print tab URL
#   chrome.sh wait <tab-id>              wait until loaded (max 20s)
#   chrome.sh close <tab-id>             close tab
#   chrome.sh front <tab-id>             bring Chrome forward on that tab
#   chrome.sh click <tab-id> <css> [txt] guarded foreground click on matching visible element
#   chrome.sh scroll <tab-id> <dy>       guarded foreground smooth wheel scroll
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"
cmd="${1:-}"; shift || true

run_osa() { osascript - "$@" <<'OSA'
on findTab(tid)
  tell application "Google Chrome"
    repeat with w in windows
      repeat with t in tabs of w
        if (id of t as text) is tid then return t
      end repeat
    end repeat
  end tell
  error "no tab with id " & tid
end findTab

on run argv
  set op to item 1 of argv
  tell application "Google Chrome"
    if op is "windows" then
      set out to ""
      set TB to character id 9
      set i to 0
      repeat with w in windows
        set i to i + 1
        set out to out & i & TB & (id of w) & TB & (count of tabs of w) & TB & (URL of active tab of w) & linefeed
      end repeat
      return out
    else if op is "open" then
      set w to window id ((item 2 of argv) as integer)
      set prev to active tab index of w
      set t to make new tab at end of tabs of w with properties {URL:item 3 of argv}
      set active tab index of w to prev
      return id of t
    end if
  end tell
  set t to my findTab(item 2 of argv)
  tell application "Google Chrome"
    if op is "goto" then
      set URL of t to item 3 of argv
      return "ok"
    else if op is "url" then
      return URL of t
    else if op is "loading" then
      return loading of t
    else if op is "js" then
      return execute t javascript (item 3 of argv)
    else if op is "close" then
      close t
      return "ok"
    end if
  end tell
end run
OSA
}

guard_tab() {
  local tid="$1"
  local r
  r="$(osascript -e 'tell application "System Events" to set f to name of first process whose frontmost is true' \
                 -e 'tell application "Google Chrome" to set t to (id of active tab of front window) as text' \
                 -e 'return f & " " & t' 2>/dev/null)" || { echo "guard: cannot read Chrome state" >&2; exit 1; }
  [[ "$r" == "Google Chrome $tid" ]] || { echo "guard: expected Chrome on tab $tid, got '$r'" >&2; exit 1; }
}

case "$cmd" in
  windows|open|goto|url|close)
    run_osa "$cmd" "$@"
    ;;
  js)
    tab="$1"; src="${2:--}"
    if [[ "$src" == "-" ]]; then code="$(cat)"; else code="$(cat "$src")"; fi
    run_osa js "$tab" "$code"
    ;;
  get)
    tab="$1"; reqpath="$2"
    escaped="$(printf '%s' "$reqpath" | python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))')"
    run_osa js "$tab" "(function(){var x=new XMLHttpRequest();x.open('GET',$escaped,false);x.send();return x.status==200?x.responseText:'HTTP '+x.status;})()"
    ;;
  wait)
    for _ in $(seq 1 40); do
      [[ "$(run_osa loading "$1")" == "false" ]] && exit 0
      sleep 0.5
    done
    echo "timed out waiting for tab $1" >&2; exit 1
    ;;
  front)
    tab="$1"
    osascript -e 'tell application "Google Chrome"' -e 'set hit to missing value' -e 'set k to 0' \
      -e 'repeat with w in (every window)' -e 'set i to 0' -e 'repeat with t in tabs of w' -e 'set i to i + 1' \
      -e "if (id of t as text) is \"$tab\" then" -e 'set hit to contents of w' -e 'set k to i' -e 'end if' \
      -e 'end repeat' -e 'end repeat' \
      -e 'if hit is not missing value then' -e 'set active tab index of hit to k' -e 'set index of hit to 1' -e 'end if' \
      -e 'activate' -e 'end tell' >/dev/null
    sleep 0.8
    guard_tab "$tab"
    ;;
  click)
    tab="$1"; sel="$2"; txt="${3:-}"
    guard_tab "$tab"
    sjson="$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$sel")"
    tjson="$(python3 -c 'import json,sys;print(json.dumps(sys.argv[1]))' "$txt")"
    pos="$(run_osa js "$tab" "(function(){var s=$sjson,t=$tjson;var e=[...document.querySelectorAll(s)].find(function(n){var r=n.getBoundingClientRect();return r.width>0&&r.height>0&&r.top>=0&&r.bottom<=innerHeight&&(!t||n.innerText.trim().includes(t))});if(!e)return '';var r=e.getBoundingClientRect();var z=devicePixelRatio/2;return Math.round(screenX+outerWidth-innerWidth*z+(r.left+r.width/2)*z)+' '+Math.round(screenY+outerHeight-innerHeight*z+(r.top+r.height/2)*z)})()")"
    [[ -n "$pos" ]] || { echo "click: no visible match for $sel $txt" >&2; exit 1; }
    guard_tab "$tab"
    read -r cx cy <<< "$pos"
    "$HELPER" click "$cx" "$cy"
    ;;
  scroll)
    tab="$1"; dy="$2"
    guard_tab "$tab"
    read -r x y <<< "$(run_osa js "$tab" '(Math.round(screenX+innerWidth/2))+" "+(Math.round(screenY+(outerHeight-innerHeight)+innerHeight/2))')"
    step=-60; [[ "$dy" -gt 0 ]] && step=60
    n=$(( ${dy#-} / 60 )); (( n < 1 )) && n=1
    "$HELPER" move "$x" "$y"
    for ((i = 0; i < n; i++)); do guard_tab "$tab"; "$HELPER" scroll "$step"; sleep 0.05; done
    ;;
  *)
    sed -n '2,17p' "$0"; exit 2
    ;;
esac
