#!/usr/bin/env bash
# Background & foreground Google Chrome control on macOS (adapted from tools/chrome).
# Works on your real logged-in Chrome without stealing mouse/keyboard for background ops.
# Requires Chrome: View > Developer > Allow JavaScript from Apple Events.
#
#   chrome.sh windows                    list windows: index, window-id, tab-count, active-url
#   chrome.sh list-tabs                  list all open tabs across Chrome (plus Safari/Arc if running) as JSON
#   chrome.sh open-url <url> [--front] [--read]  1-call open tab (waits for content only with --read)
#   chrome.sh open <window-id> <url>     open background tab, print tab-id
#   chrome.sh goto <tab-id> <url>        navigate tab
#   chrome.sh js <tab-id> <file|->       run JS in tab, print result
#   chrome.sh get <tab-id> <path>        same-origin GET with cookies
#   chrome.sh url <tab-id>               print tab URL
#   chrome.sh wait <tab-id>              wait until loaded
#   chrome.sh read <tab-id>              wait, then return title, URL and visible text as JSON
#   chrome.sh close <tab-id>             close tab
#   chrome.sh front <tab-id>             bring Chrome forward on that tab
#   chrome.sh click <tab-id> <css> [txt] guarded foreground click on matching visible element
#   chrome.sh scroll <tab-id> <dy>       guarded foreground smooth wheel scroll
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HELPER="${STEWARD_HELPER_BIN:-$ROOT/native/macos/bin/steward-helper}"
cmd="${1:-}"; shift || true

run_osa() { osascript - "$@" <<'OSA'
on verifyFront(targetId)
  tell application "Google Chrome"
    repeat 30 times
      if frontmost and (id of active tab of front window) is targetId then return "ok"
      delay 0.04
    end repeat
    error "Could not verify foreground tab " & targetId
  end tell
end verifyFront

on findTab(tid)
  tell application "Google Chrome"
    repeat with w in windows
      if (id of every tab of w) contains tid then return tab id tid of w
    end repeat
  end tell
  error "no tab with id " & tid
end findTab

on openUrl(argv)
  set targetUrl to item 2 of argv
  set bringFront to (item 3 of argv) is "1"
  tell application "Google Chrome"
    if (count of windows) is 0 then
      set w to make new window
      set t to active tab of w
      set URL of t to targetUrl
    else
      set w to window id (id of front window)
      set prev to active tab index of w
      set t to make new tab at end of tabs of w with properties {URL:targetUrl}
      if not bringFront then
        set active tab index of w to prev
      end if
    end if
    if bringFront then
      set targetId to id of t
      activate
      my verifyFront(targetId)
    end if
    return ((id of w) as text) & " " & ((id of t) as text)
  end tell
end openUrl

on run argv
  set op to item 1 of argv
  if op is "open-url" then return my openUrl(argv)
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
    else if op is "wait" then
      repeat 120 times
        if not (loading of t) then return "ok"
        delay 0.05
      end repeat
      error "Timed out waiting for tab " & (item 2 of argv)
    else if op is "js" then
      return execute t javascript (item 3 of argv)
    else if op is "read" then
      repeat 120 times
        if not (loading of t) then exit repeat
        delay 0.05
      end repeat
      if loading of t then error "Timed out loading tab " & (item 2 of argv)
      return execute t javascript "JSON.stringify({title:document.title,url:location.href,text:(document.body?.innerText || '').slice(0,1800)})"
    else if op is "close" then
      set targetId to id of t
      close t
      -- Closing can be cancelled by a beforeunload dialog. The tab may
      -- have moved between windows, so verify by ID across all windows.
      repeat 20 times
        set stillOpen to false
        repeat with w in windows
          if (id of every tab of w) contains targetId then
            set stillOpen to true
            exit repeat
          end if
        end repeat
        if not stillOpen then return "ok"
        delay 0.04
      end repeat
      error "Tab " & targetId & " still present after close request"
    else if op is "front" then
      set targetId to id of t
      repeat with w in windows
        set ids to id of every tab of w
        repeat with i from 1 to count of ids
          if item i of ids is targetId then
            set active tab index of w to i
            set index of w to 1
            activate
            return my verifyFront(targetId)
          end if
        end repeat
      end repeat
      error "Tab disappeared before activation"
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

resolve_chrome_target() {
  local wins_json
  wins_json="$("$HELPER" list-windows 2>/dev/null || echo '[]')"
  python3 -c '
import json, sys
try:
    wins = json.loads(sys.stdin.read())
except Exception:
    wins = []
chrome = [w for w in wins if "chrome" in str(w.get("app", "")).lower()]
focused = [w for w in chrome if w.get("focused")]
pick = (focused[0] if focused else (chrome[0] if chrome else None))
if not pick or not pick.get("pid") or not pick.get("id"):
    sys.exit(1)
print(pick["pid"], pick["id"])
' <<<"$wins_json"
}

case "$cmd" in
  open-url)
    url="${1:?url required}"; shift || true
    bring_front=0
    read_page=0
    for arg in "$@"; do
      [[ "$arg" == "--front" || "$arg" == "--foreground" ]] && bring_front=1
      [[ "$arg" == "--read" ]] && read_page=1
    done
    TAB_INFO="$(run_osa open-url "$url" "$bring_front")"
    read -r c_wid c_tid <<< "$TAB_INFO"
    page='{}'
    if [[ "$read_page" == "1" ]]; then
      page="$(run_osa read "$c_tid")" || {
        echo "Opened tab $c_tid but could not read it" >&2
        exit 1
      }
    fi
    node -e 'console.log(JSON.stringify({
      ok: true,
      windowId: Number(process.argv[1]) || process.argv[1],
      tabId: String(process.argv[2]),
      url: process.argv[3],
      ...JSON.parse(process.argv[4]),
    }))' "$c_wid" "$c_tid" "$url" "$page"
    ;;
  windows|open|goto|url|close|read)
    run_osa "$cmd" "$@"
    ;;
  list-tabs)
    osascript -l JavaScript <<'JXA'
const tabs = [];
function collectBrowser(name) {
  try {
    const app = Application(name);
    if (!app.running()) return;
    const wins = app.windows();
    for (let wi = 0; wi < wins.length; wi++) {
      const w = wins[wi];
      let activeIdx = -1;
      try { activeIdx = Number(w.activeTabIndex()); } catch {}
      // One Apple event per property for the whole window, independent of tab count.
      if (name === "Google Chrome") {
        const ids = w.tabs.id(), urls = w.tabs.url(), titles = w.tabs.title();
        const windowId = String(w.id());
        ids.forEach((id, i) => tabs.push({
          browser: name, windowIndex: wi + 1, tabIndex: i + 1, active: i + 1 === activeIdx,
          tabId: String(id), windowId, title: titles[i], url: urls[i],
        }));
      } else {
        w.tabs().forEach((t, i) => {
          try {
            tabs.push({ browser: name, windowIndex: wi + 1, tabIndex: i + 1, active: i + 1 === activeIdx,
              title: String(t.title ? t.title() : t.name()), url: String(t.url ? t.url() : t.URL()) });
          } catch {}
        });
      }
    }
  } catch (err) { if (name === "Google Chrome") throw err; }
}
collectBrowser("Google Chrome");
collectBrowser("Safari");
collectBrowser("Arc");
JSON.stringify(tabs);
JXA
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
    run_osa wait "$1" >/dev/null
    ;;
  front)
    run_osa front "$1" >/dev/null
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
    read -r cpid cwin <<< "$(resolve_chrome_target)" || { echo "click: cannot resolve frontmost Chrome pid/window" >&2; exit 1; }
    "$HELPER" click "$cx" "$cy" --pid "$cpid" --window "$cwin"
    ;;
  scroll)
    tab="$1"; dy="$2"
    guard_tab "$tab"
    read -r x y <<< "$(run_osa js "$tab" '(Math.round(screenX+innerWidth/2))+" "+(Math.round(screenY+(outerHeight-innerHeight)+innerHeight/2))')"
    read -r cpid cwin <<< "$(resolve_chrome_target)" || { echo "scroll: cannot resolve frontmost Chrome pid/window" >&2; exit 1; }
    step=-60; [[ "$dy" -gt 0 ]] && step=60
    n=$(( ${dy#-} / 60 )); (( n < 1 )) && n=1
    "$HELPER" move "$x" "$y" --pid "$cpid" --window "$cwin"
    for ((i = 0; i < n; i++)); do guard_tab "$tab"; "$HELPER" scroll "$step" --pid "$cpid" --window "$cwin"; sleep 0.05; done
    ;;
  *)
    sed -n '2,17p' "$0"; exit 2
    ;;
esac
