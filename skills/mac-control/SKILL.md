---
name: mac-control
description: Full macOS and Linux X11 desktop control (windows, screenshots, target-guarded cursor move, click, right-click, drag, scroll, typing, hotkeys, AX buttons, and OCR) via scripts/steward-os.sh.
---

# mac-control

Use Steward's cross-platform OS dispatcher (`scripts/steward-os.sh`) for all desktop interactions instead of raw ad-hoc commands.

> **Important**: For AI coding agents (VS Code, Antigravity, Cursor, Conductor, Claude, Codex, Terminal), NEVER use raw `mouse-click` / `type-text` / `hotkey` — always use `ide-action` or `relay-message` (see `drive-coding-agent`).
> Every mouse/keyboard action requires `--pid <pid> --window <window-id>` and re-verifies right before each event that the target window is frontmost and visible on screen (`CGWindowList`), refusing instead of sending input to another app.

## Commands
- **Fast Paths & Saved Recipes (CHECK THESE FIRST)**:
  - `scripts/steward-os.sh recipe list` / `recipe run <slug> [args...]` / `recipe save <slug> "<desc>" "<usage>" --cmd '<bash>'` — reuse or save multi-step shortcuts
  - `scripts/steward-os.sh switch-window "<app/title query or window-id>"` — resolve and focus a window across Spaces in 1 call
  - `scripts/steward-os.sh hand-task "<app/title/repo query or window-id>" "<message>" [--repo "<abs-path>"] [--app "<App>"] [--allow-project-mismatch] [--new-chat] [--panel claude|codex] [--media '[...]']` — resolves remembered app from Known Projects/past tasks, verifies the window's real workspace folder matches `--repo` (refuses by default on mismatch), focuses + optional new chat + verified relay + chat readback (`messageCount`, `messageAppearedOnce`, `agentStatus`, `chatTail`) in 1 call (no follow-up `read-reply` needed when `ok: true`; `<message>` must contain ONLY the real task, never routing words like `"New task in X repo"` or `"Ask Antigravity to"` — see `drive-coding-agent`)
- **Inventory & bounds**:
  - `scripts/steward-os.sh list-windows` — JSON list of open windows (`id`, `app`, `pid`, `title`, `x`, `y`, `width`, `height`, `focused`, `onCurrentSpace`)
  - `scripts/steward-os.sh screen-bounds` — display width & height
- **Apps & AX UI**:
  - `scripts/steward-os.sh open-app "<App>" ["~/code/project"]`
  - `scripts/steward-os.sh focus-window <pid> "<App>" <window-id> ["<bundle-id>"]`
  - `scripts/steward-os.sh close-app "<App>" [pid]`
  - `scripts/steward-os.sh inspect-ui <pid> <window-id> [--all]` — inspect live AX tree for that exact window
  - `scripts/steward-os.sh click-element <pid> <window-id> '{"role":"AXButton","titleContains":"..."}'` — click a verified AX element inside that exact window
  - `scripts/steward-os.sh ide-action <new-chat|send-message|list-chats|switch-chat|read-reply> <agent-kind> <pid> "<App>" <window-id> [bundle-id] [extra-json]`
- **Target-Guarded Mouse & Keyboard** (all require `--pid <pid> --window <window-id>`):
  - `scripts/steward-os.sh mouse-move <x> <y> --pid <pid> --window <window-id>`
  - `scripts/steward-os.sh mouse-click <x> <y> [double] --pid <pid> --window <window-id>`
  - `scripts/steward-os.sh right-click <x> <y> --pid <pid> --window <window-id>`
  - `scripts/steward-os.sh mouse-drag <x1> <y1> <x2> <y2> [steps] --pid <pid> --window <window-id>`
  - `scripts/steward-os.sh mouse-scroll <dy> [x] [y] --pid <pid> --window <window-id>` (negative = scroll down, positive = scroll up)
  - `scripts/steward-os.sh click-button <pid> "OK,Allow,Continue" <window-id>`
  - `scripts/steward-os.sh type-text "<text>" [--enter] --pid <pid> --window <window-id>`
  - `scripts/steward-os.sh hotkey "<combo>" --pid <pid> --window <window-id>` (e.g. `cmd+c`, `cmd+k`, `ctrl+c`, `escape`)
- **Visual & OCR**:
  - `scripts/steward-os.sh screenshot /tmp/shot.png [window-id]`
  - `scripts/steward-os.sh ocr /tmp/shot.png`
