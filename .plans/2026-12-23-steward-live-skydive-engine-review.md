# Thermo-Nuclear Review — Steward Live Engine (`2026-12-23`)

Using `thermo-nuclear-review` — reviewing Steward Live Engine (`@steward/shared`, `native/macos`, `scripts/`, `@steward/host`, `@steward/pwa`, `tests/`) against pre-Skydive working tree baseline (`main`).

---

## Step 3 Evidence Summary

### 3a. Assumptions Audit
1. **Assumption: `buildSystemPrompt` prefix stays byte-identical across turns so Anthropic prefix caching hits.**
   - *Verified* at `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:2610-2720` and `tests/session-continuity-speed.test.ts`: `buildStaticCoreInstructions()` sits at byte 0 with zero timestamps or relative ages; `isSystemPromptCacheClean()` verifies absence of `now=`, `UTC=`, and `\d+s ago` patterns. Dynamic sections (`## Current Turn Context`, windows, tasks) sit strictly at the tail.
2. **Assumption: `SCScreenshotManager` never triggers macOS TCC Screen Recording popups on Accessibility-only installs.**
   - *Verified* at `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelperLive.swift:204`: `captureSCImageSync` gates on `guard CGPreflightScreenCaptureAccess() else { return (nil, fallback, "screen_recording_not_granted") }` before touching `SCShareableContent`.
3. **Assumption: Read-only inspection commands still work when Steward is Paused (`STEWARD_ENFORCE_LIVE_PAUSE=1`).**
   - *Falsified — **Blocker 1*** (`scripts/steward-os.sh:59-79`): `steward-os.sh` classifies all `chrome` and `ide-action` invocations as mutating, blocking read-only `chrome list-tabs` and `ide-action read-reply` when `STEWARD_ENFORCE_LIVE_PAUSE=1` and `.control-runtime.json` has `"state":"paused"`, while `recipe run` (`steward-os.sh:16-31`) runs before `is_mutating_action` and skips the live-pause check!
4. **Assumption: `OverlayColor` values match across `@steward/shared`, `StewardBanner.swift`, `live-actions.mjs`, and `@steward/pwa`.**
   - *Falsified — **Blocker 2*** (`packages/shared/src/live-types.ts:29` vs `packages/pwa/src/types.ts:716`): shared schema and Swift banner use `'cyan'`, while PWA `OverlayColor` and `LiveOverlayLayer.tsx:37` use `'sky'`.

### 3c. Security & Auth Boundary Verification
- `/internal/overlay` (`GET`/`POST`/`DELETE`) and `/internal/tool-approval` (`POST`) at `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts:1197-1237` are gated behind `requireInternal` (`server.ts:855-863`), enforcing loopback socket IP (`127.0.0.1` / `::1` / `::ffff:127.0.0.1`) AND `x-steward-internal-token === internalToken`.
- `/api/overlay`, `/api/chat/reset`, `/api/chat/compact`, and `PATCH /api/config` are gated behind `requireAuth` (`server.ts:871-878`).
- `HelperUnixSocketServer` (`native/macos/StewardHelperLive.swift:1098`) sets `chmod(socketPath, 0o600)` immediately after `bind()` so other local OS users cannot connect to the Unix domain socket.
- `steward-tool-guard.mjs:810-845` hard-protects `~/.ssh`, `~/.gnupg`, `~/.aws`, shell startup files, and `$STEWARD_HOME/{config.json,auth.json,.internal-token,.control-runtime.json}`, and never allows `STEWARD_SKIP_TOOL_GUARD=1` to bypass `isReadOnlyMode` (`steward-tool-guard.mjs:886`).

### 3d. Performance Measurements (Real macOS Hardware Benchmark, `N = 30`)
Measured via `node scratch/bench-helper-rpc.mjs` against compiled `native/macos/bin/steward-helper` (`screen-bounds`, 30 iterations each):
- **Cold `steward-helper` process spawn** (`STEWARD_HELPER_NO_SOCKET=1`): `avg = 29.84 ms`, `p50 = 28.55 ms`, `p95 = 34.71 ms`.
- **Warm `HelperDaemonClient` Unix-socket RPC**: `avg = 1.15 ms`, `p50 = 0.20 ms`, `p95 = 0.41 ms` (**142× faster p50**).
- **Legacy CLI auto-forwarded over warm Unix socket**: `avg = 4.29 ms`, `p50 = 4.20 ms`, `p95 = 5.13 ms` (**6.8× faster p50**).
- **Post-turn recipe mining**: moved off the synchronous `handleRequest` hot path behind a debounced `600 ms` `.unref()` timer (`packages/host/src/agent.ts:5375-5403`), eliminating synchronous `traces.jsonl` + `audit.jsonl` disk scans before returning chat responses.

---

## Blockers

### 1. Paused read-only mode breaks read-only `chrome`/`ide-action` inspections in `steward-os.sh`, while `recipe run` bypasses `STEWARD_ENFORCE_LIVE_PAUSE=1`
- **Where:** `/Users/aashu/coding/my-attempts/remote-control/scripts/steward-os.sh:16-31, 57-80` and `/Users/aashu/coding/my-attempts/remote-control/scripts/steward-tool-guard.mjs:701, 751-758`
- **What's wrong:**
  1. `StewardAgent.invokeClaudeCli` (`packages/host/src/agent.ts:3292`) sets `STEWARD_ENFORCE_LIVE_PAUSE=1` on every turn. In `scripts/steward-os.sh:59`, `is_mutating_action` treats `chrome` and `ide-action` as unconditionally mutating, whereas `ScriptRunner.runOsScript` (`packages/host/src/scripts-runner.ts:95-96`) and `steward-tool-guard.mjs:755` explicitly allow read-only `chrome windows|list-tabs|url|get|wait` and `ide-action inspect|read-reply` when Paused. Calling `steward-os.sh chrome list-tabs` while Paused exits `3` (`steward_paused`).
  2. `scripts/steward-os.sh:16-31` handles `recipe run` before reaching `is_mutating_action`, bypassing the `.control-runtime.json` live-pause check if the user pauses Steward mid-turn.
  3. `scripts/steward-tool-guard.mjs:701` (`SYNTHETIC_OS_INPUT_RE`) omits `act-mark|batch-act|menu-click`, and `inspectReadOnlyBashCommand` (`steward-tool-guard.mjs:751-758`) omits `menu-click --search`.
- **Concrete fix:** Extract `enforce_live_pause_if_needed()` in `scripts/steward-os.sh`, call it inside `recipe run` as well as `is_mutating_action`, exclude read-only `chrome` (`windows|list-tabs|url|get|wait`) and `ide-action` (`inspect|read-reply`) subcommands from `is_mutating_action`, update `steward-tool-guard.mjs`, and add regression tests.
- **Status:** **FIXED** (Round 1 fix pass — verified by `tests/human-activity-control.test.ts` and `tests/tool-approval-and-stop.test.ts`).

### 2. `OverlayColor` drift (`'cyan'` vs `'sky'`) between `@steward/shared` / `StewardBanner.swift` and `@steward/pwa`
- **Where:** `/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/live-types.ts:29`, `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/types.ts:716`, and `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveOverlayLayer.tsx:37`
- **What's wrong:** `OverlayColorSchema` in `@steward/shared`, `StewardBanner.swift:39`, and `scripts/lib/live-actions.mjs:377` define `'amber' | 'cyan' | 'emerald' | 'rose'`, whereas PWA `types.ts` and `LiveOverlayLayer.tsx` define `'sky'` instead of `'cyan'`. Any `--color cyan` annotation renders cyan on the Mac desktop overlay but silently falls back to amber on the phone's `LiveView`.
- **Concrete fix:** Align `OverlayColor` in `packages/pwa/src/types.ts` and `COLOR_STYLES` in `LiveOverlayLayer.tsx` to `'amber' | 'cyan' | 'emerald' | 'rose'`.
- **Status:** **FIXED** (Round 1 fix pass — verified by `npm -w @steward/pwa run typecheck` and `tests/steward-live-e2e.test.ts`).

### 3. `HelperDaemonClient.request` does not recycle a wedged or unlinked daemon process after socket failure
- **Where:** `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/helper-daemon.ts:276-288`
- **What's wrong:** If `sendOverSocket` throws (e.g. `ECONNREFUSED`, `ENOENT`, or RPC timeout because the daemon hung), `request()` falls back to `execFileAsync` for that call but leaves `this.daemonProc` alive, so subsequent calls either hit the same hung socket until timeout or fail to respawn cleanly.
- **Concrete fix:** Add a `resetDeadDaemon()` helper in `HelperDaemonClient` called when `sendOverSocket` fails so the wedged child process is killed, stale `socketPath` is unlinked, and the very next RPC respawns a clean warm daemon.
- **Status:** **FIXED** (Round 1 fix pass — verified by `tests/live-engine-perception-overlay.test.ts`).

### 4. `LiveView.tsx` pushed across the 1,000-line threshold (`900 → 1,111` lines)
- **Where:** `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveView.tsx:1-1111`
- **What's wrong:** Presumptive structural blocker (Step 4 Rule 1): adding the Co-Pilot toolbar, run banner, voice hooks, and thumb-zone bar pushed `LiveView.tsx` over 1,000 lines because three bottom sheets (`Target Picker`, `Stream Quality & Latency`, `VNC Password`, lines `878–1109`) remain inlined in the video canvas component.
- **Concrete fix:** Extract the three bottom sheets into `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveViewSheets.tsx` (strictly mobile-only, zero desktop breakpoints), bringing `LiveView.tsx` back under ~880 lines.
- **Status:** **FIXED** (Round 1 fix pass — `LiveView.tsx` reduced to 864 lines; verified by `npm -w @steward/pwa run build` and live browser runtime test).

### 5. `StewardHelperLive.swift` authored over 1,000 lines (`1,184` lines)
- **Where:** `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelperLive.swift:1-1184`
- **What's wrong:** Presumptive structural blocker (Step 4 Rule 1): `StewardHelperLive.swift` bundles UI-delta probing, menu-bar AX navigation, Set-of-Mark + Vision OCR perception, AND the POSIX `AF_UNIX` daemon server + CLI client forwarder in one `1,184`-line file.
- **Concrete fix:** Split daemon output capture, `ActionSpeedProfile`, and the `AF_UNIX` server/forwarder into `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelperSocket.swift` and update `/Users/aashu/coding/my-attempts/remote-control/native/macos/build.sh`, keeping both Swift files under ~860 lines.
- **Status:** **FIXED** (`StewardHelperLive.swift` reduced to 770 lines and `StewardHelperSocket.swift` is 415 lines; verified by `npm run build:native` and `tests/live-engine-perception-overlay.test.ts`).

### 6. Two-tap `PATCH /api/config` race in `LiveSpeedSheet` & duplicated `/internal/config` + `/api/config` handlers
- **Where:** `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts:1170-1200, 3132-3158, 3568` and `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/App.tsx:669-684`
- **What's wrong:**
  1. Tapping `Fast` and `Hands-Free Live Voice` rapidly in `LiveSpeedSheet` fires two concurrent `PATCH /api/config` requests. Both read the pre-save `config` snapshot before `await saveStewardConfig(paths, merged)` resolves, so the second response clobbers the first tap's field!
  2. `PATCH /internal/config` and `PATCH /api/config` duplicated the exact 28-line merge + save + side-effect block (`thermo-nuclear-review` Step 4 Rule 8).
  3. `StewardHostRuntime` returned `config` by value at startup instead of `get config() { return config; }`, leaving `runtime.config` stale after config updates.
- **Concrete fix:** Extract a single `applyConfigPatch()` serialized through `configSaveChain` in `server.ts`, expose `get config()` on `StewardHostRuntime`, and guard `handleUpdateLiveConfig` in `App.tsx` with `liveConfigRef` + monotonic `liveConfigSeqRef`.
- **Status:** **FIXED** (verified by concurrent `Promise.all` race test in `tests/steward-live-e2e.test.ts` and real `390×844` Chromium browser double-click E2E verification).

---

## Code-Judo / Simplification

1. **Deduplicate `LiveView` vs `GeneralChat` voice transcript handling (follow-up):** Both components check `isVoiceStopCommand(text)` and `liveConfig.handsFreeVoice` before deciding whether to stop, auto-submit, or append to draft. A tiny `routeVoiceTranscript()` helper could unify both handlers if a third composer (`TaskDetailView`) adopts hands-free mode later.
2. **Share `live-actions.mjs` step runner with `LivePerceptionEngine` if CLI standalone mode is retired (follow-up):** Today `scripts/lib/live-actions.mjs` runs standalone from Claude's `Bash` tool without importing `@steward/host/dist`, while `LivePerceptionEngine` exposes the typed TypeScript API inside `@steward/host`. Keeping both thin and delegating heavy AX/OCR/socket work to `steward-helper` avoids cross-process Node boot overhead.

---

## Performance

- **Native Helper RPC (`N = 30` on macOS):** `28.55 ms` p50 cold spawn → **`0.20 ms` p50** over `HelperDaemonClient` Unix socket (**142× speedup**), and **`4.20 ms` p50** when legacy bash scripts invoke `steward-helper` via `tryForwardViaUnixSocket`.
- **Turn-0 Multimodal Images:** Uploaded images `<= 1.6 MB` are passed inline as `stream-json` base64 image blocks (`packages/host/src/agent.ts:5008-5023`), saving a full extra Claude `Read` tool round-trip (`~3–6 s`).
- **Prompt Prefix Stability:** Static rules sit at byte 0 of `buildSystemPrompt` (`agent.ts:2610`), preventing ticking clocks from busting prompt prefix caches across consecutive turns.
- **Post-Turn Recipe Mining:** Moved off the response critical path onto a `600 ms` debounced `.unref()` background timer (`agent.ts:5376`).

---

## Risks / Questions

1. **macOS Screen Recording TCC absence:** On Macs where the user granted Accessibility but *not* Screen Recording, `captureSCImageSync` returns `screen_recording_not_granted` without prompting; `WindowDeltaProbe` falls back cleanly to AX focus/dialog/tree-digest delta, and `perceive` returns AX marks without OCR marks. Documented and tested.
2. **Claude CLI `--resume` flag compatibility across future CLI upgrades:** Mitigated by `agent.ts:5089-5098`, which catches non-timeout/non-abort `--resume` failures, calls `sessionContinuity.invalidateSession(channel, true)`, and retries seamlessly with the compacted carry-over summary.

---

## Suggested Improvements

1. **Viewport-aware label clamping on mobile `LiveOverlayLayer`:** Currently `max-w-[220px] truncate` prevents wide labels from overflowing, though an annotation placed at `nx = 0.98` could clip slightly at the right edge of the video box if zoomed at `1.0×`.

---

## Docs Freshness

- `/Users/aashu/coding/my-attempts/remote-control/skills/mac-control/SKILL.md` updated with the 5-Rung Workaround Escalation Protocol (`menu-click`, `perceive`, `act-mark`, `batch-act`, `annotate`).
- `/Users/aashu/coding/my-attempts/remote-control/AGENTS.md` mobile-only PWA constraints verified across all new and modified `packages/pwa` files (`0` desktop breakpoints, `>= 44×44px` touch targets, `16px` inputs, `BottomSheet`s).

---

## TLDR

### Blockers
1. **Asking Steward to check Chrome tabs or IDE replies while Paused fails with a pause error, while `recipe run` misses the live-pause guard.**
   - `scripts/steward-os.sh:59` treats every `chrome` and `ide-action` call as mutating even when it is only listing open tabs or reading a reply, while `recipe run` (`steward-os.sh:16`) exits before checking `.control-runtime.json`.
   - A user in Paused read-only mode gets errors on safe status questions, and pausing mid-turn would not block a `recipe run` step. *(Fixed in Round 1 fix pass.)*

2. **Cyan screen highlights show up as amber on the phone's Live View.**
   - The host and Mac desktop overlay define `'cyan'` (`packages/shared/src/live-types.ts:29`), while the mobile app's overlay color map (`packages/pwa/src/components/LiveOverlayLayer.tsx:37`) expected `'sky'`.
   - When Steward highlights a button in cyan, the phone screen shows a different color than the Mac screen. *(Fixed in Round 1 fix pass.)*

3. **A crashed or hung native helper socket isn't recycled immediately after an RPC failure.**
   - `HelperDaemonClient.request` (`packages/host/src/helper-daemon.ts:284`) falls back to spawning a one-off binary when socket communication fails, without killing the wedged daemon process.
   - Follow-up UI actions could stay on the slower `28 ms` fallback path instead of healing back to the `0.2 ms` warm daemon. *(Fixed in Round 1 fix pass.)*

4. **`LiveView.tsx` grew past 1,000 lines (`900 → 1,111` lines).**
   - Three bottom sheets (`LiveView.tsx:878-1109`) stay inlined inside the live video stream component alongside the new Co-Pilot controls.
   - Makes the mobile video view harder to maintain and violates the 1,000-line file ceiling. *(Fixed in Round 1 fix pass by extracting `LiveViewSheets.tsx`.)*

5. **`StewardHelperLive.swift` was created at `1,184` lines.**
   - Bundles UI-delta probing, menu-bar navigation, Set-of-Mark + Vision OCR, and the Unix domain socket daemon in one file (`native/macos/StewardHelperLive.swift:1-1184`).
   - Crosses the 1,000-line file ceiling on arrival. *(Fixed by extracting `StewardHelperSocket.swift`.)*

6. **Tapping two controls quickly in the Co-Pilot Speed sheet overwrote the first setting.**
   - Tapping **Fast** and **Hands-Free Live Voice** back-to-back sent two overlapping `PATCH /api/config` requests that both read the old config before saving (`packages/host/src/server.ts:3134`), causing the second save to wipe out the first tap.
   - Rapid taps in `LiveSpeedSheet` could silently revert the speed mode the user just selected. *(Fixed by serializing config patches through `applyConfigPatch()` + `configSaveChain` and sequencing optimistic updates in `App.tsx`.)*

### Code-Judo / Simplification
- **Unify voice stop/hands-free routing helper across composers** if hands-free auto-send is later added to `TaskDetailView`.

### Performance
- **Warm native Unix-socket daemon cuts helper RPC latency 142×** (`28.55 ms` p50 → `0.20 ms` p50 across 30 runs on macOS), inline Turn-0 `stream-json` images save an extra `Read` round-trip, and post-turn recipe mining no longer blocks chat responses.

### Risks / Questions
- **Macs without Screen Recording permission** cleanly degrade to AX-only UI deltas and AX-only `perceive` marks without triggering TCC popups.
- **Claude CLI `--resume` errors** automatically fall back to a fresh process seeded with the compacted session summary.

### Suggested Improvements
- **Clamp callout badge horizontal offset near right-edge (`nx > 0.85`)** in `LiveOverlayLayer.tsx` so right-edge labels never clip at `1×` zoom.

---

## Verdict

- **Round 1 Verdict:** `Block` (6 Blockers identified across review + live `390×844` mobile browser runtime verification; all 6 fixed; note: commits intentionally withheld per hard user rule prohibiting `git commit` without explicit user permission)
- **Round 2 Re-Review Verdict (post-fix):** `Approve` — all 6 Blockers resolved, zero files newly crossing 1,000 lines (`LiveView.tsx` = 849 lines, `StewardHelperLive.swift` = 770 lines, `StewardHelperSocket.swift` = 415 lines), duplicated `/api/config` + `/internal/config` handlers unified and serialized, zero desktop breakpoints across `packages/pwa`, real `390×844` mobile browser E2E runtime check passing (`scrollWidth === 390`, `44px` hit targets, `16px` textareas, live WS `cyan` overlay render & clear, rapid multi-toggle speed persistence), and unit/integration/E2E suites green.
