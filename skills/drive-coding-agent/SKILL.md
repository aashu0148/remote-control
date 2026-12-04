---
name: drive-coding-agent
description: Inspect any running AI coding tool (Antigravity, Claude, Codex, ChatGPT, Cursor, Terminal), read its latest structured output, and relay instructions with delivery verification.
---

# drive-coding-agent

## Workflow
1. Run `scripts/steward-os.sh list-windows` to locate the target app's `pid` and `id`.
2. Read its latest output via `scripts/steward-os.sh read-window <pid> "<App>" <win-id> --no-ocr` (uses Terminal buffer or Accessibility API first; falls back to OCR only if empty).
3. To send a prompt, run `scripts/steward-os.sh relay-message <pid> "<App>" "<clean instruction>"` (automatically focuses window + locates the editable chat composer + pastes & sends).
4. Re-read the window output to verify delivery and report the agent's reply in clean Markdown.
