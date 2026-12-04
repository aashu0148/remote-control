---
name: mac-control
description: Full macOS and Linux X11 desktop control (windows, screenshots, cursor move, click, right-click, drag, scroll, typing, hotkeys, AX buttons, and OCR) via scripts/steward-os.sh.
---

# mac-control

Use Steward's cross-platform OS dispatcher (`scripts/steward-os.sh`) for all desktop interactions instead of raw ad-hoc commands:

## Commands
- **Inventory & bounds**:
  - `scripts/steward-os.sh list-windows` — JSON list of open windows (`id`, `app`, `pid`, `title`, `x`, `y`, `width`, `height`, `focused`)
  - `scripts/steward-os.sh screen-bounds` — display width & height
- **Apps**:
  - `scripts/steward-os.sh open-app "<App>" ["~/code/project"]`
  - `scripts/steward-os.sh focus-window <pid> "<App>"`
  - `scripts/steward-os.sh close-app "<App>" [pid]`
- **Mouse & Keyboard**:
  - `scripts/steward-os.sh mouse-move <x> <y>`
  - `scripts/steward-os.sh mouse-click <x> <y> [double]`
  - `scripts/steward-os.sh right-click <x> <y>`
  - `scripts/steward-os.sh mouse-drag <x1> <y1> <x2> <y2> [steps]`
  - `scripts/steward-os.sh mouse-scroll <dy> [x] [y]` (negative = scroll down, positive = scroll up)
  - `scripts/steward-os.sh click-button <pid> "OK,Allow,Continue"`
  - `scripts/steward-os.sh type-text "<text>" [--enter]`
  - `scripts/steward-os.sh hotkey "<combo>"` (e.g. `cmd+c`, `cmd+k`, `ctrl+c`, `escape`)
- **Visual & OCR**:
  - `scripts/steward-os.sh screenshot /tmp/shot.png [window-id]`
  - `scripts/steward-os.sh ocr /tmp/shot.png`
