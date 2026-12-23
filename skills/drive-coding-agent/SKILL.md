---
name: drive-coding-agent
description: Inspect any running AI coding tool (Antigravity, VS Code Claude/Codex, Claude, Codex, ChatGPT, Cursor, Conductor, Terminal), switch windows, start/switch chats, hand off tasks in one call, click verified AX elements, and save reusable recipes.
---

# drive-coding-agent

## Check Before Acting (Mandatory — Never Guess)
Before ANY outward action (`hand-task`, `ide-action`, `relay-message`, `open-app`, `paste-media`):
1. **Confirm the target app** by honoring the selected window or named editor and verifying its live folder. Several editors may share a project. Ask which window to use when several match. Use project history only to suggest what to open if no matching editor is running.
2. **Confirm real workspace folder**: Check the window's actual open folder (`project=` in Open Windows or `scripts/steward-os.sh window-context <pid>`). ALWAYS pass `--repo "<abs-path>"` to `hand-task` (or `expectedProjectPath` / `expectedApp` in `ide-action send-message`). Both refuse by default when the window's project or app does not match (`--allow-project-mismatch` / `allowProjectMismatch: true` is explicit override only).
3. **If mismatched or closed**: Open the right app on the right folder (`scripts/steward-os.sh open-app "<App>" "<repo-path>"`) and verify the new window, OR ask the user. NEVER send into a mismatched window.
4. **Confirm branch & current state, and say what was checked**: Verify git branch and live window/chat state before sending or replying, and state concisely in your reply what you checked (app, folder, branch, current state).

## Hard Safety & Speed Rules
- **Check saved recipes & fast scripts FIRST**: Never hand-drive an IDE with multiple slow exploratory turns when a 1-call fast script exists (`recipe run`, `hand-task`, `switch-window`, `ide-action`, `click-element`).
- **NEVER use raw `mouse-click`, `right-click`, `type-text`, or `hotkey` to drive a coding agent** (even as a fallback for "new chat", clicking a composer, or pressing Enter). Raw coordinate clicks and keystrokes can land in the wrong window if a macOS Space flips or another app jumps in front.
- **Always use `hand-task`, `ide-action`, `click-element`, or `relay-message` / `paste-media`** with the exact target `<pid>` and `<win-id>` (or unambiguous window query).
- If `hand-task`, `ide-action`, `relay-message`, or `focus-window` fails or refuses because the target window is not frontmost and visible on screen (e.g. a full-screen Space did not switch) or returns a script error/timeout, **NEVER blindly retry or rephrase-resend**! Always read the target chat first (`ide-action read-reply` or `read-window --no-ocr`) to verify whether the message already landed before deciding whether to retry — and never fall back to blind click+type.
- When a VS Code window has multiple Claude tabs, pass `--chat "<tab title>"` (or `--new-chat` if you want a new Untitled tab) so the prompt goes to the intended conversation.

## Prompt Hygiene (Task Only — Never Copy Routing Words)
Routing words from the user are instructions for **Steward** (which app/window/repo to target, whether to open a new chat, etc.) — they MUST NEVER appear in the `<clean instruction>` sent to the coding agent:
- **Strip all routing phrases**: never send `"New task in the X repo (/abs/path)."`, `"Start a new task..."`, `"In a new chat..."`, `"Send this to Codex:"`, `"Ask Antigravity to..."`, `"Pass to VS Code:"`, or `"New job from the owner (via Steward)..."`.
- **Start directly with the bug, feature, or task itself.**
- **Only mention a repo name or path when the target window is NOT already open in that repo** (e.g., cross-repo references or a multi-repo workspace). Never add `(this repo, /abs/path)` or `(X repo)` when the agent is already in that repo.
- **Bad vs Good**:
  - Bad: `"New task in the remote-control repo (/Users/aashu/coding/my-attempts/remote-control). Bug: tasks stay at 0%."`
  - Good: `"Bug: delegated tasks stay at 0% even after the coding agent finishes."`
  - Bad: `"Ask Antigravity in a new chat to fix the voice pill."`
  - Good (`hand-task "Antigravity" "..." --new-chat`): `"Replace the bottom voice recording panel with a compact top pill showing a live waveform."`
  - Bad: `"Send this to Codex: run the auth tests and fix failures."`
  - Good: `"Run the auth tests and fix any failures."`
  - Bad: `"New fix for Steward (remote-control repo). Problem: pending nudges stay stale."`
  - Good: `"Pending nudges stay stale after the user handles them. Re-check live state on load and auto-resolve completed items."`

## Fast 1-Call Flows (Prefer These!)
1. **Hand a task to an agent in 1 call** (resolves target app & window from Known Projects / past tasks, verifies the window's real workspace folder matches `--repo` — refusing by default on wrong app or wrong folder unless `--allow-project-mismatch` is passed — focuses it, runs the no-double-send guard, optionally opens a new chat via `ide-action new-chat`, sends the prompt + optional media, AND reads the chat back in the SAME call — returning `deliveryCheck` with `messageCount`, `messageAppearedOnce`, `agentStatus: "working" | "idle"`, and `chatTail`. **Do NOT make a separate `read-reply` or `read-window` call** when `ok: true` and `verified: true`!):
   - Repo-verified existing chat (recommended — refuses on wrong app or wrong folder):
     `scripts/steward-os.sh hand-task "Antigravity IDE" "<clean instruction>" --repo "/abs/path/to/repo"`
   - Repo-verified new chat first:
     `scripts/steward-os.sh hand-task "remote-control" "<clean instruction>" --repo "/abs/path/to/remote-control" --new-chat`
   - VS Code specific panel (`claude` or `codex`) + media:
     `scripts/steward-os.sh hand-task "VS Code full-stack" "<clean instruction>" --repo "/abs/path/to/full-stack" --new-chat --panel claude --media '["/abs/path/to/image.png"]'`
   - Explicit override (ONLY when intentionally sending to a window open on another folder):
     `scripts/steward-os.sh hand-task <window-id> "<clean instruction>" --repo "/abs/path/to/repo" --allow-project-mismatch`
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
   - Send a prompt directly to the verified chat composer (focus-checked before every click/paste/key, refuses by default if `expectedProjectPath` or `expectedApp` doesn't match the window unless `allowProjectMismatch: true`, with no-double-send guard AND built-in post-send chat readback returning `deliveryCheck`: `messageCount`, `messageAppearedOnce`, `agentStatus: "working" | "idle"`, `chatTail` — skip any separate `read-reply` call when `ok: true` & `verified: true`!):
     `scripts/steward-os.sh ide-action send-message <agent-kind> <pid> "<App>" <win-id> "<bundle-id>" '{"message":"<clean instruction>","expectedProjectPath":"/abs/path/to/repo","expectedApp":"<App>"}'`
     (With media: `'{"message":"<clean instruction>","expectedProjectPath":"/abs/path/to/repo","mediaPaths":["/abs/path/to/image.png"]}'`.)
   - List past chats, summarize multiple recent chats in ONE call (~100 ms), or switch to an existing chat:
     `scripts/steward-os.sh ide-action read-chats <agent-kind> <pid> "<App>" <win-id> "<bundle-id>" '{"limit":10}'`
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
