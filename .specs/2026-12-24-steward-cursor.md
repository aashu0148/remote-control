# Steward’s desktop cursor

## TL;DR

- Give Steward a cyan kite-shaped pointer with a visible **Steward** label. Leave the person’s cursor alone.
- Activate controls directly through the app, browser or accessibility system whenever the requested action has an exact equivalent.
- Skip anything that needs the system mouse, even while idle. Explain the skip and stop dependent steps.
- Show where Steward acts, distinguish guidance from execution, and remove the indicator on pause, stop or inactivity.

**Status** · Approved · 24 December 2026

## Problem and current status

A person watching their desktop should be able to answer two questions at a glance. Who is acting, and can I keep using my mouse?

**Cursor parity is incomplete.** Steward sometimes draws a ring before a click is even accepted. On Mac, the helper posts system mouse movement for moves, clicks, drags and positioned scrolls. X11 uses xdotool. Some accessibility actions already invoke controls directly, but even focusing a chat field can add a mouse click. A ring can therefore appear for a refused click, and a real click can happen without a ring. See [input paths and rendering evidence](/Users/aashu/coding/my-attempts/remote-control/.research/2026-12-24-steward-cursor.md#what-actually-dispatches-input).

[Skydive’s guide](https://help.openai.com/en/articles/20001745-using-skydive-on-mac-and-windows) describes its own cursor and taking control of the pointer again. We have no evidence that it implements two independent OS pointers. Overall speed and accuracy parity also remain unverified ([recorded comparison limits](/Users/aashu/coding/my-attempts/remote-control/benchmarks/live-macos-results.md#final-verification), lines 60–66).

## Goals and boundaries

The indicator is a drawing. It cannot click, create hover state, capture input or give an app another mouse. A genuinely independent input device would need its own event routing and pointer state. This design obtains **pointer independence for supported operations** by sending the operation directly to its target without simulating a mouse. No virtual device, separate desktop, process-targeted mouse experiment or simultaneous keyboard guarantee.

Cover Steward desktop actions on macOS and Linux X11, including helpers, batches, recipes and indirect app actions. This supersedes the physical cursor movement capability in /Users/aashu/coding/my-attempts/remote-control/REQUIREMENTS.md:17 for Steward. Retain explicit Pause, Resume and Quit, existing permissions, target checks and the control banner (/Users/aashu/coding/my-attempts/remote-control/REQUIREMENTS.md:37–43,50). A focus or keyboard action can still change focus. Prefer background operations and never focus a window just to draw or to discover that an action must be skipped.

## How an action works

1. **Resolve the intent before changing focus.** Check control state, authorization and target identity. Bind a mark, label or point to one current, enabled control in the intended process and window or tab. Recheck identity and geometry just before dispatch. A stale mark, overlapping windows, ambiguous match or changed foreground target cannot authorize a guessed action.
2. **Choose a proven operation.** Use an existing app command or browser operation, macOS Accessibility (AX) or Linux AT-SPI, subject to the same target and permission guards. Select by the requested effect. Do not test support by sending a click. If a method is known to be unsupported before it acts, try an equivalent safe method. If none exists, skip.
3. **Show the action at dispatch.** Let the executor that knows the chosen method start one indicator per action. A preview, tool request or model suggestion cannot signal success. Validate control and target again if dispatch waits. Verify results independently of the drawing.
4. **Report exactly what happened.** If the method times out or the effect is uncertain, inspect the result without repeating the action. Report an unverified outcome if still uncertain. Stop dependent steps on a skip, refusal or uncertain outcome. Keep completed steps in the result.

| Requested action | Permitted behavior |
| --- | --- |
| Show where something is | Draw guidance only, labeled “Steward · Guide”. No input or activation feedback. |
| Button, menu, link, single click or numbered mark | Invoke the exact control’s press or activation action. For a point, require a fresh, unique hit and equivalent semantics. A canvas pixel or OCR label alone is insufficient. |
| Focus a field | Set focus directly and read back the field identity. Never follow a successful focus with a click. Skip dependent typing if unverified. |
| Scroll | Scroll the identified container directly by the intended amount and direction. Skip if only a global wheel event is available, including a wheel event at the current pointer. |
| Context menu, double click, drag or hover | Use only a proven target-specific equivalent, such as a control’s own context-menu action. Skip gestures that require mouse events. Never substitute a single press for a double click. |
| Explicit physical move or forced mouse click | Return a skip even if idle or already over the target. A visual move cannot satisfy an input request. |
| Typing, shortcuts or background actions without a visible point | Keep existing guards. Use the banner for activity without inventing a cursor position. Show no typed content. Reads and idle time create no action cursor. |

### The fallback is a skip

Return a non-success result with the proposed reason `requires_system_pointer`, no dispatch, and plain feedback such as **“Skipped drag. It would move your pointer.”** Use **“Skipped scroll. It needs your mouse.”** for a wheel-only route. Keep distinct reasons for denied permission, stale target, pause and an uncertain result. Preserve existing command names and nonzero failure conventions. Never set a success flag for a skip. End the affected batch at that step, including any type, Enter or send in the same step. Report the step and prior completions. No retry using raw input, permission prompt to take the mouse, delayed execution, or automatic replay on resume.

Enforce this at the native and script dispatch boundaries as well as in action selection. Disable global move, button, drag, wheel and warp routes, including move-and-restore, hiding the system pointer and alternate shell mouse tools. Existing saved recipes and agent instructions cannot override the rule. Reject legacy helpers that cannot attest to this behavior for pointer-dependent paths. No new privileges. Scope is Steward-controlled actions. Third-party software can independently change system state.

In particular, both batch paths currently request focus early (/Users/aashu/coding/my-attempts/remote-control/packages/host/src/live-perception.ts:46–53,254–271 and /Users/aashu/coding/my-attempts/remote-control/scripts/lib/live-actions.mjs:244–252,389–393). IDE selection can force a mouse click (/Users/aashu/coding/my-attempts/remote-control/scripts/macos/ide-adapters.mjs:3300–3328). Chrome, relay, button and field fallbacks must propagate skips all the way back to the caller ([dispatch evidence](/Users/aashu/coding/my-attempts/remote-control/.research/2026-12-24-steward-cursor.md#what-actually-dispatches-input)). Keep the no-repeat rule in /Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:3022–3029.

## Indicator behavior

- **Identity.** Use a filled cyan kite with a sharp tip, dark and light outline and an adjacent high-contrast **Steward** tag. Keep the tip at the action point and flip the tag at edges. Shape and text carry identity in grayscale. The overlay ignores input, takes no focus, never replaces the OS cursor and never tracks the person’s mouse.
- **Position.** Use current logical desktop coordinates on the target display, including negative origins and mixed scale factors. Prefer the visible control’s activation point. Hide the spatial marker for obscured, background, off-Space or unlocatable targets. Show a short action verb in the banner instead. Discard old geometry on window, display or Space changes.
- **Feedback.** Show the tip when the action starts. Pulse once on accepted activation. Show directional chevrons for scroll or endpoint markers for an equivalent move operation. These indicate dispatch only. On skip show “Steward · Skipped” and the reason in the banner and action result, without a pulse. An uncertain result shows “Unverified”. Reduced motion uses static symbols.
- **Lifetime.** Maintain one current marker per desktop. A new action replaces it immediately. A skip or failure clears the previous tip. Hold the final marker for 1.4 seconds after completion, then clear. Clear immediately on Pause, Stop, Quit, cancellation, disconnect or invalid target. Never replay stale markers on reconnect. With no renderer, preserve the input rule and report activity through the available banner or action result.
- **Capture.** Keep the marker out of screenshots used for perception, OCR and verification. Never count Steward’s own animation as an app change. A desktop stream may show the marker once. Suppress the old action pulse for the same event. Preserve manual annotations and existing mobile gestures. No new phone controls or separate phone cursor are required.

## Internal contract

The action resolver owns target identity and eligibility. The platform executor enforces the no-mouse rule, returns method and outcome, and supplies verified geometry if available. The host forwards ordered, transient updates through an authenticated local channel to the active desktop renderer. Deliver updates as a push stream to one renderer per desktop, hosted by the Mac app, standalone banner or Linux GTK banner. Draw a click-through surface on the appropriate display. Keep user-created annotations separate from executor events. Clearing annotations cannot disable the pointer policy.

Each proposed update carries a session identifier, action ID, increasing sequence, action kind, phase, method, optional display/window and point, optional direction or endpoint, reason and expiry. Drop stale sequences and expired events locally. Refresh a running action’s expiry at least once per second and expire after two seconds of silence if the executor dies. Completion starts the separate 1.4-second hold. Coalesce rapid updates to the newest action per frame. No new persistent cursor records, public control endpoint, typed text, screenshots or pointer history. Keep the existing action audit with method, disposition and reason. The current annotation endpoint and polling behavior are documented at /Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts:1226–1244 and /Users/aashu/coding/my-attempts/remote-control/native/macos/StewardOverlayWindow.swift:172–212.

## Design decisions

| Question | Decision and trade-off |
| --- | --- |
| How should Steward act independently? | Pair a labeled overlay with direct target operations. A drawing alone leaves input unchanged. A virtual device would require separate platform proof. See [API limits](/Users/aashu/coding/my-attempts/remote-control/.research/2026-12-24-steward-cursor.md#limits-of-the-available-mechanisms). |
| What if a mouse is required? | Skip, including forced clicks. Idle-only takeover and restoring the pointer both violate the no-movement requirement. Some existing workflows will stop earlier. |
| Where should feedback originate? | The executor knows what actually ran. A pre-click annotation can be wrong, and a 450 ms poll can miss quick transitions. Keep one short-lived ordered state, separate from guidance. |
| What changes on local input? | No global takeover or idle heuristics. Respect target changes and explicit controls. Pointer independence does not provide keyboard isolation ([current controls](/Users/aashu/coding/my-attempts/remote-control/.research/2026-12-24-steward-cursor.md#what-a-viewer-sees)). |

## Acceptance tests

These are proposed release checks. Run the desktop cases on macOS and X11 against controlled fixtures. Test platform-specific methods on their respective hosts.

1. **Prove no movement.** Park the mouse over a sentinel control and activate a different button ten times. Observe the entire OS pointer trajectory and instrument input dispatch. Require ten target activations, zero sentinel events, zero global mouse or wheel injections and zero displacement at any instant. A move followed by restoration fails.
2. **Use the mouse concurrently.** Move the real mouse across a second window during supported actions. The OS cursor follows only physical input. The labeled marker stays at the intended control. Clicking through the marker reaches the underlying app. The overlay never takes focus.
3. **Exercise supported routes.** Verify AX and AT-SPI button activation, a menu, field focus, a browser action and container scroll against actual application state. Require one dispatch per operation, correct target, correct direction and no extra physical click. A false AT-SPI result or an AX timeout cannot trigger a second press.
4. **Exercise unsupported routes.** Use a fixture with no direct equivalent. Try raw move, forced click, canvas click, hover, right/double click, drag and wheel-only scroll with and without coordinates. Repeat idle and active. Require a skip reason, no focus change for preflight skips, no input, no action pulse and no pending retry. Repeat with a missing renderer and incompatible helper.
5. **Catch indirect fallback.** Exercise direct helper, OS scripts, both batch runners, mark selection, Chrome, IDE selection, relay and saved recipes. In a press → unsupported drag → type → send sequence, only the press runs. A failed field focus sends nothing. Confirm the action log records the outcome without typed content.
6. **Check identity and geometry.** On light and dark surfaces, in grayscale and reduced motion, distinguish guidance, action and skip. Verify the tip within two logical points at each display edge, including a negative-origin display, mixed scales and full screen. A hidden target produces banner feedback only.
7. **Check lifetime and safety.** Use a fake clock for the 1.4-second hold and two-second crash expiry. Test burst ordering, delayed messages, pause mid-batch, stop, quit, disconnect, resume, stale marks, focus loss and permission denial. No stale cursor, repeated input, or action while paused.
8. **Check capture.** On a static fixture, render the marker without changing the app. Require no verification delta or OCR hit from the marker. Verify at most one marker on the live stream, manual callouts intact and phone zoom and pan unchanged.

## Open questions

- [x] May Steward borrow the mouse when direct control is unavailable? **Answer** — Never move the person’s pointer. Skip unsupported actions even while idle. This rules out temporary takeover and restoration.

## Changelog

- 2026-12-24 · Spec approved. Unsupported actions must be skipped without moving the system pointer.
- 2026-12-24 · Initial proposal for review. No implementation or benchmark run.
