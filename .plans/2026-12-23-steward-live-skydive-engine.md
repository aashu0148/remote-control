# Steward Live Engine — Implementation Plan

**Spec / source:** `/Users/aashu/coding/my-attempts/remote-control/.specs/2026-12-23-steward-live-skydive-engine.md`  
**Branch:** `main` (autonomous mode; do NOT run `git commit` without explicit user permission)

## Progress
- [x] Task 1: Add `LiveConfig`, overlay, perception, UI-delta, and batch-action schemas in `@steward/shared` and rebuild shared artifacts
- [x] Task 2: Build persistent `steward-helper serve` Unix-socket daemon, action speed profiles, closed-loop UI-delta self-healing, `menu-click`, `perceive`, and `StewardBanner` desktop annotation overlay
- [x] Task 3: Add OS scripts (`perceive`, `act-mark`, `batch-act`, `menu-click`, `annotate`), fix `chrome.sh` target-window bug, and add `.control-runtime.json` pause check in `steward-os.sh`
- [x] Task 4: Implement `HelperDaemonClient`, `OverlayManager`, and `LivePerceptionEngine` in `@steward/host` with unit tests
- [x] Task 5: Implement `SessionContinuityStore` (multi-turn `--resume`, cache-stable prompt split, `modelSpeed` router, inline `stream-json` images) with unit tests
- [x] Task 6: Implement `ToolApprovalBridge` (`/internal/tool-approval`), upgrade `steward-tool-guard.mjs` (`Bash|Write|Edit|MultiEdit` + live pause), and fix POSIX process-group Stop
- [x] Task 7: Wire Live Engine into `StewardAgent`, `ScriptRunner`, and `server.ts` (`/api/overlay`, `/api/chat/reset`, `/api/chat/compact`, `/ws/stt` speculative voice pre-warm, backgrounded recipe mining, tightened pre-LLM regexes)
- [x] Task 8: Build mobile-only `LiveOverlayLayer`, `LiveSpeedSheet`, `VoiceInputButton` streaming/VAD enhancements, and `LiveView` + `GeneralChat` Co-Pilot controls
- [x] Task 9: Run full build, native compilation, unit + integration test suite, and `thermo-nuclear-review` audit

## Dependencies
- `Task 2` and `Task 3` are independent of `Task 1`, while `Task 4`, `Task 5`, `Task 6` depend on `Task 1`.
- `Task 4` utilizes `Task 2` & `Task 3` native/script capabilities for macOS integration tests.
- `Task 7` depends on `Tasks 4, 5, 6`.
- `Task 8` depends on `Tasks 1, 7`.
- `Task 9` depends on `Tasks 1–8`.

---

## Task 1: Add `LiveConfig`, overlay, perception, UI-delta, and batch-action schemas in `@steward/shared` and rebuild shared artifacts

**Depends on:** none  
**Files:**
- Create: `/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/live-types.ts`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/types.ts` — import `LiveConfigSchema` & `OverlayAnnotationSchema`, add `live: LiveConfigSchema.default({})` to `StewardConfigSchema`, add `overlays?: OverlayAnnotation[]` to `WsSnapshot`, add `{ type: 'overlay_updated'; payload: OverlayAnnotation[] }` to `WsEvent`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/index.ts` — re-export `./live-types.js`

**Steps:**
1. Create `/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/live-types.ts` defining Zod schemas and TS types:
   - `ModelSpeedModeSchema = z.enum(['fast', 'balanced', 'deep'])`
   - `ActionSpeedModeSchema = z.enum(['fast', 'balanced', 'deliberate'])`
   - `LiveConfigSchema = z.object({ modelSpeed: ModelSpeedModeSchema.default('balanced'), fastModel: z.string().default('sonnet'), actionSpeed: ActionSpeedModeSchema.default('balanced'), verifyUiDelta: z.boolean().default(true), annotationsEnabled: z.boolean().default(true), handsFreeVoice: z.boolean().default(false) })`
   - `UiActionDeltaSchema`, `OverlayAnnotationSchema`, `OverlayAnnotationInputSchema`, `PerceptionMarkSchema`, `PerceptionSnapshotSchema`, `BatchActionStepSchema`, `BatchActionResultSchema`.
2. Update `/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/types.ts` and `/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/index.ts`.
3. Immediately run `npm -w @steward/shared run build` so `@steward/host` and `@steward/pwa` pick up generated `.d.ts` and `.js` outputs.
4. Escape hatch: If any existing schema test breaks due to new default keys on `StewardConfigSchema`, re-decide via the `ship-it` resolution ladder, record in the spec's Autonomous Decisions, and continue.

**Verify:**
```bash
npm -w @steward/shared run build && npm -w @steward/shared run typecheck
# Expected: zero TypeScript errors and clean build exit 0
```

**Out of scope:** Modifying host or PWA logic in this task.

---

## Task 2: Build persistent `steward-helper serve` Unix-socket daemon, action speed profiles, closed-loop UI-delta self-healing, `menu-click`, `perceive`, and `StewardBanner` desktop annotation overlay

**Depends on:** none  
**Files:**
- Create: `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelperLive.swift`
- Create: `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelperSocket.swift` (extracted Unix-socket RPC server, client auto-forwarder, and speed profiles keeping both Swift files `< 1,000` lines)
- Modify: `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelper.swift` — add `tryForwardToWarmSocket(args)` fast-path on startup, use `currentActionSpeedProfile()` in `waitForElectronAXTree` / `clickAt` / `dragFromTo` / `typeText` / `pasteMedia`, cache `warmElectronPids`, add `WindowDeltaProbe` verification + automatic `ax_press -> mouse_click_fallback` retry in `clickElement`, and wire `serve`, `ping`, `capture-frame`, `perceive`, `menu-search`, `menu-click` commands
- Modify: `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardBanner.swift` — add click-through transparent `AnnotationOverlayController` rendering `/internal/overlay` (`box`, `circle`, `pointer`, `callout`, `cursor_pulse`) across active displays
- Modify: `/Users/aashu/coding/my-attempts/remote-control/native/macos/build.sh` — compile `StewardHelper.swift` + `StewardHelperLive.swift` together into `native/macos/bin/steward-helper`

**Steps:**
1. Create `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelperLive.swift` implementing:
   - `ActionSpeedProfile` (`fast` / `balanced` / `deliberate`) read from `--speed <mode>`, `STEWARD_ACTION_SPEED`, or `$STEWARD_HOME/config.json`.
   - `warmElectronPids: Set<Int32>`: skip repeated 540 ms `waitForElectronAXTree` sleeps once a PID's AXWebArea is populated.
   - `WindowDeltaProbe`: captures 32×24 grayscale luma grid of target `CGWindowID` (`CGWindowListCreateImage` for that window bounds) + focused AX element summary + dialog count + window count; `waitForUiDelta(before, maxWaitMs: 110)` polls at `25 ms`, `60 ms`, `110 ms` and returns early on first change with `UiDeltaOut`.
   - `MenuBarNavigator`: `menuSearch(pid:query:)` and `menuClick(pid:query:)` walking `kAXMenuBarAttribute` items (skipping Apple menu system shutdown/logout items), scoring normalized titles & menu paths (e.g. `"View > Toggle Word Wrap"` or `"Dark Mode"`), and pressing the top match via `kAXPressAction`.
   - `PerceptionEngine`: `captureWindowOrScreenCGImage(windowId:maxDim:)` (`capture-frame`), plus `perceiveUI(pid:windowId:outputPath:)` combining interactive AX elements + `VNRecognizeTextRequest` OCR bounding boxes (deduplicated when IoU > 0.45), painting crisp `[1..N]` high-contrast numbered badges via CoreGraphics, saving JPEG to `outputPath`, and outputting JSON `{ ok, imagePath, width, height, logicalFrame, marks: [...] }`.
   - `HelperUnixSocketServer`: POSIX `AF_UNIX` `SOCK_STREAM` server (`0600` chmod) accepting newline-delimited JSON `{ "id": "...", "args": ["list-windows", ...], "speed": "fast" }`, capturing stdout JSON output (via thread-safe buffer sink or pipe redirection per request on main runloop queue), and returning `{ "id": "...", "exitCode": 0, "stdout": "...", "stderr": "..." }`, plus `tryForwardViaUnixSocket(args:)` client fast-path when `STEWARD_HELPER_NO_SOCKET != "1"` and `$STEWARD_HOME/.helper.sock` is live.
2. Update `StewardHelper.swift`:
   - Route CLI output through an interceptable `emitLine(_:)` / `jsonOut` buffer when servicing socket requests so zero process spawns occur inside `serve`!
   - In `clickElement`, capture `beforeProbe = captureWindowDeltaProbe(...)`; after `AXUIElementPerformAction(chosenElem, kAXPressAction)`, call `waitForUiDelta(beforeProbe)`. If `!delta.uiChanged`, check focus and automatically retry via `clickAt(...)` (`method = "mouse_click_auto_fallback"`), re-probe delta, and include `delta` on `ClickElementOut`.
3. Update `StewardBanner.swift` to poll `/internal/overlay` alongside `/internal/control` and draw active annotations on a borderless, transparent, `.floating`, `ignoresMouseEvents = true` `NSWindow` covering `NSScreen.main`.
4. Update `native/macos/build.sh` to pass `"$SCRIPT_DIR/StewardHelperLive.swift"` into `swiftc` when building `steward-helper`, and run `npm run build:native`.

**Verify:**
```bash
npm run build:native && ./native/macos/bin/steward-helper screen-bounds
# Expected: compiles steward-helper, steward-sleep-guard, steward-banner, steward-stream cleanly with exit 0 and outputs valid JSON with "width" and "height"
```

**Out of scope:** Linux AT-SPI daemonization (Linux scripts retain direct CLI execution).

---

## Task 3: Add OS scripts (`perceive`, `act-mark`, `batch-act`, `menu-click`, `annotate`), fix `chrome.sh` target-window bug, and add `.control-runtime.json` pause check in `steward-os.sh`

**Depends on:** Task 2  
**Files:**
- Modify: `/Users/aashu/coding/my-attempts/remote-control/scripts/macos/chrome.sh` — resolve Chrome's frontmost PID and `mac-<wid>` window ID before invoking `"$HELPER" click`, `"$HELPER" move`, and `"$HELPER" scroll`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/scripts/steward-os.sh` — add live `.control-runtime.json` `paused`/`quit` guard on mutating actions (when file exists and explicitly says `"state": "paused"` or `"quit"`), and update usage list
- Create: `/Users/aashu/coding/my-attempts/remote-control/scripts/macos/perceive.sh`
- Create: `/Users/aashu/coding/my-attempts/remote-control/scripts/macos/act-mark.sh`
- Create: `/Users/aashu/coding/my-attempts/remote-control/scripts/macos/batch-act.sh`
- Create: `/Users/aashu/coding/my-attempts/remote-control/scripts/macos/menu-click.sh`
- Create: `/Users/aashu/coding/my-attempts/remote-control/scripts/macos/annotate.sh`
- Create: `/Users/aashu/coding/my-attempts/remote-control/scripts/lib/live-actions.mjs` — cross-platform Node implementation for `act-mark`, `batch-act`, and `annotate` reading `$STEWARD_HOME/live-marks.json` and calling loopback `/internal/overlay` + `steward-helper`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/skills/mac-control/SKILL.md` & `/Users/aashu/coding/my-attempts/remote-control/skills/chrome-control/SKILL.md` — document the 5-Rung Workaround Escalation Protocol and new commands

**Steps:**
1. In `/Users/aashu/coding/my-attempts/remote-control/scripts/macos/chrome.sh`, add `resolve_chrome_target()` querying `"$HELPER" list-windows` for the focused `Google Chrome` window (`pid` and `id`) and pass `--pid "$CHROME_PID" --window "$CHROME_WIN"` to `"$HELPER" click`, `"$HELPER" move`, and `"$HELPER" scroll`.
2. In `/Users/aashu/coding/my-attempts/remote-control/scripts/steward-os.sh`, add `is_mutating_action` support for `act-mark`, `batch-act`, `menu-click` (read-only `--search` exempted), and check `$STEWARD_HOME/.control-runtime.json` before executing mutating OS actions when `STEWARD_ENFORCE_LIVE_PAUSE != "0"`.
3. Create `scripts/lib/live-actions.mjs` + `scripts/macos/{perceive,act-mark,batch-act,menu-click,annotate}.sh` (`chmod +x`):
   - `perceive.sh [window-id] [pid]`: calls `steward-helper perceive`, writes `$STEWARD_HOME/live-marks.json`, and prints compact mark table + annotated JPEG path.
   - `act-mark.sh <mark-id> [click|double|right|type "<text>" [--enter]]`: resolves mark `#<mark-id>` from `$STEWARD_HOME/live-marks.json`, focuses target window if needed, posts a subtle `cursor_pulse` annotation if host is running, clicks `(mark.x, mark.y)` with `--pid` + `--window`, and optionally types text.
   - `batch-act.sh '<steps-json>'`: executes a sequence of `{ mark?, click?, type?, enter?, hotkey?, menu?, waitMs? }` steps with per-step focus & dialog-change verification, stopping cleanly on unexpected modal or error and returning completed steps + delta.
   - `menu-click.sh <pid> "<query>" [--search]`: searches or clicks app menu bar items via `steward-helper menu-search` / `menu-click`.
   - `annotate.sh <callout|box|circle|pointer|clear> ...`: posts or clears visual overlays via `/internal/overlay` (or `$STEWARD_HOME/overlays.json` fallback).
4. Update `skills/mac-control/SKILL.md` with the 5-Rung Workaround Escalation Protocol.

**Verify:**
```bash
bash -n scripts/macos/chrome.sh scripts/steward-os.sh scripts/macos/perceive.sh scripts/macos/act-mark.sh scripts/macos/batch-act.sh scripts/macos/menu-click.sh scripts/macos/annotate.sh && grep -n -- "--pid" scripts/macos/chrome.sh
# Expected: bash syntax check exits 0 and chrome.sh passes --pid and --window on click/move/scroll
```

**Out of scope:** Changing `ide-adapters.mjs` chat tab logic.

---

## Task 4: Implement `HelperDaemonClient`, `OverlayManager`, and `LivePerceptionEngine` in `@steward/host` with unit tests

**Depends on:** Task 1, Task 2, Task 3  
**Files:**
- Create: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/helper-daemon.ts`
- Create: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/overlay.ts`
- Create: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/live-perception.ts`
- Create: `/Users/aashu/coding/my-attempts/remote-control/tests/live-engine-perception-overlay.test.ts`

**Steps:**
1. Create `HelperDaemonClient` (`packages/host/src/helper-daemon.ts`):
   - Spawns and supervises `steward-helper serve --socket $STEWARD_HOME/.helper.sock` on macOS (lazy-started or explicit `start()`, clean `stop()` removing socket file).
   - `request(args: string[], options?: { speed?: ActionSpeedMode; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string }>` over persistent or pooled `net.createConnection(socketPath)` with automatic fallback/restart on broken socket.
2. Create `OverlayManager` (`packages/host/src/overlay.ts`):
   - Stores active `OverlayAnnotation[]`, prunes expired items automatically on timer + read, emits `'change'` event on add/remove/clear/expire, supports `addAnnotation(input)`, `pulsePoint(x, y, label?, windowId?)`, `clear(id?)`, and `listActive()`.
3. Create `LivePerceptionEngine` (`packages/host/src/live-perception.ts`):
   - Connects to `ScreenStreamManager` / `HelperDaemonClient` to track latest screen motion & hold a warm JPEG frame cache (`captureFastFrame(windowId?, maxDim?)`).
   - `perceive(options?: { windowId?: string; pid?: number })`: runs Set-of-Mark perception, persists `$STEWARD_HOME/live-marks.json`, and returns `PerceptionSnapshot`.
   - `actOnMark(markId: number, action?: ...)` and `batchAct(steps: BatchActionStep[])`: executes actions with focus/modal guard and automatic `OverlayManager.pulsePoint`.
   - `encodeImageAsContentBlock(filePath: string, maxBytes?: number)`: reads image from disk in Node memory (never logging binary/base64!) and returns Anthropic `stream-json` `{ type: 'image', source: { type: 'base64', media_type, data } }` block when under size cap.
4. Write unit + macOS socket integration tests in `/Users/aashu/coding/my-attempts/remote-control/tests/live-engine-perception-overlay.test.ts`.

**Verify:**
```bash
npm -w @steward/host run typecheck && npx vitest run tests/live-engine-perception-overlay.test.ts
# Expected: typecheck exits 0 and all tests in live-engine-perception-overlay.test.ts pass
```

**Out of scope:** Wiring HTTP routes (handled in Task 7).

---

## Task 5: Implement `SessionContinuityStore` (multi-turn `--resume`, cache-stable prompt split, `modelSpeed` router, inline `stream-json` images) with unit tests

**Depends on:** Task 1  
**Files:**
- Create: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/session-continuity.ts`
- Create: `/Users/aashu/coding/my-attempts/remote-control/tests/session-continuity-speed.test.ts`

**Steps:**
1. Create `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/session-continuity.ts` implementing:
   - `SessionContinuityStore` persisted atomically at `$STEWARD_HOME/chats/sessions.json`:
     - `getResumableSession(channel, criteria: { cliKind, model, cwd, nowMs })`: returns active record if `turnCount < 24`, `estimatedChars < 180_000`, `ageMs < 6 * 3600_000`, and `(cliKind, model, cwd)` match; otherwise returns `{ resumeId: undefined, carryOverSummary?: string }`.
     - `recordCompletedTurn(channel, meta: { sessionId, cliKind, model, cwd, promptChars, replyChars, summarySnippet })`.
     - `resetChannel(channel)` (`/clear`) and `compactChannel(channel, summary)` (`/compact`).
   - `selectModelForTurn(params: { prompt: string; channel: string; claudeModel: string; liveConfig: LiveConfig; hasAttachments: boolean })`:
     - `'deep'` -> `claudeModel`
     - `'fast'` -> `liveConfig.fastModel`
     - `'balanced'` -> classifies interactive GUI / window / Chrome / quick-status prompts to `liveConfig.fastModel` (`sonnet`) while keeping deep coding / multi-file architecture / refactoring requests on `claudeModel` (`opus`).
   - `assertStaticPromptIsCacheClean(systemPrompt: string)` / `splitStaticAndDynamicPrompt(...)` helper ensuring zero wall-clock timestamps or `"Xs ago"` strings contaminate `--append-system-prompt`.
   - `buildStreamJsonUserPayload(text: string, imageBlocks: AnthropicImageBlock[])`: constructs valid Claude `--input-format stream-json` user frame supporting multimodal `[...imageBlocks, { type: 'text', text }]` content arrays.
2. Write comprehensive tests in `/Users/aashu/coding/my-attempts/remote-control/tests/session-continuity-speed.test.ts`.

**Verify:**
```bash
npm -w @steward/host run typecheck && npx vitest run tests/session-continuity-speed.test.ts
# Expected: typecheck exits 0 and all tests in session-continuity-speed.test.ts pass
```

**Out of scope:** Modifying `agent.ts` directly (done in Task 7).

---

## Task 6: Implement `ToolApprovalBridge` (`/internal/tool-approval`), upgrade `steward-tool-guard.mjs` (`Bash|Write|Edit|MultiEdit` + live pause), and fix POSIX process-group Stop

**Depends on:** Task 1  
**Files:**
- Create: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/tool-approval-bridge.ts`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/scripts/steward-tool-guard.mjs` — enforce live `.control-runtime.json` pause/quit state, validate `Write`/`Edit`/`MultiEdit` target `file_path` against `STEWARD_PROJECT_ROOTS` + `$STEWARD_HOME/skills|recipes|memory` (blocking sensitive paths like `~/.ssh`, `~/.zshrc`, `~/.steward/config.json`, `~/.steward/auth.json`), and if `STEWARD_APPROVAL_URL` + `STEWARD_INTERNAL_TOKEN` are set, POST to `/internal/tool-approval` to await real-time phone confirmation before exiting 0 (approved) or 2 (denied/timeout)
- Create: `/Users/aashu/coding/my-attempts/remote-control/tests/tool-approval-and-stop.test.ts`

**Steps:**
1. Create `ToolApprovalBridge` (`packages/host/src/tool-approval-bridge.ts`):
   - Coordinates pending mid-turn tool approval requests (`requestApproval({ channel, toolName, targetSummary, reasons, timeoutMs })`), creating a `ConfirmationRequest` in `AuditAndJournalStore`, triggering `onPushNotify` + `onBroadcastConfirmations`, and resolving `{ approved: true | false }` as soon as the user calls `POST /api/confirmations/:id/resolve` (or auto-denying on abort/timeout).
   - Tracks session-approved command/path fingerprints per channel so approving a tool once doesn't double-prompt on immediate retry within the same turn.
2. Update `/Users/aashu/coding/my-attempts/remote-control/scripts/steward-tool-guard.mjs`:
   - Check `$STEWARD_HOME/.control-runtime.json` when `STEWARD_ENFORCE_LIVE_PAUSE === '1'`: if `state !== 'active'`, block any mutating `Bash` or `Write`/`Edit`/`MultiEdit`.
   - Add `Write`/`Edit`/`MultiEdit` inspection on `toolInput.file_path` / `toolInput.path`: allow writes inside configured `projectRoots`, `/tmp`, or `$STEWARD_HOME/(skills|recipes|memory)`, and require phone confirmation (or block) for sensitive dotfiles/configs outside roots.
   - When blocked with `BLOCKED_REQUIRES_PHONE_CONFIRMATION` and `process.env.STEWARD_APPROVAL_URL` is set, perform an HTTP POST with `fetch` (`AbortSignal.timeout(85_000)`) to await live phone approval; if `{ approved: true }`, exit `0`, otherwise exit `2`. (When `STEWARD_APPROVAL_URL` is unset, exit `2` immediately so all existing synchronous guard tests run unchanged!).
3. Write tests in `/Users/aashu/coding/my-attempts/remote-control/tests/tool-approval-and-stop.test.ts` verifying live mid-turn approval, denial, `Write`/`Edit` path protection, live Pause blocking, and process-group `SIGKILL` termination of stubborn child/grandchild processes.

**Verify:**
```bash
npm -w @steward/host run typecheck && npx vitest run tests/tool-approval-and-stop.test.ts
# Expected: typecheck exits 0 and all tests in tool-approval-and-stop.test.ts pass
```

**Out of scope:** Mobile confirmation card UI changes (existing `ConfirmationRequest` card in `GeneralChat.tsx` already renders and resolves `store` confirmations!).

---

## Task 7: Wire Live Engine into `StewardAgent`, `ScriptRunner`, and `server.ts` (`/api/overlay`, `/api/chat/reset`, `/api/chat/compact`, `/ws/stt` speculative voice pre-warm, backgrounded recipe mining, tightened pre-LLM regexes)

**Depends on:** Task 4, Task 5, Task 6  
**Files:**
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/scripts-runner.ts` — add `perceive`, `act-mark`, `batch-act`, `menu-click`, `annotate` to `OsScriptAction`, pass `STEWARD_ACTION_SPEED` from config, and fast-path macOS helper reads/actions via `HelperDaemonClient` when attached
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts` — wire `SessionContinuityStore` (`--resume` across consecutive turns + target workspace `cwd` + `resetChannel` + `compactChannel`), split `buildSystemPrompt` into cache-stable static system prompt (with 5-Rung Workaround Escalation Protocol) + dynamic user-turn preamble, send inline `stream-json` image blocks for image attachments, route model via `selectModelForTurn`, expand `PreToolUse` matcher to `Bash|Write|Edit|MultiEdit` with `STEWARD_APPROVAL_URL`, fix `terminateChild` (`detached: true` + `exitCode === null && signalCode === null` + `-child.pid`), move `autoMineRecipesFromLogs` off the hot turn path (debounced background), tighten `open`/`close`/`assessActionRisk` pre-LLM hijackers, and add `prewarmForLiveVoice()`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts` — instantiate and expose `helperDaemon`, `overlay`, `livePerception`, `toolApprovalBridge`; add `GET/POST/DELETE /api/overlay`, `GET/POST /internal/overlay`, `POST /internal/tool-approval`, `POST /api/chat/reset`, `POST /api/chat/compact`; merge `config.live` in `PATCH /api/config`; abort active runs on `POST /api/control/pause`; include `overlays` in WS `snapshot` and broadcast `overlay_updated`; call `agent.prewarmForLiveVoice()` on `/ws/stt` partial transcripts
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/index.ts` — export new modules

**Steps:**
1. Update `ScriptRunner` (`packages/host/src/scripts-runner.ts`) to support the new `OsScriptAction` commands and propagate `STEWARD_ACTION_SPEED`.
2. Refactor `StewardAgent` (`packages/host/src/agent.ts`):
   - Keep `--append-system-prompt` 100% static (zero `now=`, zero `${diffSec}s ago`, zero dynamic audit lines) and prepend dynamic Mac/window/task/memory context to the user turn payload (compact delta-only preamble on `--resume` turns!).
   - Persist and reuse `sessionId` via `SessionContinuityStore` on normal `handleRequest` turns (unless disabled or rotated), falling back cleanly if `--resume` fails.
   - Pass inline image content blocks in `writeStreamJsonUserMessage` for attached images (`<= 4` images, `<= 1.5 MB` each) so Turn 0 sees visuals immediately without calling `Read`.
   - Fix `terminateChild` to check `child.exitCode === null && child.signalCode === null` and signal `-child.pid` (when spawned with `detached: process.platform !== 'win32'`) so hung grandchildren never leak.
   - Debounce `autoMineRecipesFromLogs` asynchronously (`setTimeout(..., 1500).unref()`) instead of blocking `runClaudeTurnInternal` completion.
   - Tighten pre-LLM `assessActionRisk` to only gate explicit destructive commands (`rm -rf`, `shutdown now`, `reboot now`, `mkfs`, `dd if=`) rather than normal sentences mentioning `"slack"` or `"mail"`, and restrict `open`/`close` fast-paths so filenames (`auth.ts`), URLs, and PR numbers (`PR 42`) go straight to the LLM.
   - Add `prewarmForLiveVoice(partialText?: string)` warming `inventory.refresh(false)` and `discoverLocalProjects` cache in background while the user is still speaking.
3. Wire all endpoints, WS broadcasts, pause-abort, and clean shutdown (`helperDaemon.stop()`, `overlay.dispose()`) in `packages/host/src/server.ts`.

**Verify:**
```bash
npm -w @steward/host run typecheck && npx vitest run tests/session-continuity-speed.test.ts tests/tool-approval-and-stop.test.ts tests/claude-timeout-recovery.test.ts
# Expected: typecheck exits 0 and all 3 test suites pass
```

**Out of scope:** Watchdog memory thresholds (`packages/watchdog`).

---

## Task 8: Build mobile-only `LiveOverlayLayer`, `LiveSpeedSheet`, `VoiceInputButton` streaming/VAD enhancements, and `LiveView` + `GeneralChat` Co-Pilot controls

**Depends on:** Task 1, Task 7  
**Files:**
- Create: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveOverlayLayer.tsx`
- Create: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveSpeedSheet.tsx`
- Create: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveViewSheets.tsx` (extracted sheets keeping `LiveView.tsx` `< 1,000` lines)
- Copy from (precedent): `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/BottomSheet.tsx` and `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveView.tsx`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/types.ts` — add `LiveConfig`, `ModelSpeedMode`, `ActionSpeedMode`, `OverlayAnnotation`, update `StewardConfig.live`, `WsSnapshot.overlays`, and `WsEvent` (`overlay_updated`)
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/router.ts` — add `'live-speed'` to `SheetKind` and `VALID_SHEETS`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/api.ts` — add `resetChat`, `compactChat`, `getOverlays`, `clearOverlays`, and `updateLiveConfig` helpers
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/VoiceInputButton.tsx` — add `onPartialTranscript?: (text: string) => void` and `autoFinishOnSilence?: boolean` (~1.15s post-speech silence auto-stop when `handsFreeVoice` is active), plus live partial-transcript subtitle pill
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveView.tsx` — render `LiveOverlayLayer` over the video stream, add top active-run live status + `44×44px` **Stop** button, add `⚡ Speed` pill opening `LiveSpeedSheet`, and add `VoiceMicButton` + mid-run Steward steering toggle in the bottom thumb-zone composer
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/GeneralChat.tsx` & `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/App.tsx` — wire `overlays`, `liveConfig`, `LiveSpeedSheet`, `/clear` (`New Session`), hands-free voice auto-submit/live voice steering (including voice `"stop"` / `"cancel"` emergency interrupt when a run is active!)

**Steps:**
1. Strictly follow `AGENTS.md` across every component:
   - Portrait phone-only (`max-w-[430px]`, zero `md:`/`lg:`/`xl:` classes, zero `:hover` dependencies).
   - Minimum `44×44px` (`h-11` / `min-h-[44px]` / `w-11`) touch targets on every button/pill/card.
   - `text-[16px]` (`text-base`) on all `<input>` / `<textarea>` elements.
   - Slide-up `BottomSheet` for `LiveSpeedSheet`.
2. Build `LiveOverlayLayer.tsx` rendering normalized `box`, `circle`, `pointer`, `callout`, and `cursor_pulse` annotations aligned to the video canvas (or target window bounds in window crop mode), plus a `44×44px` floating `Clear Marks` pill when non-pulse annotations are visible.
3. Build `LiveSpeedSheet.tsx` using `BottomSheet.tsx` with 3-way segmented touch cards for **Model Speed** (`Fast`, `Balanced`, `Deep`), **Action Speed** (`Fast`, `Balanced`, `Deliberate`), and toggle rows (`min-h-[48px]`) for **On-Screen Callouts** and **Hands-Free Live Voice**, plus a `New Clean Session` (`/clear`) action button.
4. Enhance `VoiceInputButton.tsx` with `onPartialTranscript` and optional `autoFinishOnSilence` (triggers `stopRecording()` after speech was detected for ≥350 ms followed by ≥1150 ms of silence below `SPEECH_RMS_THRESHOLD`).
5. Upgrade `LiveView.tsx`, `GeneralChat.tsx`, and `App.tsx` so the user can watch the 24 fps stream, see annotations live, adjust speed modes, and talk/steer/stop Steward mid-flight from their thumb zone.

**Verify:**
```bash
npm -w @steward/pwa run typecheck && npm -w @steward/pwa run build
# Expected: zero TypeScript errors, Vite production bundle builds cleanly, and grep for md:/lg:/xl: in new files returns 0 matches
```

**Out of scope:** Desktop multi-column UI (strictly prohibited by `AGENTS.md`).

---

## Task 9: Run full build, native compilation, unit + integration test suite, and `thermo-nuclear-review` audit

**Depends on:** Tasks 1–8  
**Files:**
- Create: `/Users/aashu/coding/my-attempts/remote-control/tests/steward-live-e2e.test.ts` — end-to-end integration test covering `LiveConfig` updates, `SessionContinuityStore` multi-turn `--resume` + `/api/chat/reset` + `/api/chat/compact`, `OverlayManager` `/api/overlay` + WS `overlay_updated`, mid-turn `/internal/tool-approval` phone confirmation flow, `chrome.sh` target args, and PWA mobile-only constraint checks
- Modify: `/Users/aashu/coding/my-attempts/remote-control/.plans/2026-12-23-steward-live-skydive-engine.md` — check off completed tasks

**Steps:**
1. Write and run `/Users/aashu/coding/my-attempts/remote-control/tests/steward-live-e2e.test.ts`.
2. Run full workspace builds (`npm run build` + `npm run build:native` + `npm run typecheck`) and verify existing & new tests pass.
3. Read `/Users/aashu/.agents/skills/thermo-nuclear-review/SKILL.md` and run a strict `thermo-nuclear-review` pass across all files added/modified relative to `/Users/aashu/.gemini/antigravity/brain/6a2b06cf-5522-4c9a-8080-bd6eae08fe60/scratch/pre-skydive-baseline.patch`, fixing every Blocker or maintainability issue found before reporting completion.

**Verify:**
```bash
npm run build:native && npm run build && npm run typecheck && npx vitest run tests/live-engine-perception-overlay.test.ts tests/session-continuity-speed.test.ts tests/tool-approval-and-stop.test.ts tests/steward-live-e2e.test.ts
# Expected: native Swift binaries, all 4 TS workspaces, typecheck, and all Live Engine unit + E2E test suites pass with 0 errors
```

**Out of scope:** Running `git commit` or `git push` (user global rule forbids committing without explicit permission).
