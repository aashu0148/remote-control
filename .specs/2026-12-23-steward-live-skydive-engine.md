# Spec: Steward Live Engine — Real-Time Computer Use, Closed-Loop Workarounds & Co-Pilot Parity+ with OpenAI Skydive

**Status**: Approved (Autonomous Mode)  
**Date**: 2026-12-23  
**Research & Competitive Audit**: [/Users/aashu/coding/my-attempts/remote-control/docs/skydive-gap-audit.md](file:///Users/aashu/coding/my-attempts/remote-control/docs/skydive-gap-audit.md) · [/Users/aashu/coding/my-attempts/remote-control/docs/claude-code-gap-audit.md](file:///Users/aashu/coding/my-attempts/remote-control/docs/claude-code-gap-audit.md)

## TL;DR

- Replaces cold per-click subprocess spawns and blind open-loop clicks with a persistent warm native `steward-helper serve` Unix-socket daemon (`<10 ms` dispatch), configurable `actionSpeed` (`fast` / `balanced` / `deliberate`), and automatic post-action UI-delta verification (`ax_press` auto-falls back to physical `CGEvent` click when pixels/AX don't change).
- Connects Steward's AI directly to live screen perception via `LivePerceptionEngine` + Set-of-Mark (`[1..N]` numbered Accessibility + Apple Vision OCR targets), `menu-click` (`AXMenuBar` search), `batch-act` multi-step execution, and inline `stream-json` multimodal image blocks (zero extra `Read` turns).
- Eliminates 1-turn amnesia and cold-start TTFT by persisting per-channel `--resume <sessionId>` sessions (`SessionContinuityStore`), keeping `--append-system-prompt` 100% cache-stable, moving dynamic context into turn preambles, and adding decoupled `modelSpeed` (`fast` / `balanced` / `deep`).
- Unblocks goal completion with a 5-Rung Workaround Escalation Protocol, fixes the broken `chrome.sh` foreground click/scroll bug, fixes POSIX process-group instant Stop, removes false-positive pre-LLM prose hijackers, and bridges mid-turn `steward-tool-guard` blocks to live 1-tap phone approvals (`/internal/tool-approval`).
- Adds synchronized "Show vs. Do" screen annotations (`OverlayManager` rendering both on the Mac desktop via `StewardBanner.swift` and over mobile `LiveView.tsx`), speculative voice pre-warming while speaking, hands-free voice auto-send, and live voice barge-in steering from a phone-only (`375px–430px`) mobile HUD.

---

## Scope & Product Reading

- **What**: Re-architect Steward's perception, session, OS-control, voice, and mobile co-pilot pipeline into **Steward Live Engine** so Steward matches OpenAI Skydive's speed, live visual/voice fluidity, annotations, and resourceful error recovery while preserving Steward's remote phone-first, headless/multi-agent, and self-compiling recipe advantages.
- **Why**: Skydive proved that `GPT-6.1 Terra` becomes 17–26× faster per step (and >5× faster on OSWorld 2.1) simply by replacing cold screenshot/subprocess loops with continuous perception, sub-300 ms closed-loop UI feedback, and instant interruption. Steward currently suffers from cold CLI spawns, discarded `sessionId`s, cache-busting system prompts, cold `steward-helper` process launches with fixed 500 ms `usleep`s, open-loop clicks, and broken fallbacks.
- **Where**: `packages/shared`, `packages/host` (new focused modules + targeted integration in `agent.ts`, `server.ts`, `scripts-runner.ts`), `native/macos` (`StewardHelper.swift` + modular companion Swift files + `StewardBanner.swift`), `scripts/` (`steward-os.sh`, `macos/chrome.sh`, `steward-tool-guard.mjs`), `skills/`, and `packages/pwa` (strictly mobile-only `LiveView.tsx`, `GeneralChat.tsx`, `VoiceInputButton.tsx`, and `LiveSpeedSheet.tsx`).
- **Who**: The single machine owner operating their Mac (or Linux X11 host) remotely from their phone PWA or locally beside the machine.

---

## Problem Statement

1. **Compounding Latency Taxes (15–60s per task)**:
   - Every normal turn cold-spawns `claude --print` (`opus`) without `--resume` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:2983-2987, 4569-4572`).
   - `buildSystemPrompt` injects ticking timestamps at the top of `--append-system-prompt`, invalidating LLM prefix cache on 100% of turns, scans disk uncached before spawn (`agent.ts:2405, 2431, 2531`), and reads the entire `traces.jsonl` + `audit.jsonl` synchronously after every turn (`agent.ts:4818-4841`).
   - Every OS action spawns `bash` → `bash` → cold `steward-helper`, paying up to `540 ms` in `waitForElectronAXTree` and `530 ms` in `typeText` hardcoded `usleep`s (`StewardHelper.swift:698-711, 2876-2887`).
   - The AI cannot see `StewardStream.swift` frames directly and burns an extra LLM turn calling `Read` on screenshot/attachment file paths (`agent.ts:2830-2847`).
2. **Crippled Understanding & Workaround Capability**:
   - Discarding `sessionId` wipes 100% of prior `tool_use`/`tool_result` outputs every turn (`agent.ts:2487-2502`), causing severe amnesia during multi-step troubleshooting.
   - Open-loop GUI actions (`clickElement`, `clickAt`, `sendHotkey`) report `{"clicked":true}` even when `AXPress` silently no-ops and zero pixels changed (`StewardHelper.swift:2189-2204`).
   - Foreground browser fallback `scripts/macos/chrome.sh:153-162` calls `steward-helper click/move/scroll` without `--pid` and `--window`, unconditionally failing with exit code 4 (`StewardHelper.swift:2656-2671`).
   - Pre-LLM regexes hijack natural prompts (`open`, `close`, `slack`, `mail`) and mid-turn `steward-tool-guard.mjs` blocks exit 2 with no phone approval bridge.
3. **Missing Co-Pilot Collaborators**:
   - No decoupled `modelSpeed` vs `actionSpeed` controls, no "Show vs. Do" visual annotations on the desktop/LiveView, and voice input requires a manual record → stop → edit → send waterfall (`VoiceInputButton.tsx:175-350`).

---

## Goals & Non-Goals

### Goals
1. **Persistent Native OS Daemon (`steward-helper serve`) & Closed-Loop Delta Engine**: Sub-15 ms warm RPC over `$STEWARD_HOME/.helper.sock`, per-PID warm Electron AX tracking, configurable `actionSpeed` (`fast`/`balanced`/`deliberate`), 32×24 window luma + AX delta verification (`20–120 ms` early-exit polling), automatic `ax_press → mouse_click` self-healing, `menu-search` / `menu-click` (`AXMenuBar`), `capture-frame`, and `batch-act` multi-step execution.
2. **Live Visual Perception & Set-of-Mark Grounding (`LivePerceptionEngine`)**: Keep recent frames + motion settle state in memory, fuse AX interactive controls + Apple Vision OCR boxes into numbered `[1..N]` Set-of-Mark visual overlays + coordinate maps (`perceive`, `act-mark`, `batch-act`), and pass images inline as `stream-json` multimodal content blocks.
3. **Persistent Session Continuity & Cache-Stable Prompting (`SessionContinuityStore`)**: Multi-turn `--resume <sessionId>` persistence per channel with workspace-aware `cwd`, delta-only turn preambles, 100% static `--append-system-prompt`, automatic rollover/compaction (`/clear`, `/compact`), backgrounded recipe mining, and smart `modelSpeed` routing (`fast` / `balanced` / `deep`).
4. **5-Rung Workaround Ladder, Live Mid-Turn Phone Tool Approvals & Instant Process-Group Stop**: Fix `chrome.sh`, remove false-positive pre-LLM prose hijackers, bridge `steward-tool-guard.mjs` (`Bash|Write|Edit|MultiEdit`) + live Pause check to `POST /internal/tool-approval`, and fix `terminateChild` POSIX process-group `SIGTERM → SIGKILL` escalation.
5. **Dual-Surface "Show vs. Do" Screen Annotations (`OverlayManager`)**: Render synchronized visual callouts, boxes, circles, pointers, and live click pulses on both macOS (`StewardBanner.swift` transparent click-through overlay) and mobile `LiveView.tsx`.
6. **Speculative Live Voice & Phone-Only Co-Pilot HUD**: Pre-warm inventory + active window perception on `/ws/stt` partial speech, support hands-free voice auto-send + mid-run voice steering/stop, and expose a `44×44px` mobile `BottomSheet` for `Model Speed`, `Action Speed`, and `Hands-Free Voice` in `GeneralChat.tsx` and `LiveView.tsx` (strictly obeying `AGENTS.md`).

### Non-Goals
- **Proprietary Cloud WebRTC Audio-Token Lock-In**: We do not require a separate paid OpenAI Realtime WebRTC subscription or stream raw continuous desktop video/microphone audio to third-party servers 24/7; perception and STT stay local-first on the host.
- **Desktop/Tablet Web Layouts**: Per `AGENTS.md`, `packages/pwa` remains 100% mobile-phone-only (`375px–430px` portrait).
- **Virtual Hidden macOS Display Driver / Kernel Extension**: GUI pointer actions still use macOS Quartz/Accessibility events on the host cursor (mitigated by Steward's Rung 1–3 zero-cursor CLI/Chrome-JS/AXPress priority ladder).
- **Windows Host Support**: Out of scope for this cycle; macOS gets the full native Swift daemon/overlay/Vision upgrade and Linux X11 retains full script compatibility and graceful fallback.

---

## Autonomous Decisions

*(Ordered with high-stakes architectural, schema, contract, and safety decisions first.)*

1. **[HIGH-STAKES · Architecture] Hybrid Local-First Dual-Loop Engine vs. Cloud WebRTC Lock-In**
   - `- [x] How should Steward match Skydive's real-time loop using existing local tools?` — **Autonomous:** Build a local-first Hybrid Dual-Loop Engine combining a persistent warm `steward-helper serve` Unix-socket daemon (`<10 ms` OS ops + closed-loop luma/AX delta check + `batch-act`), `LivePerceptionEngine` (in-memory frame tap + Set-of-Mark AX/OCR badges + inline `stream-json` multimodal blocks), persistent `--resume` CLI sessions with cache-stable prompts, and `modelSpeed` routing — *Ladder Rung 1 (user stated "we have all the tools required, build the best architecture possible") & Rung 2 (preserves existing Claude/Codex CLI auth).*
2. **[HIGH-STAKES · Config & Public API Schema] `StewardConfigSchema.live` & New Endpoints**
   - `- [x] How should decoupled model speed, action speed, UI delta verification, annotations, and hands-free voice be persisted and exposed?` — **Autonomous:** Add an optional-with-defaults `live` section to `StewardConfigSchema` (`modelSpeed: 'balanced'`, `fastModel: 'sonnet'`, `actionSpeed: 'balanced'`, `verifyUiDelta: true`, `annotationsEnabled: true`, `handsFreeVoice: false`), new `WsEvent` variant `overlay_updated`, public routes `POST /api/chat/reset`, `POST /api/chat/compact`, `GET/POST/DELETE /api/overlay`, and loopback `GET /internal/overlay` + `POST /internal/tool-approval` — *Ladder Rung 2 (matches `StewardConfigSchema` `.default({})` backward-compatible convention) & Rung 4 (Skydive's decoupled Model Speed vs. Action Speed).*
3. **[HIGH-STAKES · Security & Safety Contract] Mid-Turn `/internal/tool-approval` Phone Bridge & Guard Expansion**
   - `- [x] How should Steward unblock mid-turn risky workarounds without disabling safety guards?` — **Autonomous:** Expand `PreToolUse` from `Bash` only to `Bash|Write|Edit|MultiEdit`, enforce live `.control-runtime.json` (`paused`/`quit`) inside `steward-tool-guard.mjs` and `steward-os.sh`, stop disabling the guard turn-wide via `STEWARD_SKIP_TOOL_GUARD=1`, narrow pre-turn `assessActionRisk` so benign prose (`"slack"`, `"mail"`) isn't falsely blocked, and have `steward-tool-guard.mjs` request live 1-tap phone confirmation via `POST /internal/tool-approval` when `STEWARD_APPROVAL_URL` is active (falling back immediately to exit code 2 in headless/unit-test runs) — *Ladder Rung 3 (`docs/claude-code-gap-audit.md` #3) & Rung 5 (product owner safety + goal completion).*
4. **[HIGH-STAKES · Working Tree Handling] Preserve & Build Atop Current Passing Awareness Work**
   - `- [x] Should uncommitted working-tree awareness changes be stashed or preserved?` — **Autonomous:** Preserve the existing working tree (which passes `npm run typecheck` across all 4 packages and adds valuable `ActiveProcessScanner` and `SpaceTopology` awareness), snapshot its exact pre-change diff at `/Users/aashu/.gemini/antigravity/brain/6a2b06cf-5522-4c9a-8080-bd6eae08fe60/scratch/pre-skydive-baseline.patch` so our new diff can be audited cleanly, and do **not** run `git commit` without explicit user permission — *Ladder Rung 1 (user's global rule "Never commit without my permission" + preserving working capabilities that help beat Skydive).*
5. **[Transport] Unix Domain Socket (`$STEWARD_HOME/.helper.sock`) for `steward-helper serve`**
   - `- [x] How should both Node host services and CLI-spawned `steward-os.sh` commands share the warm native helper?` — **Autonomous:** Run `steward-helper serve --socket $STEWARD_HOME/.helper.sock` (`0600` permissions) managed by `HelperDaemonClient`, and add a native `steward-helper rpc <socket> <json>` / auto-socket fast-path inside `steward-helper` itself so *every* `steward-helper` CLI call automatically routes through `$STEWARD_HOME/.helper.sock` if warm and transparently executes in-process if the socket is absent — *Ladder Rung 4 & Rung 5 (accelerates every existing script in `scripts/macos/*.sh` with zero breaking changes!).*
6. **[Perception & Grounding] Hybrid AX + Apple Vision OCR Set-of-Mark (`perceive` + `act-mark` + `batch-act`)**
   - `- [x] How should Steward reliably click unlabeled canvas/Electron/web UI elements without Retina coordinate hallucinations?` — **Autonomous:** Fuse interactive AX elements with Apple Vision OCR text bounding boxes (deduplicated by IoU overlap), draw numbered `[1..N]` high-contrast badges onto a live JPEG frame via CoreGraphics, persist the mark coordinate table in `$STEWARD_HOME/live-marks.json` (and daemon memory), and expose `perceive`, `act-mark`, and `batch-act` — *Ladder Rung 4 (proven SoM computer-use grounding) & Rung 5.*
7. **[Session Lifecycle] Auto-Resumed Channel Sessions with 24-Turn Compaction Rollover**
   - `- [x] How long should a `--resume` session stay active before rotating?` — **Autonomous:** Reuse `sessionId` per channel while `(cliKind, model, cwd)` match and `turnCount < 24` (and `estimatedChars < 180_000`), injecting compact state deltas per turn, and auto-compact into a fresh session with a structured carry-over summary when crossing threshold or on `--resume` error — *Ladder Rung 3 (`docs/claude-code-gap-audit.md` #1).*
8. **[Mobile & Desktop UX] Dual-Surface Overlay + `LiveView` Thumb-Zone Voice Co-Pilot**
   - `- [x] Where do visual annotations and live voice/speed controls live?` — **Autonomous:** Render annotations simultaneously on the Mac (`StewardBanner.swift` transparent click-through `NSWindow`) and on the phone (`LiveView.tsx` normalized coordinate SVG overlay), and add a thumb-zone Voice + Steer composer, live active-step Stop pill, and `LiveSpeedSheet` (`BottomSheet`) in `LiveView.tsx` and `GeneralChat.tsx` — *Ladder Rung 1 & Rung 2 (`AGENTS.md` mobile-only ergonomics).*

---

## Detailed Design

### 1. Module Layout (Small, Single-Purpose Modules)

To keep responsibilities isolated and prevent further growth of `agent.ts` and `StewardHelper.swift`:

- **Shared (`packages/shared/src/`)**:
  - `live-types.ts` *(new, re-exported from `index.ts`)*: Zod schemas & TypeScript types for `LiveConfigSchema`, `ModelSpeedMode`, `ActionSpeedMode`, `UiActionDelta`, `OverlayAnnotation`, `PerceptionMark`, `PerceptionSnapshot`, `BatchActionStep`, and `BatchActionResult`.
  - `types.ts`: Wire `live: LiveConfigSchema.default({})` into `StewardConfigSchema`, add `overlay_updated` and `live_Config` to `WsEvent`, and add `overlays?: OverlayAnnotation[]` to `WsSnapshot`.
- **Native macOS (`native/macos/`)**:
  - `StewardHelperLive.swift` *(new, compiled alongside `StewardHelper.swift` in `native/macos/build.sh`)*:
    - `ActionSpeedProfile` (`fast` / `balanced` / `deliberate`) governing click dwell, drag cadence, and paste settle waits.
    - `WindowDeltaProbe`: Fast `CGWindowListCreateImage` 32×24 luma signature + focused AX role/title/value + modal/window count snapshot, plus early-exit adaptive delta polling (`25 ms → 60 ms → 110 ms`).
    - `MenuBarNavigator`: `menu-search <pid> <query>` and `menu-click <pid> <query>` traversing `kAXMenuBarAttribute` items & keyboard shortcuts.
    - `PerceptionAnnotator`: `perceive <pid> [window-id] [out-jpg]` combining interactive AX nodes + `VNRecognizeTextRequest` OCR bounding boxes, IoU deduplication, logical-to-image coordinate mapping, CoreGraphics `[1..N]` badge drawing, and `capture-frame` fast JPEG window/screen grab.
    - `HelperUnixSocketServer` & `tryForwardViaUnixSocket`: `steward-helper serve --socket <path>` persistent daemon with warm Electron PID cache (`warmElectronPids`) + automatic client forwarding whenever `$STEWARD_HOME/.helper.sock` exists!
  - `StewardHelper.swift`: Hook `tryForwardViaUnixSocket` at CLI entry, replace blind fixed `waitForElectronAXTree` / `typeText` sleeps with `ActionSpeedProfile` + warm PID skip, and add automatic `ax_press → mouse_click_fallback` inside `clickElement` when `WindowDeltaProbe` reports `uiChanged == false`.
  - `StewardBanner.swift`: Add a click-through (`ignoresMouseEvents = true`, `.screenSaver` / `.floating` level, `.canJoinAllSpaces`) full-screen transparent `AnnotationOverlayWindow` polling/receiving active annotations from `/internal/overlay` and drawing crisp animated boxes, circles, directional pointers, cursor pulses, and high-contrast text callouts.
- **Host (`packages/host/src/`)**:
  - `helper-daemon.ts` *(new)*: `HelperDaemonClient` managing the lifecycle, auto-restart, health check, and `<10 ms` JSON-over-Unix-socket RPC to `steward-helper serve --socket $STEWARD_HOME/.helper.sock`, plus `batchAct()` multi-step sequencer with modal/focus guard between steps.
  - `overlay.ts` *(new)*: `OverlayManager` managing active `OverlayAnnotation` items with TTL auto-expiry, coordinate normalization against display/window bounds, `/ws/events` `overlay_updated` broadcasts, and auto-pulses on GUI clicks.
  - `live-perception.ts` *(new)*: `LivePerceptionEngine` maintaining the latest live frame cache + motion-settle tracker, orchestrating `perceive()` (Set-of-Mark image + `$STEWARD_HOME/live-marks.json` mark lookup), `actMark(markId)`, and formatting inline Anthropic `stream-json` base64 image blocks (capped to `1280px` JPEG ~120 KB so context stays tiny).
  - `session-continuity.ts` *(new)*: `SessionContinuityStore` persisting per-channel `{ sessionId, cliKind, model, cwd, turnCount, estimatedChars, updatedAt }`, deciding resume vs. rollover, building static cacheable system prompts vs. dynamic delta turn preambles, and selecting the effective model for `modelSpeed` (`fast` / `balanced` / `deep`).
  - `tool-approval-bridge.ts` *(new)*: Loopback mid-turn approval coordinator (`requestMidTurnToolApproval`) turning `steward-tool-guard.mjs` blocks into live `ConfirmationRequest` cards + Web Push notifications with Promise resolution on phone Approve/Deny (90s timeout).
  - `agent.ts`, `server.ts`, `scripts-runner.ts`: Cleanly integrate `SessionContinuityStore`, `HelperDaemonClient`, `LivePerceptionEngine`, `OverlayManager`, `ToolApprovalBridge`, POSIX process-group `terminateChild` fix, backgrounded `autoMineRecipesFromLogs`, tightened pre-LLM regexes, and `prewarmForLiveVoice()`.
- **Scripts & Skills (`scripts/`, `skills/`)**:
  - `scripts/steward-os.sh` & `scripts/macos/{perceive,act-mark,batch-act,menu-click,annotate}.sh`: Expose the new primitives + check live `.control-runtime.json` pause state on mutating actions.
  - `scripts/macos/chrome.sh`: Fix `click` and `scroll` to resolve Chrome's frontmost PID and `mac-<wid>` window ID and pass `--pid` + `--window` to `steward-helper`.
  - `scripts/steward-tool-guard.mjs`: Expand check to `Bash|Write|Edit|MultiEdit`, enforce `.control-runtime.json` pause state, and call `STEWARD_APPROVAL_URL` (`/internal/tool-approval`) before rejecting when running inside an interactive host turn.
  - `skills/mac-control/SKILL.md`: Document the 5-Rung Workaround Escalation Protocol (`CLI/Chrome-JS → Adapter/Recipe → Closed-Loop AX → Menu-Click/Hotkey → Set-of-Mark Perceive/Batch-Act`) and `annotate` ("Show vs. Do").
- **Mobile PWA (`packages/pwa/src/` — 100% Phone-Only per `AGENTS.md`)**:
  - `components/LiveOverlayLayer.tsx` *(new)*: Renders synchronized vector `box`, `circle`, `pointer`, `callout`, and `cursor_pulse` annotations over `LiveView.tsx` scaled accurately to the video canvas + pinch-zoom transform, with a `44×44px` tap-to-clear pill.
  - `components/LiveSpeedSheet.tsx` *(new)*: Mobile `BottomSheet` (`44×44px` touch cards, zero desktop breakpoints) controlling `Model Speed` (`Fast` / `Balanced` / `Deep`), `Action Speed` (`Fast` / `Balanced` / `Deliberate`), `Screen Annotations`, and `Hands-Free Voice`.
  - `components/VoiceInputButton.tsx`: Add `onPartialTranscript` callback (streaming `/ws/stt` partials for speculative host pre-warming + live caption preview) and optional `autoFinishOnSilence` (~1.15s VAD post-speech silence auto-submit when `handsFreeVoice` is enabled).
  - `components/LiveView.tsx` & `components/GeneralChat.tsx`: Add compact Speed Pill (`⚡ Fast` / `Balanced` / `Deep`), active run live-step banner + instant `44×44px` **Stop** button + Voice Mic & live mid-run steering directly inside `LiveView`'s bottom thumb-zone composer.

---

### 2. Data Model & Wire Contracts

```typescript
// packages/shared/src/live-types.ts
export type ModelSpeedMode = 'fast' | 'balanced' | 'deep';
export type ActionSpeedMode = 'fast' | 'balanced' | 'deliberate';

export const LiveConfigSchema = z.object({
  modelSpeed: z.enum(['fast', 'balanced', 'deep']).default('balanced'),
  fastModel: z.string().default('sonnet'),
  actionSpeed: z.enum(['fast', 'balanced', 'deliberate']).default('balanced'),
  verifyUiDelta: z.boolean().default(true),
  annotationsEnabled: z.boolean().default(true),
  handsFreeVoice: z.boolean().default(false),
});

export interface UiActionDelta {
  uiChanged: boolean;
  lumaChangedCells: number; // out of 768 (32x24)
  focusChanged: boolean;
  dialogDelta: number;
  windowCountDelta: number;
  settleMs: number;
  retriedWithMouse?: boolean;
}

export interface OverlayAnnotation {
  id: string;
  kind: 'box' | 'circle' | 'pointer' | 'callout' | 'cursor_pulse';
  x: number;
  y: number;
  width?: number;
  height?: number;
  label?: string;
  color?: 'amber' | 'cyan' | 'emerald' | 'rose';
  windowId?: string;
  screenWidth: number;
  screenHeight: number;
  createdAt: string;
  expiresAt: string;
}

export interface PerceptionMark {
  id: number; // 1-indexed [1..N]
  source: 'ax' | 'ocr';
  role: string;
  label: string;
  x: number; // logical macOS screen click X
  y: number; // logical macOS screen click Y
  bounds: { x: number; y: number; width: number; height: number };
  enabled: boolean;
}
```

### 3. Design Decisions Table

| Area | Decision | Rationale |
| :--- | :--- | :--- |
| **OS Helper IPC** | Unix Domain Socket `$STEWARD_HOME/.helper.sock` + transparent CLI auto-forwarding in `steward-helper` | Accelerates both Node host calls and `Bash`-spawned `steward-os.sh` scripts to `<10 ms` while preserving 100% standalone CLI fallback |
| **Electron AX Warmup** | Cache `warmElectronPids` in `steward-helper serve` + adaptive 30 ms poll | Eliminates repeated `540 ms` `waitForElectronAXTree` penalties on every click |
| **Closed-Loop Click Verification** | 32×24 window luma grid + AX focus/dialog digest before & `25–110 ms` after action | Detects silent `ax_press` no-ops in `<100 ms` and auto-retries with target-guarded `CGEvent` click inside the same call |
| **Visual Grounding** | Set-of-Mark (`[1..N]`) fusing AX interactive elements + Apple Vision OCR bounding boxes | Solves both Retina-vs-logical coordinate scaling errors and unlabeled canvas/icon/custom-UI apps in one shot |
| **Multi-Step UI Throughput** | `batch-act` step array with per-step focus + unexpected-modal abort guard | Executes 3–6 UI steps (`click → type → key → click`) in ~300 ms instead of 4 separate 6-second LLM turns |
| **Session Continuity** | Persistent `sessions.json` (`--resume`) per channel with 24-turn / 180k-char compaction rollover | Preserves full tool-output memory across turns while preventing unbounded context growth |
| **Prompt Caching** | Static `--append-system-prompt` + dynamic per-turn delta preamble | Eliminates 100% cache-busting timestamps from the system prompt prefix |
| **Model Routing** | `balanced` routes direct OS/GUI/quick-question turns to `fastModel` (`sonnet`) and multi-file code/architecture turns to `claude.model` (`opus`) | Cuts TTFT by 3–5× on interactive computer control without sacrificing deep coding quality |
| **Process Termination** | POSIX `detached: true` + `exitCode === null && signalCode === null` + `-child.pid` group kill | Fixes dead-code `if (!child.killed)` bug so Stop / voice barge-in halts subprocess trees immediately |
| **Mobile Co-Pilot UI** | Phone-only (`375px–430px`) `LiveOverlayLayer` + `LiveSpeedSheet` (`BottomSheet`) + `LiveView` voice/steer bar | Strictly obeys `AGENTS.md` (44×44px targets, 16px inputs, zero desktop breakpoints) while delivering remote visual + voice co-piloting Skydive lacks |

---

## Acceptance Criteria (Testable)

1. **Warm Daemon & Auto-Forwarding**: Starting `steward-helper serve --socket <sock>` handles JSON RPC requests (`ping`, `list-windows`, `inspect-ui`, `menu-search`, `perceive`) in `<25 ms` median latency, and invoking `steward-helper list-windows` with `STEWARD_HOME` set automatically uses the warm socket and falls back cleanly when the daemon is stopped.
2. **Closed-Loop UI Delta & `ax_press` Self-Healing**: When `click-element` encounters an element whose `AXPress` produces zero luma/AX change, it automatically retries via target-guarded `mouse_click_fallback` and returns `delta: { uiChanged, lumaChangedCells, settleMs, retriedWithMouse: true }`.
3. **Action Speed Profiles**: Setting `live.actionSpeed` to `'fast'`, `'balanced'`, or `'deliberate'` measurably scales event dwell/paste timings without losing target-window focus guards.
4. **Menu Bar & Set-of-Mark Workarounds**: `steward-os.sh menu-click <pid> "<query>"` matches and invokes app menu items; `steward-os.sh perceive` produces an annotated JPEG with `[1..N]` badges plus a persisted mark map, and `act-mark <id>` / `batch-act` resolves and clicks the exact logical coordinates (aborting mid-batch if focus shifts or a modal opens).
5. **`chrome.sh` Foreground Fix**: `scripts/macos/chrome.sh` `click` and `scroll` pass `--pid <chromePid> --window <chromeWinId>` to `steward-helper` instead of failing `requireTargetWindow`.
6. **Persistent Session Continuity & Static Prefix**: Consecutive normal chat turns on the same channel reuse `--resume <sessionId>` (`SessionContinuityStore`), `--append-system-prompt` contains zero wall-clock timestamps or `"Xs ago"` strings, `POST /api/chat/reset` clears the session, and `POST /api/chat/compact` rotates with a summary.
7. **Mid-Turn Phone Tool Approval & Pause Enforcement**: `steward-tool-guard.mjs` checks `Bash|Write|Edit|MultiEdit` and `.control-runtime.json`; when `STEWARD_APPROVAL_URL` is provided, a blocked tool creates a live `ConfirmationRequest` via `/internal/tool-approval` and proceeds upon approval (or exits 2 upon denial/headless mode).
8. **Instant Process-Group Stop**: Aborting an active turn kills both the CLI child and any spawned grandchild process (`exitCode === null && signalCode === null` + `-pid` group signal).
9. **Synchronized Annotations ("Show vs. Do")**: Posting an annotation via `OverlayManager` / `steward-os.sh annotate` broadcasts `overlay_updated`, exposes it on `/internal/overlay` for `StewardBanner.swift`, renders it inside `LiveOverlayLayer` in `LiveView.tsx`, and auto-expires after `ttlMs` or `clear`.
10. **Speculative Voice, Live Steering & Mobile Speed Sheet**: `/ws/stt` partial speech triggers `agent.prewarmForLiveVoice()`, `LiveSpeedSheet` updates `config.live` via `44×44px` touch controls (`16px` inputs where applicable, zero `md:`/`lg:`/`xl:` breakpoints), and `LiveView.tsx` supports voice input, live run status, instant Stop, and mid-run steering.

---

## Resolved Open Questions Audit Trail

- [x] How should Steward match Skydive's real-time loop using existing local tools? — **Autonomous:** Hybrid Local-First Dual-Loop Engine (`steward-helper serve` Unix socket + `LivePerceptionEngine` SoM/inline images + `--resume` sessions + `modelSpeed` routing) (Rung 1 & 2).
- [x] How should decoupled model speed, action speed, UI delta verification, annotations, and hands-free voice be persisted and exposed? — **Autonomous:** Backward-compatible `StewardConfigSchema.live` with Zod defaults + `/api/overlay`, `/api/chat/reset`, `/api/chat/compact`, `/internal/overlay`, and `/internal/tool-approval` (Rung 2 & 4).
- [x] How should Steward unblock mid-turn risky workarounds without disabling safety guards? — **Autonomous:** Loopback `/internal/tool-approval` phone confirmation bridge + `Bash|Write|Edit|MultiEdit` coverage + live `.control-runtime.json` pause check (Rung 3 & 5).
- [x] Should uncommitted working-tree awareness changes be stashed or preserved? — **Autonomous:** Preserve passing working tree, save `/Users/aashu/.gemini/antigravity/brain/6a2b06cf-5522-4c9a-8080-bd6eae08fe60/scratch/pre-skydive-baseline.patch` for isolated diff review, and do not commit without user permission (Rung 1).
- [x] How should both Node host services and CLI-spawned `steward-os.sh` commands share the warm native helper? — **Autonomous:** `$STEWARD_HOME/.helper.sock` Unix socket with transparent CLI auto-forwarding inside `steward-helper` (Rung 4 & 5).
- [x] How should Steward reliably click unlabeled canvas/Electron/web UI elements without Retina coordinate hallucinations? — **Autonomous:** Set-of-Mark (`[1..N]`) fusing AX elements + Apple Vision OCR boxes with daemon-cached logical coordinates and `batch-act` (Rung 4 & 5).
- [x] How long should a `--resume` session stay active before rotating? — **Autonomous:** Up to 24 turns or 180k estimated chars per `(cliKind, model, cwd)` tuple with auto-compaction rollover (Rung 3).
- [x] Where do visual annotations and live voice/speed controls live? — **Autonomous:** Dual-surface `OverlayManager` (`StewardBanner.swift` + `LiveView.tsx`) plus phone-only `LiveSpeedSheet` and `LiveView` voice/steer bar (Rung 1 & 2).

---

## Changelog

- **2026-12-23**: Initial complete specification authored and approved in Autonomous Mode (uncommitted per user global rule: never commit without explicit permission).
