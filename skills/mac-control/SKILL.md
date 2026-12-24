---
name: mac-control
description: High-speed closed-loop macOS and Linux X11 desktop control (5-rung workaround ladder, Set-of-Mark perception, batch actions, menu-bar invocation, screen annotations, AX elements, and target-guarded mouse/keyboard) via scripts/steward-os.sh.
---

# mac-control

Use Steward's cross-platform OS dispatcher (`scripts/steward-os.sh`) for all desktop interactions instead of raw ad-hoc commands.

The labeled Steward cursor shows activity only. Use direct app, accessibility or browser actions. Never drive the system pointer, including through another tool or recipe. A `requires_system_pointer` result ends the dependent workflow. Report the skipped step. On an uncertain dispatch, inspect without repeating it.

## 5-Rung Autonomous Workaround Escalation Protocol (Fastest & Most Reliable First)

Whenever given a goal on the computer, **never give up after one failed method** — escalate immediately down this 5-rung ladder until the goal is verified complete:

1. **Rung 1 — Zero-Cursor Headless (0 ms mouse, 100% deterministic)**:
   - Direct CLI / file / git / HTTP / AppleScript query, or background `scripts/steward-os.sh chrome` (`windows`, `list-tabs`, `open`, `js`, `get`).
2. **Rung 2 — Semantic App Adapter or Saved Fast Recipe**:
   - `scripts/steward-os.sh recipe list` / `recipe run <slug>`
   - For AI coding agents (VS Code, Antigravity, Cursor, Conductor, Claude, Codex, Terminal): `scripts/steward-os.sh hand-task "<target>" "<prompt>" --repo "~/code/project"` (use `--allow-project-mismatch` only when explicitly confirmed), `ide-action`, or `relay-message` (see `drive-coding-agent` — never drive coding agents with raw mouse clicks).
3. **Rung 3 — Closed-Loop Verified AX Element Action & Multi-Click + Read Batching (`click-element` / `batch-act`)**:
   - Single element: `scripts/steward-os.sh click-element <pid> <window-id> '{"role":"AXButton","titleContains":"Export"}'`
   - **Multi-click + navigate + read in ONE call (`batch-act`)**: Whenever clicking multiple buttons, tabs, or list rows and reading values, do NOT use separate LLM turns — run the whole sequence + inline AX reads in one warm-socket `batch-act` call:
     - `scripts/steward-os.sh batch-act <pid> <window-id> '[{"sequence":[{"containsLabels":["Clear"]},"7","Multiply","8","Equals"],"read":{"label":"calc1"}},{"ax":"Tab 2","read":{"label":"tab2"}}]'`
     - Steward's warm daemon verifies UI/pixel change (`delta.uiChanged`), runs `AXPress` without stealing desktop focus when supported, and reports missing visual feedback. Verify the outcome by reading the target before continuing. Do not repeat a dispatched click on missing feedback alone.
4. **Rung 4 — App Menu Bar & Keyboard Shortcut Discovery (`menu-click` / `hotkey`)**:
   - If a toolbar icon is unlabeled or hidden in a menu, search or invoke the app's native menu bar directly without guessing pixels:
     - `scripts/steward-os.sh menu-click <pid> "Dark Mode" --search` (lists matching menu paths & shortcuts)
     - `scripts/steward-os.sh menu-click <pid> "Toggle Word Wrap"` (presses the matching enabled menu item directly)
     - `scripts/steward-os.sh hotkey "cmd+shift+p" --pid <pid> --window <window-id>`
5. **Rung 5 — Set-of-Mark Live Visual Perception & Multi-Step Batch Execution (`perceive` → `act-mark` / `batch-act`)**:
   - For unfamiliar layouts, inspect first. A mark must still resolve to a unique, current, enabled accessibility control before activation.
     - `scripts/steward-os.sh perceive [window-id] [pid]` — fuses Accessibility + Apple Vision OCR into numbered `[1..N]` badges on a live JPEG (`imagePath`) with pre-calibrated logical click coordinates! Inspect `imagePath` (or the returned `marks` list) and act by mark number:
     - `scripts/steward-os.sh act-mark <id> [double|right] [--type "<text>"] [--enter]`
     - `scripts/steward-os.sh batch-act '[{"mark":3},{"type":"quarterly report","enter":true},{"mark":7}]'` — executes multi-step GUI sequences in ~250 ms with per-step focus guards!

## Show vs. Do — On-Screen Visual Annotations (`annotate`)
When the user asks *"Where is X?"*, *"Show me how to..."*, or when highlighting what you're targeting on Live View / the Mac screen:
- `scripts/steward-os.sh annotate box <x> <y> <width> <height> "Click here to export" --color amber`
- `scripts/steward-os.sh annotate circle <x> <y> <radius> "Dark mode toggle" --color cyan`
- `scripts/steward-os.sh annotate callout <x> <y> "Failed payout row" --color rose`
- `scripts/steward-os.sh annotate clear`

## Core Reference Commands
- **Inventory & bounds**: `list-windows`, `window-context <pid>`, `screen-bounds`
- **Window lifecycle**: `open-app "<App>" ["~/code/repo"]`, `switch-window "<query>"`, `focus-window <pid> "<App>" <win-id> ["<bundle-id>"]`, `close-app "<App>" [pid]`
- **AX inspection**: `inspect-ui <pid> <win-id> [--all]`, `click-element <pid> <win-id> '<spec-json>'`, `click-button <pid> "OK,Allow,Continue" <win-id>`
- **Target-guarded controls and keyboard** (require `--pid <pid> --window <win-id>`): `mouse-click` and `right-click` resolve accessible controls only. Use `type-text` and `hotkey` for keyboard actions. Physical moves, drags and wheel events are skipped.
- **Visual & OCR**: `perceive [win-id] [pid]`, `screenshot /tmp/shot.jpg [win-id]`, `ocr /tmp/shot.png`
