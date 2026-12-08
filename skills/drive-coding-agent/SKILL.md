---
name: drive-coding-agent
description: Inspect any running AI coding tool (Antigravity, VS Code Claude/Codex, Claude, Codex, ChatGPT, Cursor, Conductor, Terminal), switch windows, start/switch chats, hand off tasks in one call, click verified AX elements, and save reusable recipes.
---

# drive-coding-agent

## Hard Safety & Speed Rules
- **Check saved recipes & fast scripts FIRST**: Never hand-drive an IDE with multiple slow exploratory turns when a 1-call fast script exists (`recipe run`, `hand-task`, `switch-window`, `ide-action`, `click-element`).
- **NEVER use raw `mouse-click`, `right-click`, `type-text`, or `hotkey` to drive a coding agent** (even as a fallback for "new chat", clicking a composer, or pressing Enter). Raw coordinate clicks and keystrokes can land in the wrong window if a macOS Space flips or another app jumps in front.
- **Always use `hand-task`, `ide-action`, `click-element`, or `relay-message` / `paste-media`** with the exact target `<pid>` and `<win-id>` (or unambiguous window query).
- If `hand-task`, `ide-action`, `relay-message`, or `focus-window` fails or refuses because the target window is not frontmost and visible on screen (e.g. a full-screen Space did not switch) or returns a script error/timeout, **NEVER blindly retry or rephrase-resend**! Always read the target chat first (`ide-action read-reply` or `read-window --no-ocr`) to verify whether the message already landed before deciding whether to retry — and never fall back to blind click+type.
- When a VS Code window has multiple Claude tabs, pass `--chat "<tab title>"` (or `--new-chat` if you want a new Untitled tab) so the prompt goes to the intended conversation.

## Fast 1-Call Flows (Prefer These!)
1. **Hand a task to an agent in 1 call** (resolves window by query or ID, focuses it, runs the no-double-send guard, optionally opens a new chat via `ide-action new-chat`, sends the prompt + optional media, AND reads the chat back in the SAME call — returning `deliveryCheck` with `messageCount`, `messageAppearedOnce`, `agentStatus: "working" | "idle"`, and `chatTail`. **Do NOT make a separate `read-reply` or `read-window` call** when `ok: true` and `verified: true`!):
   - Existing chat:
     `scripts/steward-os.sh hand-task "VS Code full-stack" "<clean instruction>"`
   - New chat first:
     `scripts/steward-os.sh hand-task "Antigravity" "<clean instruction>" --new-chat`
   - VS Code specific panel (`claude` or `codex`) + media:
     `scripts/steward-os.sh hand-task "VS Code full-stack" "<clean instruction>" --new-chat --panel claude --media '["/abs/path/to/image.png"]'`
2. **Switch to a window in 1 call** (by app/title query or exact window ID, across macOS Desktops/Spaces):
   - `scripts/steward-os.sh switch-window "VS Code full-stack"`
   - `scripts/steward-os.sh switch-window mac-132985`
3. **Check & reuse saved recipes** (and never block on a failing recipe):
   - `scripts/steward-os.sh recipe list`
   - `scripts/steward-os.sh recipe run <slug> [args...]`
   - `scripts/steward-os.sh recipe save <slug> "<short description>" "<usage>" --cmd '<bash using "$OS_SH">'` (prefer `click-element` Accessibility or window-relative coordinates — never fixed screen positions)
   - If a saved recipe fails, **immediately fall back to normal `steward-os.sh` commands** to finish the user's request — Steward flags the broken recipe and repairs or deletes it in the background.

## Direct IDE & AX Primitives
1. **Locate windows**:
   - `scripts/steward-os.sh list-windows` — returns `id`, `app`, `pid`, `title`, `bundleId`, `onCurrentSpace`, `focused`.
2. **Read latest agent output**:
   - `scripts/steward-os.sh read-window <pid> "<App>" <win-id> --no-ocr` (Terminal buffer or Accessibility API scoped to that exact window; falls back to OCR only if empty).
   - `scripts/steward-os.sh ide-action read-reply <agent-kind> <pid> "<App>" <win-id> "<bundle-id>"`
3. **IDE quick actions (`ide-action`)** — supported `<agent-kind>` values: `vscode` (Claude Code / Codex / Chat), `antigravity`, `conductor`, `cursor`, `claude`, `codex`:
   - Start a new chat/session (~4s verified):
     `scripts/steward-os.sh ide-action new-chat <agent-kind> <pid> "<App>" <win-id> "<bundle-id>"`
     (For a specific VS Code panel, pass `'{"panel":"claude"}'` or `'{"panel":"codex"}'` as the 7th arg.)
   - Send a prompt directly to the verified chat composer (focus-checked before every click/paste/key, with no-double-send guard AND built-in post-send chat readback returning `deliveryCheck`: `messageCount`, `messageAppearedOnce`, `agentStatus: "working" | "idle"`, `chatTail` — skip any separate `read-reply` call when `ok: true` & `verified: true`!):
     `scripts/steward-os.sh ide-action send-message <agent-kind> <pid> "<App>" <win-id> "<bundle-id>" '{"message":"<clean instruction>"}'`
     (With media: `'{"message":"<clean instruction>","mediaPaths":["/abs/path/to/image.png"]}'`.)
   - List past chats or switch to an existing chat:
     `scripts/steward-os.sh ide-action list-chats <agent-kind> <pid> "<App>" <win-id> "<bundle-id>"`
     `scripts/steward-os.sh ide-action switch-chat <agent-kind> <pid> "<App>" <win-id> "<bundle-id>" '{"chatTitle":"<title>"}'`
4. **AX UI inspection & targeted element click (`inspect-ui` / `click-element`)**:
   - Inspect Accessibility controls inside a specific window:
     `scripts/steward-os.sh inspect-ui <pid> <win-id> [--all]`
   - Click a specific Accessibility element inside that window (never blind screen coordinates!):
     `scripts/steward-os.sh click-element <pid> <win-id> '{"role":"AXButton","titleContains":"New Chat"}'`
5. **Relay via `relay-message` / `paste-media`** (for terminals or general chat composers):
   - `scripts/steward-os.sh relay-message <pid> "<App>" "<clean instruction>" <win-id> "<bundle-id>"`
   - With reference images/files:
     `scripts/steward-os.sh relay-message <pid> "<App>" "<clean instruction>" <win-id> "<bundle-id>" '["/abs/path/to/image.png"]'`
   - Inject a single media file without pressing Enter:
     `scripts/steward-os.sh paste-media <pid> "<App>" "/abs/path/to/image.png" <win-id> "<bundle-id>"`
6. Only run a separate `read-window` or `ide-action read-reply` when checking on an agent later or investigating a failed send — `hand-task` and `ide-action send-message` already return verified post-send readback (`deliveryCheck`) in 1 call. Report concisely in clean Markdown.
