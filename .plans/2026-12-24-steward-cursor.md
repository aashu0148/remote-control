# Steward cursor implementation plan

**Spec / source:** /Users/aashu/coding/my-attempts/remote-control/.specs/2026-12-24-steward-cursor.md
**Branch:** main

## Progress
- [x] Task 1: Enforce native Mac actions
- [x] Task 2: Render the Mac cursor
- [x] Task 3: Support Linux X11
- [x] Task 4: Deliver ordered cursor events
- [x] Task 5: Connect indirect routes
- [x] Task 6: Verify the integrated feature

## Dependencies
Tasks 1–4 are independent parallel work. Task 5 uses the native and host contract. Task 6 checks integration.
Read approved spec /Users/aashu/coding/my-attempts/remote-control/.specs/2026-12-24-steward-cursor.md. Contract: executor POST /internal/cursor via loopback STEWARD_LOCAL_URL or http://127.0.0.1:8443, x-steward-internal-token from STEWARD_INTERNAL_TOKEN or STEWARD_HOME/.internal-token. JSON {actionId:uuid string, kind:'click'|'menu'|'focus'|'scroll'|'type'|'shortcut'|'drag'|'move'|'guide',method:lowercase snake_case, phase:'start'|'heartbeat'|'accepted'|'skipped'|'unverified'|'failed', x?,y? global top-left logical numbers,windowId?:string, direction?:'up'|'down',reason?:snake_case}. POST start before dispatch, heartbeat 1s while running then terminal event with same fields/ID. Skip can be standalone. 409 means paused/cancelled, don't act. No typed text. Host GET /internal/cursor SSE with same header sends data: JSON on one line including same fields plus sessionId:string,seq:int,expiresAt:unix milliseconds, phase also 'clear' (clear only has sessionId,seq,expiresAt,phase). Sends ': keepalive' every 1s. No replay, single active renderer. Fail safe without renderer.
If a required platform cannot run locally, stop that live check and report the limitation. Do not simulate a passing hardware result.

## Task 1: Enforce native Mac actions
**Depends on:** none
**Files:** Modify /Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelper.swift, /Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelperLive.swift, /Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelperSocket.swift and /Users/aashu/coding/my-attempts/remote-control/tests/focus-guard-input.test.ts, /Users/aashu/coding/my-attempts/remote-control/tests/click-element.test.ts. Create /Users/aashu/coding/my-attempts/remote-control/tests/mac-pointer.test.ts.
**Steps:**
1. Replace all global pointer paths with verified, equivalent accessibility actions or structured nonzero skips, including focus readback, buttons, positional hit testing, forced clicks, menu and scroll. Avoid repeat dispatch. Support both existing direct commands and new safe- prefix on click, move, right-click, drag, scroll, click-button, click-element, focus-chat-input, menu-click. Ensure daemon forwarding uses safe names to reject legacy peers. Allow optional --expected-label for mark identity on point commands.
2. Publish cursor events per shared contract from native executor, include keyboard actions. Exclude marker windows (title Steward Cursor) from verification and perception. Cover refusals and targeting.
**Verify:** `npm test -- tests/mac-pointer.test.ts tests/focus-guard-input.test.ts tests/click-element.test.ts` passes and swiftc compiles the three helper files.
**Out of scope:** Overlay UI and scripts.

## Task 2: Render the Mac cursor
**Depends on:** none
**Files:** Modify /Users/aashu/coding/my-attempts/remote-control/native/macos/StewardOverlayWindow.swift, /Users/aashu/coding/my-attempts/remote-control/native/macos/StewardBanner.swift, /Users/aashu/coding/my-attempts/remote-control/native/macos/StewardApp.swift and /Users/aashu/coding/my-attempts/remote-control/scripts/macos/screenshot.sh. Copy from /Users/aashu/coding/my-attempts/remote-control/native/macos/StewardOverlayWindow.swift. Create /Users/aashu/coding/my-attempts/remote-control/tests/mac-cursor.test.ts.
**Steps:**
1. Implement authenticated SSE consumption per shared contract and nonactivating display-aware kite, pulse, guidance, scroll, reduced motion and banner status with lifecycle cleanup. Title marker windows exactly Steward Cursor. Keep manual annotations working. Avoid duplicate renderers. Exclude marker from desktop screenshots (host POST /internal/cursor/hide clears marker for capture).
2. Test rendering and lifecycle with a real isolated Swift AppKit harness, no user mouse movement. Ensure both app and standalone banner compile.
**Verify:** `npm test -- tests/mac-cursor.test.ts` passes and Swift typecheck of banner with overlay succeeds.
**Out of scope:** Helper and host code.

## Task 3: Support Linux X11
**Depends on:** none
**Files:** Modify /Users/aashu/coding/my-attempts/remote-control/deploy/linux/setup-host.sh, /Users/aashu/coding/my-attempts/remote-control/native/linux/steward_atspi.py, /Users/aashu/coding/my-attempts/remote-control/native/linux/steward_banner.py, /Users/aashu/coding/my-attempts/remote-control/scripts/linux/{mouse-click,mouse-scroll,mouse-drag,mouse-move,right-click,click-button,relay-message,paste-media,type-text,hotkey,screenshot}.sh. Copy from /Users/aashu/coding/my-attempts/remote-control/native/linux/steward_banner.py. Create /Users/aashu/coding/my-attempts/remote-control/tests/linux-cursor.test.ts and /Users/aashu/coding/my-attempts/remote-control/native/linux/steward_cursor.py.
**Steps:**
1. Remove all xdotool mouse actions, use AT-SPI only for verified exact equivalents and focus readback. Otherwise skip with structured nonzero failure. Publish status through shared contract. Keep keyboard-only actions guarded.
2. Implement GTK click-through marker and banner via SSE, expiry, capture protection (host POST /internal/cursor/hide), and fixture tests for dispatch, skips, failure and UI.
**Verify:** `npm test -- tests/linux-cursor.test.ts` passes and python3 compiles changed Python files.
**Out of scope:** Mac and host code.

## Task 4: Deliver ordered cursor events
**Depends on:** none
**Files:** Create /Users/aashu/coding/my-attempts/remote-control/packages/host/src/cursor.ts and /Users/aashu/coding/my-attempts/remote-control/tests/cursor.test.ts. Modify /Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts.
**Steps:**
1. Implement CursorChannel with publish, clear and dispose. Validate input, drop stale actions, coalesce frames, expire and audit dispositions. Mount authenticated POST and GET endpoints per contract and clear on pause, stop, quit and capture.
2. Test with fake clock, authenticated stream, invalid events and cancellation.
**Verify:** `npm test -- tests/cursor.test.ts` passes.
**Out of scope:** Changes to unrelated chat handling.

The indirect dispatch audit also found field focus in paste-media. Include its wrapper and fixture coverage. Task 5 can use the agreed Task 1 protocol in parallel with native compilation.
## Task 5: Connect indirect routes
**Depends on:** 1, 4
**Files:** Modify /Users/aashu/coding/my-attempts/remote-control/packages/host/src/{live-perception,helper-daemon,relay,agent,scripts-runner}.ts, /Users/aashu/coding/my-attempts/remote-control/scripts/lib/{live-actions,fast-flows,ide-chat-summaries}.mjs, /Users/aashu/coding/my-attempts/remote-control/scripts/macos/{mouse-click,mouse-move,mouse-scroll,mouse-drag,right-click,click-element,click-button,menu-click,relay-message,paste-media,chrome}.sh, /Users/aashu/coding/my-attempts/remote-control/scripts/macos/ide-adapters.mjs, /Users/aashu/coding/my-attempts/remote-control/scripts/steward-tool-guard.mjs, /Users/aashu/coding/my-attempts/remote-control/skills/mac-control/SKILL.md, /Users/aashu/coding/my-attempts/remote-control/REQUIREMENTS.md and affected fixtures in /Users/aashu/coding/my-attempts/remote-control/tests/{live-engine-perception-overlay,skydive-multiclick-and-speed,steward-live-e2e,glance-switching-ide-actions,cross-space-focus,multi-window-isolation,ide-delivery-verification,recipe-self-healing,speed-recipes-and-send-check}.test.ts. Create /Users/aashu/coding/my-attempts/remote-control/scripts/lib/{browser-action,cursor-events}.mjs and /Users/aashu/coding/my-attempts/remote-control/tests/cursor-routes.test.ts.
**Steps:**
1. Prefix pointer-dependent helper verbs with safe- on both transports. Route to direct browser operations or skip. Remove early focus and pre-dispatch pulses, reject stale marks, and stop dependent steps on errors.
2. Prevent indirect mouse fallbacks and unsafe recipes. Align instructions, fixtures and route tests.
**Verify:** `npm test -- tests/cursor-routes.test.ts tests/live-engine-perception-overlay.test.ts tests/skydive-multiclick-and-speed.test.ts` passes.
**Out of scope:** PWA UI and unrelated benchmark changes.

## Task 6: Verify the integrated feature
**Depends on:** 1–5
**Files:** Review the files above. Record results here.
**Steps:**
1. Exercise an isolated renderer and direct helper, check unsupported commands and cleanup. Keep live devices untouched.
2. Review diff, typecheck, build native and run full suite.
**Verify:** `npm run build:native`, `npm run typecheck`, `npm test -- --maxWorkers=4 --minWorkers=1` exit zero. Report any unavailable hardware tests explicitly.
**Out of scope:** Installation, publishing or commits.

## Verification · 24 December 2026

- `npm run build:native`, `npm run typecheck`, `npm run build:host` and `git diff --check` passed. Both the standalone banner and SwiftUI app passed Swift typechecking with the overlay. The Chrome AppleScript compiled. The Linux Python files compiled.
- `npm test -- --maxWorkers=4 --minWorkers=1` passed 465 tests in 61 files. The first run had two recipe failures. The isolated test directories now include the guard imported by the recipe runner. Both affected suites and the complete rerun passed.
- A private AppKit fixture exercised the real helper through an isolated host. Ten direct button activations succeeded, a drag was skipped, and the host recorded ten accepted actions and one blocked action. The event stream delivered activation and skip feedback. The idle run sampled the pointer every 5 ms and saw no displacement. Earlier runs detected movement while hardware input was active, including before dispatch. They cannot establish isolation during simultaneous physical use.
- The AppKit renderer test checked the kite on eight simulated display corners, the authenticated stream, click-through and nonactivation flags, stale updates, expiry and disconnect. A local headless Chrome fixture activated a button once and scrolled the document 60 pixels. Browser actions use banner feedback because the page supplies no verified global point.
- Live Linux X11, physical mixed-display testing, physical click-through, and actual screenshot exclusion remain unverified. X11 checks used fixtures. The recipe guard covers recognized mouse commands and script patterns. It does not sandbox arbitrary external programs.
- No installation, launch of the production app, staging or commit. The working tree also contains unrelated work.
