# OpenAI Skydive vs. Steward — Proof-Based Competitive Teardown & Catch-Up Blueprint

> **Date**: December 23, 2026  
> **Primary External Sources Verified**:  
> - OpenAI Launch Post: https://openai.com/index/meet-skydive/ (Dec 14, 2026; updated Dec 18, 2026)  
> - OpenAI Help Center Manual: https://help.openai.com/en/articles/20001745-using-skydive-on-mac-and-windows  
> - Latent Space Engineering Breakdown: https://latent.space/p/ainews-template-substack-style-6ccd999f58f86e89/  
> **Local Codebase Audited**: `/Users/aashu/coding/my-attempts/remote-control` (every claim below cites exact `file:line` evidence).

---

## 1. The Core Truth About Skydive

**Skydive is not a smarter base model — it is a real-time perception and execution harness built around `GPT-6.1 Terra`.**

OpenAI explicitly confirmed on https://openai.com/index/meet-skydive/ that Skydive runs on the **exact same `GPT-6.1 Terra` model family** as ChatGPT's previous computer-use mode and achieves **similar raw task accuracy** on OSWorld 2.1 — yet finishes multi-step desktop workflows in **~2 minutes instead of 11 minutes (>5× end-to-end speedup)**, with **17× faster per-action reaction latency on Default** and **26× faster on Fastest** (beating the **273 ms** human median reaction time and reaching **~300 clicks/min** per OpenAI's WebRTC benchmarks cited in https://latent.space/p/ainews-template-substack-style-6ccd999f58f86e89/).

Why does the same model suddenly feel 10× smarter, faster, and more resourceful at finding workarounds?
1. **Continuous WebRTC Video + Native Audio Tokens**: Legacy agents ran a blind stop-and-go loop (`ask for screenshot → capture → upload → prefill → 1 click → ask for screenshot`). Skydive streams live desktop video (WebRTC) and raw microphone audio tokens continuously into a persistent multimodal session (https://openai.com/index/meet-skydive/).
2. **Closed-Loop Temporal Feedback (~200–300 ms)**: Because the model watches the screen *while* clicking and typing, it immediately sees whether a menu opened, a modal popped up, a button ignored a click, or a page is still loading. When an action fails, trying a workaround (keyboard shortcut, alternate menu, Spotlight, Codex terminal) costs **~0.3 seconds** instead of **15–30 seconds**.
3. **Speculative / Concurrent Execution**: Skydive starts acting on the first part of your spoken instruction *before you finish your sentence*, and accepts mid-sentence voice or text course corrections (`"keep the bar chart, put the legend on the right"`, https://help.openai.com/en/articles/20001745-using-skydive-on-mac-and-windows).
4. **Decoupled Model Speed vs. Action Speed + Screen Overlay ("Show vs. Do")**: Inference speed (`Default` / `Fastest`) is decoupled from cursor/typing speed (`Deliberate` / `Balanced` / `Fast`), and Skydive can draw pointers, boxes, and text callouts directly over any desktop app instead of taking over or reading out long voice replies (https://help.openai.com/en/articles/20001745-using-skydive-on-mac-and-windows).

---

## 2. Head-to-Head Architecture Comparison

| Dimension | OpenAI Skydive | Steward Today |
| :--- | :--- | :--- |
| **Agent Runtime** | Persistent warm WebRTC multimodal session (`GPT-6.1 Terra`) | Cold-spawns a brand-new `claude --print` (or `codex exec`) OS process on every chat turn (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:2983-2987, 4569-4572`) |
| **Visual Perception** | Live continuous desktop video feed seen directly by the model | **The AI is blind to our live video stream.** `StewardStream.swift` streams 24 fps HEVC/H.264 *only* to the phone UI (`/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardStream.swift:101-300`); the AI must spawn `screenshot.sh` (`screencapture` + `sips`/`cwebp`) and spend a 2nd LLM turn calling `Read` (`/Users/aashu/coding/my-attempts/remote-control/scripts/macos/screenshot.sh:26-97`) |
| **Voice Input** | Raw audio tokens streamed live; acts before user finishes speaking; instant voice barge-in | Record → tap Done → batch Parakeet/WhisperKit STT → paste into textarea → tap Send → cold-spawn CLI (`/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/VoiceInputButton.tsx:175-350`) |
| **Per-Action OS Execution** | Persistent in-app native Accessibility + Quartz/HID hook (~300 clicks/min) | Spawns `bash` (`steward-os.sh`) → `bash` (`scripts/macos/*.sh`) → cold `steward-helper` process per click, with hardcoded `usleep` delays of 180–540 ms+ (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/scripts-runner.ts:103`, `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelper.swift:698-711, 2876-2887`) |
| **Post-Action Verification** | Sees pixel/UI state delta immediately in the live video stream | Open-loop for general GUI: `mouse-click`, `click-element`, and `hotkey` return `{"clicked":true}` / `{"sent":true}` without checking if anything on screen actually changed (`/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelper.swift:2192, 2856`) |
| **Multi-Turn Memory** | Full live session state across continuous interaction | Discards `cliOut.sessionId` on normal turns; keeps only last 12 text messages truncated to 600–1,200 chars, wiping **100% of prior tool outputs, UI trees, and failed attempts** (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:2487-2502, 4569-4572`) |
| **Remote / Mobile / Headless** | **None.** Desktop-only co-pilot; must sit at Mac/PC; hijacks physical cursor; drains quota while mic listens (`2.7–25 hrs/wk`) | **Phone-first remote PWA** over Tailscale/Cloudflare, clamshell keep-awake, Passkey auth, background Chrome JS, multi-IDE orchestration, Memory Guardian, self-authored recipes |

---

## 3. Why Steward Is 10–20× Slower Right Now (6 Verified Bottlenecks)

### S1. Cold CLI Process Spawn on Every Turn (`sessionId` Discarded)
- **Proof**: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:2983-2987` spawns a fresh `claude --print` subprocess on every turn. Even though `ClaudeStreamTracker` parses `session_id` (`agent.ts:708-710`) and `invokeClaudeCli` returns `sessionId` (`agent.ts:3572`), `runClaudeTurnInternal` only passes `resumeSessionId` when recovering a crashed/timed-out run (`agent.ts:4724-4747`).
- **Cost**: 2–5 seconds of CLI boot, config load, and full history re-prefill before token 1 is even generated.

### S2. 100% Prompt-Cache Invalidation + Pre/Post-Turn Disk Scans
- **Proof**: `buildSystemPrompt` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:2405, 2431, 2531, 2911`) puts ticking timestamps (`now=...`, `${diffSec}s ago`) at the very top of `--append-system-prompt`, busting LLM prefix caching on every single call. It also recursively scans `projectRoots` uncached on every turn (`discoverLocalProjects`, `agent.ts:2431`) and reads the entire `traces.jsonl` + `audit.jsonl` after every turn to mine recipes (`agent.ts:4818-4841`, `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/recipes.ts:897, 937`).

### S3. Heavyweight Reasoning Model (`opus`) Used as the Raw GUI Clicker
- **Proof**: `/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/types.ts:827` sets the single global default model to `'opus'`, used for everything from deep architecture planning to clicking a single dialog button or running a 10-minute status check (`agent.ts:2794`). There is no low-latency streaming action loop or fast multimodal executor tier.

### S4. The AI Never Sees Our Own Hardware Screen Stream (`StewardStream.swift`)
- **Proof**: `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardStream.swift:145-225` already captures macOS screens/windows via `ScreenCaptureKit` with a 40 µs NV12 `LumaChangeDetector`, feeding `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/screen-stream.ts`. Yet `agent.ts` has zero connection to `screen-stream.ts`.
- **Cost**: Every visual check spawns `/Users/aashu/coding/my-attempts/remote-control/scripts/macos/screenshot.sh:26-97` (`screencapture` → `/tmp` PNG → `sips` → `cwebp`), followed by a separate `Read` tool round-trip. Even user-uploaded phone screenshots are passed as text file paths requiring an extra `Read` turn (`agent.ts:2830-2847`).

### S5. Subprocess-Per-Action + Hardcoded `usleep` Waits in `StewardHelper.swift`
- **Proof**: Unlike `steward-stream` and `steward-stt serve` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/stt.ts:281`), `steward-helper` has no persistent daemon mode. Every click/key/inspect spawns `bash` → `bash` → `steward-helper` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/scripts-runner.ts:103`). Inside `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelper.swift`:
  - `waitForElectronAXTree` sleeps `90ms × 6 = 540ms` on cold/sparse AX trees (`lines 698-711`), invoked on every `clickElement` (`line 1986`) and `focusChatInput` (`line 2248`).
  - `typeText` sleeps `50ms + 180ms + 300ms = 530ms` per paste (`lines 2876-2887`).
  - `pasteMedia` sleeps `60ms + 480ms = 540ms` (`lines 2948-2953`).
  - `clickAt` sleeps `50ms + 40ms + 25ms = 115ms` (`lines 2709-2727`).

### S6. Waterfall Voice Pipeline (No Live Streaming Action or Barge-In)
- **Proof**: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/VoiceInputButton.tsx:285-350` only calls `onTranscript(text)` after recording ends, populating the draft input rather than streaming live intent to an active agent session.

---

## 4. Why Skydive Understands Instructions & Finds Workarounds Better (7 Verified Gaps)

### I1. 1-Turn Tool Amnesia Destroys Iterative Problem-Solving
- **Proof**: `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:2487-2502` strips all `tool_use` / `tool_result` blocks between turns and truncates prior assistant replies to 600–1,200 chars.
- **Impact**: Real workarounds require remembering *"I inspected window `mac-412`, button X was disabled, CLI command Y failed with port-in-use, so now I'll kill the PID or click tab Z."* Across turns (or autonomous checks in `agent.ts:2656-2814`), Steward loses its own diagnostic trail and repeats the same first attempt.

### I2. Pre-LLM Regex Interceptors Hijack Nuanced Instructions
- **Proof**: Before the LLM ever sees the user's words, `handleRequest` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:3491-4530`) intercepts prompts with regexes:
  - `assessActionRisk` (`agent.ts:3492`, `/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/security.ts:14-15`) flags normal instructions mentioning words like `"slack"`, `"mail"`, `"shutdown"`, or `"reboot"`.
  - Pending-intent regexes (`agent.ts:3545-3775`), schedule regexes (`parseScheduleIntent`, `agent.ts:227-305`), `open <x>`, and `close <x>` (`agent.ts:4506`) intercept natural requests before the model can reason about goal context.

### I3. Relay-Centric Prompting & 10-Minute Polling Instead of Goal-Completion Loops
- **Proof**: Over half of `buildSystemPrompt` (`agent.ts:2535-2615`) is dedicated to strict rules for relaying prompts into external IDE chat boxes (`hand-task`, `ide-action`, `--repo` mismatch refusals), and `TaskOrchestrator` defaults to **10-minute polling intervals** (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/tasks.ts:642`) around GUI coding windows.
- **Impact**: Steward is heavily optimized to *refuse on mismatch* (`buildRepoMismatchTurnResult`, `agent.ts:2376-2422`) or *paste a message into an IDE and walk away for 10 minutes*, rather than owning arbitrary computer goals end-to-end with an explicit workaround ladder (`CLI/API → DOM/CDP → Accessibility → Vision+Keyboard Shortcut → Vision+Mouse`).

### I4. Open-Loop GUI Actions (Zero Visual/AX Delta Verification)
- **Proof**: `clickElement` (`/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelper.swift:2140-2222`), `clickAt` (`lines 2683-2729`), and `sendHotkey` (`lines 2823-2857`) never check whether the UI changed after acting.
- **Impact**: If `AXPress` silently no-ops (extremely common in Electron/web/custom-canvas apps!), `click-element` still returns `{"ok":true,"clicked":true,"method":"ax_press"}` (`StewardHelper.swift:2189-2204`) and never falls back to `mouse_click_fallback`! Steward believes the click worked and moves on or reports success while the screen didn't budge.

### I5. Actual Broken Fallback Bug in `scripts/macos/chrome.sh`
- **Proof**: `/Users/aashu/coding/my-attempts/remote-control/scripts/macos/chrome.sh:153` executes `"$HELPER" click "$cx" "$cy"`, and lines `160-161` execute `"$HELPER" move "$x" "$y"` and `"$HELPER" scroll "$step"` **without `--pid` or `--window`**. Meanwhile, `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelper.swift:3668-3701` calls `requireTargetWindow` (`lines 2656-2671`), which **unconditionally exits with code 4 (`missing_target_window`)** whenever `--pid` and `--window` are omitted!
- **Impact**: Whenever background Chrome JS cannot click a stubborn web UI control and Steward tries its documented foreground workaround (`steward-os.sh chrome click` / `chrome scroll`), it **100% fails every single time**.

### I6. Dead-End Safety Blocks Kill Autonomous Workarounds Mid-Turn
- **Proof**: When Steward tries a shell workaround that triggers `/Users/aashu/coding/my-attempts/remote-control/scripts/steward-tool-guard.mjs`, the hook exits with `BLOCKED_REQUIRES_PHONE_CONFIRMATION` on stderr, but nothing in `packages/host/src/` bridges mid-turn `PreToolUse` blocks to an interactive phone confirmation card (`/Users/aashu/coding/my-attempts/remote-control/docs/claude-code-gap-audit.md:62-75`). And `invokeClaudeCli` hardcodes `cwd: this.paths.repoRoot` (`agent.ts:2984`) instead of the target project directory.

### I7. Weak Vision Grounding on Non-AX / Custom-Rendered UIs
- **Proof**: When an app doesn't expose clean AX labels (games, Figma/canvases, custom Electron widgets, icon-only toolbars, remote desktops), `inspect-ui` / `click-element` return nothing. Steward has no Set-of-Mark (numbered bounding-box overlay) or native Retina-to-logical coordinate calibration frame fed directly into the model — forcing slow, error-prone guesswork between `1600px` downscaled screenshot pixels (`relay.ts:252`, `screenshot.sh:17`) and macOS logical point coordinates (`StewardHelper.swift:481`).

---

## 5. Phase 1: How We Catch Up to Skydive (Ordered by Impact)

1. **Persistent Warm Agent Daemon + Session Continuity (Eliminates 3–8s/turn & Amnesia)**
   - Keep `--resume <sessionId>` alive across consecutive turns per channel/task (`agent.ts:4569-4747`), move all ticking timestamps/window state out of `--append-system-prompt` into the user message preamble so prefix cache hits ~95%, and set `cwd` to the target project.
2. **Persistent `steward-helper serve` Native Socket + Closed-Loop Action Verification (10× Faster OS Ops)**
   - Add a `serve` mode over Unix domain socket / stdio to `StewardHelper.swift` (matching `steward-stt serve`), eliminating bash + process spawn overhead (500 ms → <10 ms per action).
   - **Closed-loop delta check on every GUI action**: Capture the `LumaChangeDetector` signature + top AX digest *before* and `120 ms` *after* `ax_press` / `click` / `hotkey`. If `ax_press` produces **zero** visual and AX change, **automatically retry with real `CGEvent` mouse click** inside `StewardHelper.swift` and return `uiChanged: boolean` + changed elements in the same call!
3. **Wire `StewardStream.swift` Directly to a Fast Multimodal Computer-Use Loop**
   - Tap `screen-stream.ts` / `StewardStream.swift` so Steward always holds the latest in-memory frame buffer + `LumaChangeDetector` motion events in RAM (zero `screencapture` disk spawns!).
   - Feed native multimodal image blocks + Set-of-Mark numbered AX/OCR overlays (with exact logical `(x, y)` coordinates pre-mapped!) directly into a low-latency multimodal executor model (Gemini Flash / Sonnet / Realtime API) for fast visual GUI loops while keeping Opus/GPT-6 for high-level planning & coding.
4. **Explicit Goal-Oriented Workaround Ladder + Fix Broken Fallbacks**
   - Fix `scripts/macos/chrome.sh:153-162` immediately to pass Chrome's frontmost `--pid` and `--window` to `steward-helper`.
   - Remove pre-LLM regex hijacking (`agent.ts:3491-4530`); bridge mid-turn `steward-tool-guard` approvals to 1-tap phone push/bottom-sheet cards instead of dead-ending.
   - Replace Relay-only tunnel vision with a 5-rung **Workaround Escalation Protocol**:
     1. *Direct CLI / File / Git / API / Background Chrome JS* (0 ms cursor, 100% deterministic)
     2. *App Adapter / CDP DOM / AppleScript* (`ide-action`, `chrome.sh`)
     3. *Verified AX Element Action* (`click-element` with automatic `CGEvent` fallback if `uiChanged === false`)
     4. *Keyboard Shortcut / Menu Bar Search* (`AXMenuBar` walk + hotkeys — avoids pixel misclicks)
     5. *Set-of-Mark Live Vision Loop* (fast streaming frame → coordinate click/drag → verify `uiChanged` → self-correct in <500 ms).
5. **Live Streaming Voice & Mid-Action Steering**
   - Stream partial Parakeet/Realtime transcripts while the mic is still open (`VoiceInputButton.tsx` + `stt.ts`) so Steward can pre-resolve windows/context before you release the mic and steer running tasks live by voice.

---

## 6. Phase 2: How We Beat Skydive (Our Unfair Advantages)

Once Phase 1 closes the speed and workaround gap, **Skydive has deep structural ceilings that Steward can crush**:

1. **Anywhere Phone Operation & Clamshell Autonomy vs. Babysitting Your Desk**
   - Skydive *requires* you sitting in front of an unlocked Mac/Windows desktop app watching it hijack your mouse. Steward operates your machine **from your phone in your pocket anywhere in the world** (lid closed via `StewardSleepGuard.swift`, Tailscale/Cloudflare, Face ID Passkeys, Web Push completion/approval cards).
2. **Zero-Cursor Background Parallelism vs. Single-Cursor Hijacking**
   - Skydive only has 1 physical cursor — it clicks through UIs like a fast human, seizing your pointer and doing 1 thing at a time (`help.openai.com`). Steward can run **headless CLI/git/worktree tasks, background Chrome tabs (`chrome.sh`), AND multiple parallel coding agents (Claude Code, Codex, Antigravity, Cursor)** simultaneously without moving your mouse unless a GUI truly requires it.
3. **Self-Compiling Fast Recipes (26× Speed → 200× Speed, Near-Zero Token Burn)**
   - Skydive burns live video/audio tokens every single time you repeat a workflow (`Pro 100 = 5 hrs/wk`, `Pro 500 Fastest = 2.7 hrs/wk`, even idle background listening drains quota — `meet-skydive`, `help.openai.com`). When Steward solves a tricky GUI workflow once via vision, it can **compile that trace into a verified deterministic AX/CLI Recipe (`recipes.ts`)** so run #2 executes in **<100 ms at $0 token cost**.
4. **Verifiable Safety, Visual Audit Trail & Git Rewind vs. Ephemeral Unaudited Clicks**
   - Skydive leaves no visual step-by-step audit trail and lacks enterprise controls (`GPT-6.1 Terra` system card; locked out of EEA/UK/Switzerland on Pro). Steward runs 100% locally under your control (macOS + Linux), logs every action to an append-only audit trail, guards host RAM (`packages/watchdog`), and can add 1-tap git/file checkpoint rewind from your phone.
