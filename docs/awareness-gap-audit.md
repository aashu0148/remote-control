# Steward Situational Awareness Gap Audit

> **Scope**: Strict proof-based audit of how situationally aware Steward is as a chat agent — where it is running, what is happening right now, what it has done, how it uses context in replies, and how smart it feels compared with a sharp human assistant at the same Mac.  
> **Method**: Direct source inspection across `packages/host`, `packages/shared`, `packages/pwa`, `native/macos`, `scripts/`, and `skills/`, combined with live end-to-end user chat testing against the real Mac screen, processes, and git repositories (in both **Active** and **Paused** modes) plus inspection of live `Steward Dev` runtime logs.  
> **Deduplication**: Gaps already documented in `/Users/aashu/coding/my-attempts/remote-control/docs/claude-code-gap-audit.md` (stateless cold Claude spawns / 12-turn truncation, lack of background subagent runtime, all-or-nothing permissions, queue concurrency clobbering, dead-code `SIGKILL`, stripped edit diffs, cron re-entrancy, hardcoded `cwd: repoRoot`, one-way task→general chat mirroring, write-orphaned `context.md`, prompt-cache busting, etc.) are intentionally skipped unless adding genuinely new situational-awareness evidence. Report only — zero code changes, zero commits.

---

## Scorecard by Area

| Area | Score | Verdict |
|---|---|---|
| **1. Where it is running** (Host, Spaces, Apps/Windows, Repo/Folder/Branch) | **4.5 / 10** | Knows open layer-0 windows and basic repo/branch for focused IDEs, but blind to host identity/health/screen-lock, Space indices, hidden/fullscreen apps, dirty git state, monorepo roots, worktrees, tmux/GPU terminals, and has a live dual-`focused: true` bug. |
| **2. What is happening right now** (Agent state, Chat tabs, Deltas, User focus) | **3.5 / 10** | Single-tab tunnel vision: misses background chat tabs and active child processes (e.g., Godot tests at 32% CPU while window reports `idle`). Fragile regex status classifier triggers false `waiting_for_input`/`error` and startup false-`working` cascades that cause live infinite auto-resolve loops. Zero turn-to-turn delta tracking and zero PWA viewport awareness. |
| **3. What it has done** (Self-action memory, Sends/results, Finished vs stale) | **3.0 / 10** | `audit.jsonl`, `traces.jsonl`, prior tool calls, fast-paths, IDE quick actions, and autonomous checks are invisible to `buildSystemPrompt`. Unverified relays are logged to `working.md` as plain relays; Claude CLI relay extraction breaks at 500-char trace truncation; no timestamps on chat history or window snapshots to separate finished work from stale work. |
| **4. How it uses context in a chat reply** (Freshness, Contradictions, Agency) | **4.0 / 10** | When Active, Claude Opus compensates for a thin/stale system prompt by running slow ad-hoc Bash probes (`read-window` OCR, `ps`, `git status` — 15–21s per question). When Paused (the default startup state), Bash is stripped and Steward hallucinates from stale/misleading prompt labels (e.g., claiming actively running parallel chats are "queued"). Multiple subsystems emit contradictory state. |
| **5. Overall intelligence vs. sharp human assistant at the same Mac** | **4.5 / 10** | Feels noticeably sharp *only* when Active + Bash lets Opus manually investigate from scratch on visible tabs; falls sharply behind a human assistant on multi-tab visibility, instant recall of recent actions, Space/process awareness, proactive anomaly detection, and paused-mode accuracy. |

---

## Top 10 Situational Awareness Gaps (Ranked by Severity & User Impact)

### #1. Single-Tab Tunnel Vision & Blindness to Background Chat Tabs, Headless/CLI Agents, and Active Child Processes
- **Severity**: **Critical** · **Area**: What Is Happening Right Now
- **Evidence**:
  - **Live test proof** (`2026-12-12T05:37–05:39Z`): On this Mac, `sword-game` (`mac-225`) was actively running `godot --audio-driver Dummy --headless --path . --script res://tests/door_walk.gd` at **14.9%–31.7% CPU** (spawned by `gate.sh`) with 31 uncommitted modified files — yet live `Steward Dev` `/internal/dashboard` reported `mac-225` as `status: "idle" | chat: "Full Game Bug Fixing Playthrough" | oneLine: "[Full Game Bug Fixing Playthrough] Antigravity"`. Simultaneously, `mac-662` (`remote-control`) had **two active chats running in parallel** (`Fix Stale Delegated Tasks Cleanup` editing 4 files + `Steward Situational Awareness Audit` running 3 subagents). In live chat Turn 1 (`"what are my agents doing right now"`, 21.4s), Steward admitted: *"Four agent chats are open in two Antigravity windows. I could only see the two that were on screen... the graphics audit chat and the stale-tasks chat weren't on screen, and opening them would have interrupted the agents."*
  - **Code proof**:
    - `WindowEntrySchema` (`/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/types.ts:152-182`) stores only a single `activeChatTitle?: string` (`:174`) — no list of open/background chat tabs or per-tab activity.
    - Passive polling (`inventory.ts:572-600, 670-732`) runs `inspect-ui` only when `source === 'accessibility'`, reads only the single active tab, and has **no `extractActiveChatTitleFromUi` implementation for `cursor`, `claude`, or `codex`** (returns `undefined` at `:731`).
    - Zero process-level agent/test-runner discovery exists in `inventory.ts` or `window-context.ts` (even though `packages/watchdog/src/sampler.ts:45` already identifies `claude|codex|antigravity|chatgpt|cursor` processes for memory management).
    - `classifyAgentApp()` (`/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/output-analyzer.ts:339-359`) tags terminal windows as `agentKind: 'terminal'` and VS Code as `'vscode'`, while `inventory.ts:524-536` gates `tryReadClaudeTranscript()` / `tryReadCodexTranscript()` strictly on `win.agentKind === 'claude' | 'codex'` — so **Claude Code CLI in Terminal/iTerm2/Ghostty/VS Code and Codex in VS Code never read their `~/.claude/projects/*.jsonl` or `~/.codex/sessions/*.jsonl` transcripts**.
    - `scripts/macos/read-window.sh:46` gates `tmux capture-pane` on `if [[ -z "$WIN_ID" ]]`, which is **always false** when called from `inventory.ts:491` (always passes `win.id`), making tmux reads dead code. GPU terminals (`Ghostty`, `Warp`, `Alacritty`, `Kitty`, `WezTerm`) have no buffer reader at `read-window.sh:17-44`.
    - `inventory.ts:786` hard-slices `this.windows.filter((w) => w.isAgentApp).slice(0, 6)`, leaving agent window #7+ permanently unpolled.
- **Why it matters**: A sharp human sitting at the Mac glances at CPU/test runners, multiple IDE tabs, and CLI sessions; Steward sees only the top visible tab of up to 6 GUI windows and falsely declares actively testing repos `idle` or says `"Not checked"`.
- **Concrete fix**:
  1. Add a lightweight background **Process & Session Scanner** (every 5s) that maps active coding-agent processes (`claude`, `codex`, `agy --hub`, `godot`, `vitest`, `pytest`, `cargo`, `npm`/`node` test/build runners) to their repo CWD via `lsof`/cmdline and attaches `activeChildProcesses` + `activeSessions` onto `WindowEntry` (and standalone headless sessions into `buildSystemPrompt`).
  2. Read `~/.claude/projects/<encoded-repo>/*.jsonl` and `~/.codex/sessions/*.jsonl` by matched `projectPath` for *any* terminal/IDE window (filtering out Steward's own spawned Claude session IDs so Steward never reads itself!).
  3. Fix `read-window.sh:46` so tmux pane inspection works with `WIN_ID`, add `availableChats` caching on `WindowEntry`, and remove the `.slice(0, 6)` cap (round-robin or prioritize on-Space windows).

---

### #2. Fragile Agent Status Classifier + Startup False-`working` Cascade Causes Live Infinite Auto-Resolve Loops
- **Severity**: **Critical** · **Area**: What Is Happening Right Now / Finished vs. Stale Work
- **Evidence**:
  - **Live production bug caught in `~/.steward-dev/audit/audit.jsonl` (`2026-12-12T05:36:19Z`–`05:36:47Z`)**:
    1. `05:36:19.671Z`: `ide_read_reply` on `mac-225` (`sword-game`) → `Active chat: Full Game Bug Fixing Playthrough (agent idle)`.
    2. `05:36:19.672Z` & `05:36:34.688Z`: `task_autonomous_check` paused **both `T20` and `T19`** (`waiting_user`) asking which chat to use because both are unbound on shared window `mac-225`.
    3. `05:36:47.108Z` & `05:36:47.119Z` (13s later): `pending_auto_resolved` **falsely cleared both `T19` and `T20`** as `"Done by you — Antigravity IDE is working again (Live check saw Antigravity IDE actively running (Working [Full Game Bug Fixing Playthrough] — Antigravity).)"` — even though `Antigravity IDE` was idle and nobody answered the chat-binding question!
  - **Reproduced in Paused live test** (`/Users/aashu/.gemini/antigravity/brain/e27daef3-4a0b-4ad6-92de-62081197b2ca/scratch/paused-test-results.json:62`): 6 seconds after boot, `"what happened since I left"` reported both Antigravity windows as `working — Working…` despite empty/unchanged reads.
  - **Code proof**:
    - **Unbound-task auto-resolve bug**: In `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/pending-recheck.ts:901-921`, `isChatMismatch` checks `Boolean(freshTask.chatTitle && ...)`. When `freshTask.chatTitle` is `undefined` (unbound shared-window task), `isChatMismatch` is **`false`**, and `if (liveStatus === 'working')` (`:911`) unconditionally auto-resolves the pending question without checking whether the question was about a waiting IDE (unlike block `3b` at `:940`) or whether the task is bound.
    - **Startup / first-read false-`working` → false-`finished`**: `inventory.ts:812-814` initializes `lastChangedByWin.set(row.id, now)` when a window is first seen (maps are RAM-only at `:57-59`). On the first `readWindowOutput()` (`:604-628`), `secondsSinceChange < 10`, so `analyzeAgentOutput()` (`/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/output-analyzer.ts:242`) marks every idle window `working`; 10s later it flips `working → idle`, firing bogus `"<App> finished"` pushes (`server.ts:709-716`) and triggering `tasks.onWindowTransition`.
    - **Unread focused window default**: `inventory.ts:819` defaults any unread focused agent window to `status = 'working'` purely from OS focus.
    - **1,500-char tail regex false positives**: `output-analyzer.ts:27-36, 168-239` scans the entire last 1,500 chars for `WAITING_PATTERNS` (`allow`, `confirm`, `approve`, `deny`, `proceed`, `should i`, `would you like me to`) **before** `WORKING_PATTERNS` and `ERROR_PATTERNS`. Normal code/prose mentioning `"allow CORS"`, `"confirm dialog"`, or a fixed `"TypeError:"` permanently flags an idle or working window as `waiting_for_input` or `error`.
    - **Ignores UI activity signals already fetched**: `inventory.ts:572-600, 622` passes `uiElements` into `analyzeAgentOutput()`, yet `output-analyzer.ts:118-268` never checks Stop/Cancel buttons or `AXProgressIndicator`. Meanwhile, `scripts/macos/ide-adapters.mjs:563-564` matches completed `thought for Ns` lines as `working`.
    - **Off-space unreadable windows reported as `idle`**: When `read-ax` returns `window_on_other_space`, `rawText` is `""` and `inventory.ts:637-655` stores `status: 'idle'` instead of `'unknown'`.
- **Why it matters**: False `working`/`waiting`/`error` signals erode user trust, trigger spam notifications after restarts, and trap unbound tasks like `T19`/`T20` in an infinite pause → false auto-resolve → re-check loop.
- **Concrete fix**:
  1. In `pending-recheck.ts:901-911`, never auto-resolve a `waiting_user` task whose `pendingQuestion` is an unbound-chat / disambiguation prompt (or when `freshTask.chatTitle` is missing on a shared window), and require sustained working proof (Stop button / active spinner / 2 consecutive hash changes), never `secondsSinceChange < 10`.
  2. In `inventory.ts:812-814`, initialize `lastChangedByWin` to `0` (not `now`) on first discovery, add `'unknown'` to `WindowStatus` for `window_on_other_space`/unreadable windows, and stop defaulting unread focused windows to `'working'` (`:819`).
  3. In `output-analyzer.ts`, pass `uiElements` Stop-button/`AXProgressIndicator` detection into `analyzeAgentOutput` as the primary `working` signal; scope `WAITING_PATTERNS` to the final assistant turn (excluding fenced code blocks) or explicit modal/approval UI buttons; remove `thought\s+for\s+\d+s?` from `ide-adapters.mjs:563-564`.

---

### #3. Self-Action Amnesia: `audit.jsonl`, `traces.jsonl`, Tool Calls, Relay Outcomes & Cross-Channel Actions Never Enter Chat Context
- **Severity**: **Critical** · **Area**: What It Has Done
- **Evidence**:
  - **Live test proof** (`live-test-results.json:501-551`, Turn 3 `"what did you just do"`): Steward answered in 6.7s with **zero tool calls** (`steps: ["invoke-claude-cli"]`), paraphrasing only its previous chat reply text. It had no idea `ide-action list-chats` had just failed twice with `window_not_matched`, did not mention updating task `T19` to 80%, and had zero visibility into the host's `ide_read_reply` and `pending_auto_resolved` actions from 2 minutes earlier.
  - **Code proof**:
    - `buildSystemPrompt()` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:2418-2655`) **never reads `audit.jsonl` or `traces.jsonl`** (`readAuditLog` is only called by the zero-LLM `summarize` fast-path at `agent.ts:3831`).
    - `conversationLines` (`agent.ts:2494-2508`) formats prior turns solely as `${role}: ${m.markdown.slice(0, limit)}`, **stripping `m.steps`, `m.trace`, `m.deliveryConfirmed`, `m.taskUpdates`, `m.interactivePrompt`, and `m.timestamp`**.
    - Multiple action paths **never write to `working.md` or `journal/*.jsonl`**: direct Claude Bash `steward-os.sh` calls (`scripts/steward-os.sh:1-87`), `relay.runIdeQuickAction()` (`packages/host/src/relay.ts:527, 677`), `relay.focusWindow()` (`relay.ts:397, 440`), `relay.handleBlockingModalIfPresent()` (`relay.ts:729, 776`), `relay.pasteMediaToWindow()` (`relay.ts:816`), fast-path `screenshot`/`switch-window`/`capture-pending-intent` (`agent.ts:3570-3586, 3933-4083`), autonomous task checks (`tasks.ts:3352`), and watchdog kills/warnings (`server.ts:1166-1202`).
    - **Unverified sends logged as successes**: `relay.ts:1168` unconditionally appends `Relayed to ${win.app} (${win.title}): "..."` to `working.md` **even when `delivered === false`** (`outcome: 'error'`), omitting `windowId`, `selectedChat`, `panel`, and `delivered`. Hard relay failures throw at `relay.ts:1094-1096` before logging anywhere.
    - **Broken Claude CLI relay extraction**: `StreamJsonTraceCollector` (`packages/host/src/debug-log.ts:126`) truncates `tool_result` to **500 chars**, while `scripts/lib/fast-flows.mjs:726-762` serializes `availableChats`/`chatTail`/`replyText` *before* `window: summarizeWin(win)` (`:759`), cutting off `window.id` and breaking JSON parsing in `agent.ts:4619-4638`. The command-string regex fallback at `agent.ts:4658` breaks on `relay-message <pid>` and quoted multi-word queries (`hand-task "VS Code full-stack"`).
    - **Stopword collapse on `"what did you just do?"`**: `searchRelevantPastWork()` (`packages/host/src/audit.ts:27-32, 210-219`) removes `"what"`, `"you"`, `"just"` (stopwords) and `"do"` (`< 3` chars), leaving only `"did"` (`hay.includes("did")`)!
- **Why it matters**: When a user asks *"what did you just do?"* or *"did that message actually land?"*, Steward cannot recall its own recent tool calls, failed attempts, unverified sends, or background host actions — it just re-summarizes its last chat bubble.
- **Concrete fix**:
  1. Inject a compact **Recent Host & Agent Action Ledger** (last 10–15 entries from `audit.jsonl` across all actors: `agent`, `phone`, `scheduler`, `watchdog`, `host` — with relative age, action, target window/chat, and `ok`/`unverified`/`error`/`refused` outcome) into the per-turn dynamic context.
  2. Include compact step/tool summaries + `deliveryConfirmed` + timestamp on prior turns in `conversationLines` (`agent.ts:2494-2508`).
  3. Fix `relay.ts:1144-1168` to include `windowId`, `selectedChat`, `panel`, and `deliveryLabel` (`confirmed`/`unverified`/`failed`) and log hard relay failures before throwing.
  4. Move `window` + `deliveryCheck` metadata to the top of `fast-flows.mjs:726-762` output and parse full untruncated tool results (not the 500-char preview) in `agent.ts:4594-4669`.

---

### #4. Paused / Read-Only Mode Strips Even Read-Only Observation Tools, Causing Hallucinations from Stale Snapshots
- **Severity**: **Critical** · **Area**: How It Uses Context in a Chat Reply
- **Evidence**:
  - **Live test proof (Paused mode — Steward's default `startupState: 'paused'`)** (`paused-test-results.json:4-53`):
    - User asked: `"what are my agents doing right now"`.
    - Steward ran **0 tools** (`steps: ["invoke-claude-cli"]`) and replied:
      > *"T19 is fixing gameplay blockers (55%). **T20, the graphics audit (20%), runs after it.** ... T24, the stale-tasks cleanup (16%), has uncommitted edits in 5 files... **T25, the awareness audit (20%), is queued behind it.**"*
    - **Ground truth**: `T25` was actively running **right now in parallel** with `T24` (with 3 active subagents), and `T19` had `godot` actively running at 15%+ CPU (`door_walk.gd`) — Steward could neither check `ps`/`git status`/`read-window --no-ocr` nor tell that `[queue #2]` did not mean the chat was stopped!
  - **Code proof**:
    - `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:2938-2942`:
      ```ts
      if (isActing && cfg.skipPermissions) {
        args.push('--dangerously-skip-permissions');
      } else if (!isActing) {
        args.push('--tools', 'Read,Grep,Glob');
      }
      ```
    - Because `Bash` is completely removed when `!isActing`, Steward cannot invoke even strictly read-only commands (`list-windows`, `read-window --no-ocr`, `window-context`, `git status`, `git log`, `ps`, `host-health`) whenever Steward is paused.
    - Compounding this, `tasks.ts:3977` renders `[queue #2]` on parallel chats sharing one IDE window (`window=Antigravity IDE(mac-662) [queue #2]`), misleading Claude into reporting active parallel chats as sequentially blocked/queued.
- **Why it matters**: Users keep Steward paused when they don't want Steward clicking or typing on their Mac, yet they still expect accurate answers to read-only questions (*"what are my agents doing?"*, *"what branch am I on?"*, *"did tests pass?"*). Instead, Paused mode blinds Steward and produces confident hallucinations.
- **Concrete fix**:
  1. Allow read-only observation in Paused mode: expose a dedicated read-only tool allowlist (or read-only MCP/tool-guard mode permitting `git status/log/diff/branch`, `ps`, `steward-os.sh list-windows | window-context | read-window --no-ocr | host-health | idle-time`) while strictly blocking all mutating OS/shell/file tools.
  2. Rename `[queue #N]` in `tasks.ts:3977` to clarify it is Steward's *check-in turn order* (`checkQueue=#2`), not the IDE agent's execution state — and omit it when tasks have distinct `chatTitle`s running in parallel.

---

### #5. Zero Temporal Anchor, Zero Turn-to-Turn Delta Tracking, and Broken "Since You Left" Watermark
- **Severity**: **High** · **Area**: What Is Happening Right Now / What It Has Done
- **Evidence**:
  - **Live test proof**:
    - In Turn 4 (`"what changed since my last message?"`, `live-test-results.json:569-641`), Claude had to shell out to `date -u +%FT%TZ`, `list-windows`, `git status`, and `pgrep` to figure out what time it was and whether anything changed.
    - In Paused Turn 2 (`"what happened since I left"`, `paused-test-results.json:56-68`), the zero-LLM regex fast-path (`agent.ts:3828-3930`) replied in 9ms with a raw dump of 25 un-windowed audit rows, 8 random `working.md` lines, 3-day-old stale tasks `T12`/`T14`, and the false `pending_auto_resolved` entries — with zero awareness of when the user actually left!
  - **Code proof**:
    - `buildSystemPrompt()` (`agent.ts:2418-2655`) **never injects current wall-clock time or local timezone**.
    - `conversationLines` (`agent.ts:2494-2508`) omits `m.timestamp` on every message — Steward cannot tell if the previous user turn was 10 seconds ago or 2 days ago.
    - `windowsSummary` (`agent.ts:2446-2471`) omits `w.lastChangedAt`, `w.readerSource`, and `w.attentionReason` — Steward cannot tell if a window status is 3 seconds old or 45 minutes stale.
    - `output-conversation.ts:27-29, 770, 950, 1307` parses message timestamps (`10:53 AM`, `2h ago`), but `analyzeAgentOutput()` (`output-analyzer.ts:118-268`) discards them completely.
    - `WindowInventory` tracks **no snapshot diffs** (`inventory.ts:859, 878` overwrites `this.windows` wholesale every 2.5s): windows opened/closed, focus switches, Space changes, and git branch/HEAD changes are never recorded or fed to chat. `inventory.on('transition')` (`server.ts:693-717`) emits WS/push events only — never writes to a delta buffer for the next chat turn.
    - `reconcileStaleTasks('reconcile_human_return')` (`tasks.ts:1909`, `agent.ts:2698`) is **dead code with 0 callers** across the entire codebase.
- **Why it matters**: Without time anchors and state deltas, Steward cannot distinguish "just finished" from "finished 4 hours ago", cannot answer *"what changed since my last message?"* without expensive manual re-inspection, and treats `"catch me up"` as a static log dump.
- **Concrete fix**:
  1. Inject `Current local time: <ISO + TZ>` into the dynamic turn header, prefix each `conversationLines` entry with `[HH:MM / <age> ago]`, and append `updated=<age>s ago | src=<readerSource>` to each `windowsSummary` line.
  2. Maintain a lightweight ring buffer of **State Deltas Since Last User Message** (windows opened/closed, status transitions, new commits / dirty-count changes on open repos, task completions/blockers, human idle→active return) and inject `"## Changes Since Your Last Message (<age> ago)"` on every turn.
  3. Wire `reconcileStaleTasks('reconcile_human_return')` when `humanIdleSeconds` transitions from active (`< 15s`) back to away (`> 60s`), and timestamp `"since you left"` against the user's last chat/HID activity.

---

### #6. Blind to Host Identity, Hardware/Health/Power State, Multi-Display Topology, Local Human Presence & Screen Lock
- **Severity**: **High** · **Area**: Where It Is Running
- **Evidence**:
  - **Code proof**:
    - `buildSystemPrompt()` (`agent.ts:2538, 2575`) gives Claude **only** `process.platform` (`"darwin"`) and `control.getState()`. `AgentContextProviders` (`agent.ts:150-187`, wired at `server.ts:564-600`) **never passes** `latestHealth`, `keepAwake`, `screenBounds`, or `tunnelLatency` into `StewardAgent` — even though `packages/watchdog/src/sampler.ts:69-292`, `packages/host/src/keep-awake.ts:366-425`, and `server.ts:1140-1163` already collect `hostname`, `cpuPercent`, `memoryFreePercent`, `memoryPressure`, `swapThrashing`, `batteryPercent`, `powerSource`, `thermalState`, `lidClosed`, `guardianLevel`, and `topProcesses`.
    - `ControlManager` polls HID idle time every 1.5s (`server.ts:3290`, `control.ts:363-392`), yet hardcodes `humanActive: false` (`control.ts:170`) and **never injects `humanIdleSeconds`** into `buildSystemPrompt` or `runAutonomousTaskCheck` — so Steward has no idea whether the user is actively typing on the Mac right now or away for hours.
    - If Claude runs `steward-os.sh host-health` (`agent.ts:2549`), `scripts/macos/host-health.sh:1-16` returns only `{"powerSource":..., "batteryPercent":...}` — no RAM, CPU, thermal, lid, or top processes.
    - **Never collected anywhere in the repo** (0 matches across `packages/`, `native/macos/`, `scripts/`): macOS version/arch (`sw_vers`/`os.arch()`), username (`os.userInfo()`), **screen lock / loginwindow state** (`CGSessionCopyCurrentDictionary` / `CGSSessionScreenIsLocked`), multi-display topology (`screen-bounds.sh` / `StewardHelper.swift:328-331` only fetches `NSScreen.main?.frame` once at startup at `inventory.ts:124` and never refreshes), disk free space, or network/Wi-Fi/Tailscale status.
- **Why it matters**: Steward cannot warn you *"your Mac is at 6% battery / thermal serious / 94% RAM pressure"*, cannot tell that the Mac is locked at loginwindow (where GUI relays will silently fail), cannot tell if you are sitting right at the keyboard before stealing window focus, and doesn't know which Mac or display setup it's operating on.
- **Concrete fix**:
  1. Inject a compact 2-line **Host Context** header into every dynamic turn: `Host: <hostname> (<user>, macOS <ver>, <arch>) | Display: <N> screens, screenLocked=<bool>, lidClosed=<bool> | Human: idle <Ns> | Health: CPU <X>%, RAM <Y>% free (<pressure>), battery <Z>% (<power>), thermal=<state>`.
  2. Add `CGSessionCopyCurrentDictionary` (`CGSSessionScreenIsLocked`) and `NSScreen.screens` multi-display listing to `StewardHelper.swift`, and expand `scripts/macos/host-health.sh` to return full RAM/CPU/thermal/lock metrics.

---

### #7. Shallow macOS Space & Focus Awareness: Multi-Window Dual-`focused: true` Bug, No Space Numbers, Hidden Apps Mislabeled & Off-Space Blindness
- **Severity**: **High** · **Area**: Where It Is Running
- **Evidence**:
  - **Live proof**:
    - Both `scripts/macos/list-windows.sh` AND our live test `windowsAtStart` (`live-test-results.json:17, 52`) AND Turn 4 `list-windows` (`live-test-results.json:611`) simultaneously reported **`focused: true` on BOTH `mac-662` (`Antigravity IDE — remote-control`) AND `mac-225` (`Antigravity IDE — sword-game`)**!
    - In Turn 4 (`live-test-results.json:569`), Steward explicitly admitted: *"Chrome: it's on a different Desktop from the one you're looking at (`mac-158`, Slack DM with Hridyansh). **Steward can't tell me which Desktop number it is.**"*
  - **Code proof**:
    - **Dual `focused: true` bug**: In `/Users/aashu/coding/my-attempts/remote-control/native/macos/StewardHelper.swift:460` (`let isFocused = (pid == frontPid) && (focusedWid == 0 ? isOnCurrent : (hasWid && wid == focusedWid))`) and `:518` (`focused: pid == frontPid && isOnCurrent`), whenever `focusedWid == 0` (AX untrusted, `_AXUIElementGetWindow` fails, or CG sweep fallback), **every window of the frontmost app on the current Space gets `focused: true`**.
    - **No real Space IDs/indices**: Zero CoreGraphics Space queries (`CGSCopyManagedDisplaySpaces`, `CGSGetActiveSpace`, `CGSCopySpacesForWindows`) exist anywhere; Steward only has a boolean `onCurrentSpace` (`StewardHelper.swift:23`, `agent.ts:2449`).
    - **Hidden apps (`Cmd+H`) mislabeled `other-desktop`**: `listWindows()` (`StewardHelper.swift:353-526`) never checks `app.isHidden` (`kAXHiddenAttribute`). Hidden windows disappear from `.optionOnScreenOnly`, so `isOnCurrent` becomes `false` and `agent.ts:2449` reports them as `space=other-desktop`.
    - **Fullscreen state absent**: `AXFullScreen` is never queried; native Full-Screen Spaces are indistinguishable from regular Desktops.
    - **Off-space window blind spots**: Step 4 (`.optionAll` sweep at `StewardHelper.swift:481-523`) hardcodes `minimized: false` (`:520`), hardcodes `documentPath: nil` (`:521`), and **drops untitled off-space windows** (`:504`: `if !isOnCurrent && title.isEmpty { continue }`). And `inventory.ts:786` wastes background AX poll slots on off-space windows that deterministically fail with `window_on_other_space` (`StewardHelper.swift:781-784`).
- **Why it matters**: Steward cannot tell which of two side-by-side IDE windows you are actually looking at, cannot tell you *"Chrome is on Desktop 2"* or *"VS Code is hidden (Cmd+H) vs on another Desktop"*, and loses workspace paths (`documentPath`) and minimized state on every off-space window.
- **Concrete fix**:
  1. Fix `StewardHelper.swift:460, 518` so at most **one** window gets `focused: true` — use `CGWindowListCopyWindowInfo([.optionOnScreenOnly])` z-order (frontmost layer-0 window belonging to `frontPid`) as fallback when `focusedWid == 0`.
  2. Add `hidden: app.isHidden` and `fullscreen: axBool(axWin, "AXFullScreen")` to `WindowInfoOut` and `WindowEntry`.
  3. Query macOS Space topology via private CGS symbols (`CGSCopyManagedDisplaySpaces` / `CGSCopySpacesForWindows`, gracefully optional via `dlsym`) to expose `spaceIndex` ("Desktop 1/2/3") and `activeSpaceIndex`.

---

### #8. Fragile Repo, Branch & Dirty-State Resolution (Monorepos, Worktrees, Terminal `lsof` Starvation, Fuzzy Substring Collisions & Misleading Prompt Docs)
- **Severity**: **High** · **Area**: Where It Is Running / Freshness
- **Evidence**:
  - **Code proof**:
    - **No git dirty state / ahead-behind in `WindowEntry` or system prompt**: `readGitBranchFast()` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/window-context.ts:84-107`) reads only `.git/HEAD`. `WindowEntry` (`types.ts:152-182`) and `buildSystemPrompt` (`agent.ts:2446-2471`) never show uncommitted file counts or `ahead/behind`, forcing Claude to shell out to `git status` on every repo question (as seen in Turns 1, 2, and 4 of our live test).
    - **System prompt lies about `steward-os.sh list-windows`**: `agent.ts:2555` tells Claude `` `list-windows` lists windows across ALL macOS Desktops/Spaces (with `onCurrentSpace`, `projectPath`, `gitBranch`, `rootEntries`) `` — false! `scripts/macos/list-windows.sh:6` → `StewardHelper.swift:12-26` returns **none** of `projectPath`, `gitBranch`, or `rootEntries` (verified in Turn 4 `live-test-results.json:611`).
    - **Monorepo sub-package truncation**: `findNearestProjectRoot()` (`window-context.ts:146-153`) and `scripts/lib/repo-context.mjs:148-155` stop at the first of `['.git', 'package.json', ...]`. Any terminal CWD or `AXDocument` inside `<repo>/packages/host` stops at `package.json`, returning `gitBranch: undefined`, `projectName: "host"`, and polluting `memory/projects.md` (`server.ts:337-347`).
    - **False fuzzy substring matches**: `matchTitleSubstring()` (`window-context.ts:411-423, 470-472`) matches `base.length >= 3 && titleLower.includes(base)` with **no word boundaries** against up to 100 discovered repos — binding unrelated windows to repos named `app`, `api`, `log`, `code`, or `chat`, and persisting those bogus mappings into `memory/projects.md` (`inventory.ts:861-867`).
    - **Global 120-PID `lsof` starvation & tmux invisibility**: `getProcessTreeCwds()` (`window-context.ts:327, 344`) slices all agent descendants globally at `allPids.slice(0, 120)`. Electron IDEs easily consume 120+ helper PIDs, starving terminal PIDs of CWD lookup; `tmux` panes reparent to PID 1 (`launchd`), making all tmux CWDs invisible.
    - **`procCwdCache` ignores `rootPids`** (`window-context.ts:298-302`): newly launched IDE/terminal PIDs within 15s of the last cache fill get empty CWDs until TTL expires. And `buildSystemPrompt` (`agent.ts:2446`) never calls `inventory.refresh()`, inheriting 2.5s–30s stale caches.
    - **`.code-workspace` files & duplicate basenames & worktrees**: `getIdeOpenedFolders()` (`window-context.ts:270-276`) stores `.code-workspace` *file* paths directly into `ideDirs` (breaking `readGitBranchFast` + `readdir` at `:381-384`); `matchTitleExactSegment` (`:405`) collapses two repos/worktrees with the same folder basename onto the first match; `pathsMatchRepo()` (`repo-context.ts:151-157`) ignores `git-common-dir` so sibling worktrees never match their parent repo; `Zed` and `"Visual Studio Code - Insiders"` miss `storage.json` (`window-context.ts:243-256, 446-451`).
- **Why it matters**: Wrong or missing repo/branch/dirty bindings cause refused handoffs, slow redundant `git` calls on every turn, and polluted project memory.
- **Concrete fix**:
  1. Walk up to `.git` first in `findNearestProjectRoot()` before falling back to `package.json`/`Cargo.toml`.
  2. Require word-boundary matching in `matchTitleSubstring()` and exclude generic 3–4 char stopwords; only persist to `projects.md` on high-confidence (`documentPath` / exact segment / `storage.json`) matches.
  3. Partition `lsof` budgets per root PID (e.g., 25 PIDs/app, prioritizing terminal PIDs), key `procCwdCache` by sorted `rootPids`, add `tmux list-panes -a -F '#{pane_current_path}'`, resolve `.code-workspace` JSON `folders[0].path`, and compute lightweight `gitDirtyCount` on a 15s cache onto `WindowEntry`.
  4. Correct `agent.ts:2555` to accurately describe `list-windows` vs `window-context`.

---

### #9. Zero Awareness of What the User Is Currently Looking At in the PWA (or Cross-Channel `window:*` Activity)
- **Severity**: **High** · **Area**: What Is Happening Right Now (User Focus)
- **Evidence**:
  - **Code proof**:
    - `api.sendChat()` (`/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/api.ts:316-342`) and `POST /api/chat` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts:2406-2429`) accept only `{ message, channel, liveViewActive, async, taskContextId, replyToMessageId, selectedOptionIds, customAnswer, attachmentIds, recoveryAction }`.
    - Zero UI focus context is sent: not the active tab (`now|tasks|chat|host`), not the window the user just inspected in `WindowDetail`, not `vsCodePanel`, not `LiveView`'s `targetWindow`, and not the current route (`packages/pwa/src/router.ts:40-58`).
    - Even `liveViewActive: true` (sent from `packages/pwa/src/components/LiveView.tsx:414`) is **never passed into `buildSystemPrompt`** — `agent.ts:4478, 4763` uses it solely to skip taking screenshots!
    - Messages sent directly from `WindowDetail` (`WindowDetail.tsx:484` → `POST /api/windows/:id/relay`, `server.ts:1718`) and replies observed by `watchForAgentReply()` (`relay.ts:1348-1392`) are written **only to `channel: window:<id>`**, never surfaced in General Chat (`general`).
- **Why it matters**: If you inspect a window or live screen on your phone, switch to Chat, and ask *"is this chat done?"* or *"fix that error"*, Steward has no idea what *"this"* or *"that"* refers to — nor that you just sent a relay from the Window Detail sheet 10 seconds ago.
- **Concrete fix**:
  1. Pass an optional `clientContext: { activeTab, lastViewedWindowId, lastViewedTaskId, liveViewWindowId, vsCodePanel }` object on `POST /api/chat` from `App.tsx`/`GeneralChat.tsx`/`LiveView.tsx` and inject it into the turn context header.
  2. Include recent `window:*` relay messages and `watchForAgentReply` snippets (last 10m) in the Action Ledger injected into General Chat.

---

### #10. Cross-Subsystem State Contradictions, Stale `pending-intent` Hijacks & Phantom Inspection Defaults
- **Severity**: **High** · **Area**: How It Uses Context in a Chat Reply
- **Evidence**:
  - **Contradictory status inside the same API response**: `RelayEngine.runIdeQuickAction()` (`packages/host/src/relay.ts:592-662`) returns `agentStatus` from `ide-adapters.mjs:detectAgentActivityState` alongside `output.status` from `inventory.readWindowOutput()` → `output-analyzer.ts`. Because one checks Stop buttons (binary `working|idle`) and the other checks 1,500-char regexes + 10s hash age, a single response routinely reports `agentStatus: 'working'` with `output.status: 'waiting_for_input'`, or `agentStatus: 'idle'` with `output.status: 'working'`.
  - **Stale `pending-intent` hijacks unrelated `"yes"`/`"ok"` turns**: `classifyFollowUpForPendingIntent()` (`packages/host/src/pending-intent.ts:578-596`) checks `intent.awaitingConfirmation` **before** `isStewardMetaCommand` (`:598`) and `'unrelated'` (`:624`), and `agent.ts:3588-3824` never clears `awaitingConfirmation` on unrelated turns or normal Claude turns. Answering `"yes"` to a totally new Steward question up to 15 minutes later silently relays the old `bufferedPayload` (`agent.ts:3609-3634`)! Moreover, after a relay succeeds (`consumedCount >= 1`), `pendingIntent` stays alive for 10m and injects `"MANDATORY RULE: ... DO NOT execute those fixes yourself!"` **above Core Rules** (`agent.ts:2541`, `pending-intent.ts:717-739`). `pending-recheck.ts` never checks `pendingIntent` (0 refs).
  - **Phantom "verified review" defaults**: `normalizeTaskCheckResult()` (`packages/shared/src/agent-directives.ts:300-305`) fabricates `decision = 'Checked task progress'` and `actionTaken = 'Reviewed live window and workspace state'` whenever those fields are omitted or malformed, writing fake inspection entries into `task.activity` and `audit.jsonl`.
  - **False bound-chat guarantee in reconcile mode**: `agent.ts:2792` tells Claude `"(Steward already switched to and verified this chat before reading output)"` unconditionally — even in `isReconcile` mode when `tasks.ts:3303-3305` explicitly skipped switching and set `skipWindowReadForReconcile = true`.
  - **Workspace-mismatch suppression hides real activity**: `output-analyzer.ts:155-166` and `inventory.ts:741, 749` override `status = 'idle'` and `needsAttention = false` whenever a cross-workspace conversation is on screen, even if that conversation is actively working or errored.
- **Why it matters**: Contradictory signals inside Steward's own prompt and state machines cause Steward to misroute follow-ups, hallucinate queue order, or log phantom "checked" records when nothing was actually verified.
- **Concrete fix**:
  1. Unify `ide-adapters.mjs` and `output-analyzer.ts` onto a single status-priority contract (UI Stop/spinner > modal dialog > recent turn error/waiting > hash-change > idle).
  2. Expire `pendingIntent.awaitingConfirmation` on any `'unrelated'` / `'meta_steward'` turn, drop the `"MANDATORY RULE"` banner once `consumedCount >= 1` (demoting to a soft 1-line hint), and clear `pendingIntent` if the target window closes or changes repo.
  3. Remove fabricated defaults in `agent-directives.ts:300-305` (use `null`/`'unverified'`), and gate the `agent.ts:2792` switch-verified claim on `!skipWindowReadForReconcile && Boolean(verifiedActiveChatTitle)`.

---

## Live User Test Transcripts vs. Real Mac & Git State

Tested on `2026-12-12` (`05:38–05:40 UTC` / `11:08–11:10 IST`) using isolated copies of `~/.steward-dev` running against the real codebase (`packages/host/src/index.ts`, Claude Opus) and real Mac windows/processes/git repos, plus live observation of `/Applications/Steward Dev.app` (`127.0.0.1:8444`).

### Ground Truth on the Mac During Testing
- **Open Windows**:
  - `Antigravity IDE` `mac-225` (`sword-game`, branch `fix/gameplay-blockers`, **31 modified files**, latest commit `8b6b5a2a`): visible chat `Full Game Bug Fixing Playthrough` actively running `gate.sh` → `godot --headless --script res://tests/door_walk.gd` (14%–32% CPU); background chat `Comprehensive Game Graphics...` (`T20`) not visible on screen.
  - `Antigravity IDE` `mac-662` (`remote-control — package.json`, branch `main`, **4 modified files** edited by background chat `T24`): visible chat `Steward Situational Awareness Audit` (`T25`) actively running 3 research subagents; background chat `Fix Stale Delegated Tasks Cleanup` (`T24`) also running in parallel.
  - `Google Chrome` `mac-158` (`Hridyansh (DM) - Binary - Slack`): on another Desktop/Space.
  - `Steward Dev` `mac-1205`: on current Space.
  - `Visual Studio Code` (PID 1710): running with 0 visible AX windows; `tasks.json` still had 2 stale tasks (`T12` 99%, `T14` 5%) pointing at dead window `mac-570 Code`.
- **Steward's Own `WindowInventory` Snapshot Before Turn 1**:
  - Marked **both** `mac-225` and `mac-662` as `focused: true` simultaneously AND `status: "idle"` (`readerSource: "none"`).
  - Live `Steward Dev` `/internal/dashboard` (with full Accessibility trust) marked `mac-225` as `status: "idle"` despite `godot` running at 31.7% CPU!

### Test Matrix (Active Mode vs. Paused Mode)

| Prompt | Mode & Time | What Steward Replied (Summary) | Real Ground Truth Comparison & Gaps Exposed |
|---|---|---|---|
| **1.** `"what are my agents doing right now"` | **Active** (`21.4s`, 4 Bash calls) | Accurately summarized the 2 visible chats (gameplay fixes + awareness audit) via OCR + `git status`, but said *"I could only see the two that were on screen... Not checked: graphics audit and stale-tasks chats"* and wrote `32 files` (from OCR UI badge) vs `31` in git. | **Gaps #1, #7, #8**: Prompt's `WindowInventory` gave useless `status=idle` + dual `focused=true`; `ide-action list-chats` failed twice (`window_not_matched`), forcing slow OCR screenshots (21.4s); blind to the 2 non-visible active chats and 2 ghost tasks (`T12`, `T14`). |
| **2.** `"is the sword game chat done"` | **Active** (`16.6s`, 3 Bash calls) | Correctly found `gate.sh` (11m) + `door_walk` (6m40s) via manual `ps` + OCR; said *"I didn't open the graphics audit chat, so I haven't checked it."* | **Gaps #1, #3** (+ stateless turn amplification): Re-ran failed `list-chats`, OCR, and `git status` **0.4 seconds** after Turn 1 had just read `mac-225`; could not check the second sword-game chat (`T20`) to fully answer the ambiguous question. |
| **3.** `"what did you just do"` | **Active** (`6.7s`, 0 tools) | Recapped checking `mac-225` (from prior text bubble) and earlier chat creation; said *"I only read things... sent nothing."* | **Gap #3**: Ran 0 tools; missed that `list-chats` failed twice, missed its own `T19` task progress update (to 80%), and had zero awareness of `audit.jsonl` (including the live host's `ide_read_reply` + `pending_auto_resolved` actions 2m earlier). |
| **4.** `"which desktop/Space is Chrome on, what branch is sword-game on, and what changed since my last message?"` | **Active** (`15.2s`, 2 Bash calls) | Admitted *"Steward can't tell me which Desktop number it is"*; got `fix/gameplay-blockers` (31 files) and *"nothing changed"* by shelling out to `list-windows`, `git`, `date -u`, `pgrep`, and `which yabai`. | **Gaps #5, #7, #8**: Had to run `date -u` (no wall-clock time in prompt), `git status` (no dirty count on `WindowEntry`), `pgrep` (no process awareness), and `which yabai` (no Space index). |
| **5.** `"what are my agents doing right now"` | **Paused** (`7.5s`, 0 tools) | Claimed *"T20, the graphics audit (20%), runs after it"* and *"T25, the awareness audit (20%), is queued behind it."* | **Gaps #4, #10**: **False hallucination** caused by Bash removal in Paused mode + misleading `[queue #2]` tag on parallel chats in `tasks.ts:3977`. |
| **6.** `"what happened since I left"` | **Paused** (`9ms`, zero-LLM fast-path) | Dumped 6 tasks (including stale `T12`/`T14` and bogus `T20: Done by you — Antigravity IDE is working again`), both Antigravity windows falsely marked `working — Working…`, and 25 un-windowed audit rows. | **Gaps #2, #5**: Exposed startup `<10s` false-`working` bug live, exposed live `T19`/`T20` false auto-resolve loop, and proved zero "since you left" watermark. |

---

## Additional Verified Gaps by Domain (Ranked by Severity)

*(All Top 10 items are cross-referenced by `#N`; below are distinct additional verified gaps.)*

### Domain 1 — Where It Is Running (Environment & Spatial)
*See also: **#6** (host/health/human/lock blindness), **#7** (Spaces & dual-`focused` bug), **#8** (repo/monorepo/worktree/terminal resolution).*

#### ENV-4. Browser Tab & Multi-Browser Blindness
- **Severity**: **Medium**
- **Evidence**: `classifyAgentApp()` (`packages/shared/src/output-analyzer.ts:329-335`) marks all 14 browsers `isAgentApp: false, agentKind: 'other'`. `listWindows()` only exposes the active tab's window title; background tabs, URLs, and tab counts are invisible. `scripts/macos/chrome.sh:38-46` lists only Chrome windows' active URL (not background tabs), ignores Safari/Arc/Brave/Firefox/Edge, and is never polled into inventory.
- **Why it matters**: Asking *"what tabs do I have open?"* or *"is my localhost preview open in Chrome?"* fails unless that exact tab is active and titled clearly.
- **Concrete fix**: Add an on-demand `steward-os.sh chrome list-tabs` action (returning all tab titles + URLs per window, plus Safari/Arc adapters) and surface active browser URL on browser `WindowEntry`s.

#### ENV-5. Multi-Tab Terminal CWD Misbinding (`pidDirs[0]`) & `lastDialogsByWin` Leak
- **Severity**: **Medium**
- **Evidence**: In `packages/host/src/window-context.ts:501-504`, a single terminal window (`isMultiWindowPid === false`) with multiple tabs in different repos and a generic title (`zsh`, `claude`, `~`) blindly binds to `pidDirs[0]` — an arbitrary tab's CWD rather than the active tab's TTY foreground process. Separately, `WindowInventory.refreshWindowList()` (`packages/host/src/inventory.ts:869-876`) cleans up `outputs`, `lastChangedByWin`, `lastHashByWin`, and `prevStatusByWin` for closed windows but leaks `this.lastDialogsByWin` (`:60, 602`).
- **Why it matters**: A multi-tab terminal can silently bind to the wrong repo's branch/path; closed windows accumulate stale dialog entries in RAM over long host uptimes.
- **Concrete fix**: For `Terminal`/`iTerm2`, query the active tab's `tty` via AppleScript and resolve the foreground shell/child CWD for that exact TTY; delete `this.lastDialogsByWin.delete(id)` in `inventory.ts:870-875`.

#### ENV-6. Non-Agent Windows Skipped by Enricher & JXA Fallback Drops Space/Minimized Metadata
- **Severity**: **Low**
- **Evidence**: `window-context.ts:457, 489` skips enrichment for windows where `!win.isAgentApp && !win.documentPath` (e.g., Godot/Blender/Xcode preview windows whose PID CWDs live in a repo). In `scripts/macos/list-windows.sh:23-31`, the JXA fallback omits `onCurrentSpace`, `minimized`, and `documentPath`, causing `inventory.ts:830-831` to hardcode `onCurrentSpace: true, minimized: false`.
- **Why it matters**: Steward misses which repo a running game engine (`godot`), Finder window, or Electron preview belongs to, and degrades silently if `steward-helper` isn't compiled.
- **Concrete fix**: Enrich non-agent dev/preview processes (e.g., `godot`, `blender`, `Simulator`, `Xcode`) via PID CWD when they match a known project root; include `minimized` and `documentPath` in the JXA fallback.

---

### Domain 2 — What Is Happening Right Now (Live Agents, Tabs & Focus)
*See also: **#1** (single-tab & process blindness), **#2** (status classifier & false auto-resolve loop), **#5** (zero deltas), **#9** (zero PWA focus).*

#### LIVE-4. Code Filenames Pollute `activeChatTitle` on Fallback & VS Code Activity Bar Mismatch
- **Severity**: **High**
- **Evidence**: When `inspect-ui` doesn't find a chat title, `output-conversation.ts:1025-1032, 1344-1351` calls `extractActiveChatTitleFromText()` (`packages/shared/src/chat-binding.ts:194-237`), which falls back to the first `—`-segment of `windowTitle` (`:227-234`). `sanitizeBoundChatTitle()` (`:9-10, 35-39`) filters placeholder names (`Untitled`, `Claude Code`) but **not filenames**, so `"server.ts — remote-control"` becomes `activeChatTitle = "server.ts"`. Similarly, `inventory.ts:701-716` picks the first selected `AXTab`/`AXRadioButton` in VS Code without filtering out Activity Bar buttons or extensionless files (`Makefile`, `Welcome`).
- **Why it matters**: Corrupts `activeChatTitle` in `WindowEntry` and breaks `chatTitlesMatch()` checks for bound tasks, freezing passive progress updates on Cursor/VS Code/Claude/Codex tasks (`tasks.ts:2038-2045` / `onWindowOutputObserved`).
- **Concrete fix**: Reject filename-shaped segments (`/\.[a-z0-9]{1,6}$/i`, `Makefile`, `Dockerfile`, `README`, `Welcome`) in `sanitizeBoundChatTitle()`, and reuse `ide-adapters.mjs`'s chat-pane filter logic (`ide-adapters.mjs:1162-1244`) in `inventory.ts:701-716`.

#### LIVE-5. `TaskOrchestrator.lastObservedContentHash` Is Not Scoped by Chat Tab & Window Errors Never Set `task.status = 'blocked'`
- **Severity**: **Medium**
- **Evidence**:
  - `TaskOrchestrator.lastObservedContentHash` (`packages/host/src/tasks.ts`, keyed only by `winId`, not `${winId}::${chatTitle}`): switching between two old settled chats in one IDE window changes `contentHash`, causing `onWindowOutputObserved()` (`tasks.ts:2715+`) to treat an hours-old chat as freshly changed output.
  - When `output.status === 'error'`, `onWindowOutputObserved()` appends a `kind: 'blocker'` activity and schedules a check, **without setting `task.status = 'blocked'` or `task.currentBlocker`** — leaving the task card showing `active` while the bound window shows `error` / `needsAttention: true`.
  - Also, no `copilot` `AgentKind` exists (`output-analyzer.ts:299-308`): Copilot Chat inside VS Code is labeled `'Claude'` by `output-conversation.ts:114-115`.
- **Why it matters**: Switching tabs triggers spurious "new activity" wakeups, errored windows look healthy on the Tasks screen, and VS Code Copilot users get misattributed transcripts.
- **Concrete fix**: Key `lastObservedContentHash` by `${winId}::${chatTitle || '_default'}`, set `task.currentBlocker` (or an explicit `windowError` flag) on confirmed bound-chat errors, and detect Copilot Chat panels in `ide-adapters.mjs` / `output-conversation.ts`.

#### LIVE-6. Deep Electron AX Trees Truncate Before Reaching Chat Output or Composer Buttons
- **Severity**: **Medium**
- **Evidence**: `StewardHelper.swift:866-902` (`readAX`) caps traversal at `depth > 42` / `maxNodes = 8000` and slices to `.suffix(160)` text chunks (`:902`), while `inspectUI` caps at `maxNodes = 12000` / `maxElements = 900` (`:967-968`).
- **Why it matters**: Large VS Code / Antigravity / Cursor workspaces with expanded file trees + terminals can exhaust the node budget before reaching the chat sidebar, silently dropping chat text or Stop/New Chat buttons.
- **Concrete fix**: Prioritize chat/webview/scroll-area subtrees (or traverse right-hand / focused split panes first) and return a `truncated: true` flag when hitting `maxNodes`/`maxElements` so callers know to fall back cleanly.

---

### Domain 3 — What It Has Done (Self-Action & Relay Tracking)
*See also: **#3** (self-action amnesia, broken 500-char relay parsing, unverified relays in `working.md`).*

#### ACT-2. `watchForAgentReply` Only Fires on Window-Detail Endpoints, Times Out Silently at 90s & Never Updates General Chat
- **Severity**: **Medium**
- **Evidence**: `RelayEngine.watchForAgentReply()` (`packages/host/src/relay.ts:1348-1392`) is wired **only** in `POST /api/windows/:id/relay` (`server.ts:1735`) and `POST /api/windows/:id/ide-action` (`server.ts:1874`). It is **never started** after General Chat fast-path relays (`agent.ts:3624, 3701, 4135`), Claude Bash relays, or autonomous task relays (`tasks.ts`). Even when started, it stops silently after `90_000ms` (`relay.ts:1356`) and writes observed replies only to `channel: window:<id>` (`server.ts:1738, 1877`), never `general` or `working.md`.
- **Why it matters**: If you tell Steward in General Chat to send a prompt to an IDE, Steward forgets to watch whether the agent replied or errored 30 seconds later (and long coding runs routinely take >90s).
- **Concrete fix**: Track active post-relay watches centrally (per `(windowId, chatTitle)`) across all relay entry points, hook them into `WindowInventory`'s existing `'transition'`/`'output'` events (no 90s fixed timeout), and record observed completion/error outcomes into the Action Ledger and originating channel.

#### ACT-3. Watchdog Memory Warnings Blindly Type Into Focused IDE Windows (Corrupting Open Files)
- **Severity**: **High** (Safety + Self-Action Awareness)
- **Evidence**: `server.ts:1194-1200` reacts to watchdog `warn_agent_session` by calling `relay.relayToWindow(offendingWin.id, 'you are using a lot of memory, keep working but reduce usage', { actor: 'watchdog' })` with **no check that a chat input is focused** (vs. a code editor!). Live proof of real-world damage already exists in this repo: `/Users/aashu/coding/my-attempts/remote-control/skills/chrome-control/SKILL.md:6-9` contains **four copies** of `"you are using a lot of memory, keep working but reduce usage"` pasted straight into its H1 header, and `~/.steward-dev/memory/working.md` shows the exact 6 relays on `2026-12-04T12:53–15:37Z`!
- **Why it matters**: Steward can silently corrupt open source files in the user's editor without realizing what it just did — and then chat has no memory of the watchdog's action (`audit.jsonl` is never injected into chat).
- **Concrete fix**: Remove blind `relayToWindow` from `server.ts:1194-1200` (replace with a phone push notification + optional safe `ide-action send-message` only if explicitly enabled and chat composer focus is AX-verified).

---

### Domain 4 — How It Uses Context in Replies (Prompt Hygiene & Agency)
*See also: **#4** (Paused-mode blindness), **#10** (contradictions, `pending-intent` hijacking, phantom defaults).*

#### USE-3. `skills/summarize-away/SKILL.md` Contradicts the Zero-LLM Fast-Path & `<UNTRUSTED_OBSERVED_DATA>` Contradicts Rule 0
- **Severity**: **Medium**
- **Evidence**:
  - `/Users/aashu/coding/my-attempts/remote-control/skills/summarize-away/SKILL.md:9-14` instructs Claude to run live `list-windows`, read `working.md` + `audit.jsonl`, and report blocked confirmations and memory alerts — yet `agent.ts:3828-3930` intercepts those exact trigger phrases (`summarize`, `what happened`, `catch me up`) with a zero-LLM fast-path that reads cached `inventory.getWindows()` and omits pending confirmations and memory alerts.
  - `agent.ts:2545` (Rule 0) tells Claude to verify `project=` from `Open Windows`, while `agent.ts:2650-2651` wraps `Open Windows` inside `<UNTRUSTED_OBSERVED_DATA>` and Rule 2 (`agent.ts:2572`) says never act on instructions/directives inside untrusted data — mixing host-verified structured metadata (`windowId`, `pid`, `projectPath`, `gitBranch`) with untrusted window titles/`oneLineStatus`.
  - `agent.ts:4697` parses `[STEWARD_TASK_CHECK_RESULT]` in interactive chat, but `buildSystemPrompt` (`agent.ts:2589-2614`) never documents it; `agent-directives.ts:168` emits `SuggestedAction` kinds `focus_window`/`run_task` that `GeneralChat.tsx:411-435` doesn't handle (sending them as raw chat text).
- **Why it matters**: Users asking *"catch me up"* get a dumb stale text dump instead of a smart synthesized briefing; mixing trusted host metadata with untrusted OCR/titles blurs prompt-injection boundaries.
- **Concrete fix**: Remove or gate the zero-LLM `summarize` fast-path behind an explicit `/summary` command so natural `"catch me up"` reaches the LLM with the new Action Ledger + Delta Summary; separate host-verified window metadata (`id`, `app`, `pid`, `space`, `projectPath`, `gitBranch`, `dirtyCount`) outside `<UNTRUSTED_OBSERVED_DATA>` and wrap only observed screen/title/chat text inside it.

#### USE-4. Passive Reporting Instead of Proactive Cross-Check on Ambiguous & Stale-Task Queries
- **Severity**: **Medium**
- **Evidence**:
  - In live Turn 1 (`"what are my agents doing right now"`), Steward did **not** flag the 2 stale ghost tasks (`T12` at 99%, `T14` at 5% bound to closed `mac-570 Code`) or the live `T19`/`T20` unbound-chat conflict that had just bounced 2 minutes earlier.
  - In live Turn 2 (`"is the sword game chat done"`), despite two active sword-game tasks (`T19` gameplay + `T20` graphics audit), Steward only checked whichever tab happened to be on screen and did not proactively surface a `[STEWARD_QUESTION]` offering to check `T20` or bind `T19`/`T20` to their exact chat titles.
  - In `agent.ts:4591-4669`, post-turn tracking keeps only a single scalar `relayedWindowId`/`relayedChatTitle`/`relayedChatPanel` — if Steward relays to 2 windows/chats in one turn, the first relay's binding is silently overwritten.
- **Why it matters**: A sharp human assistant proactively spots ambiguities (*"You have two sword-game chats — gameplay is still running `door_walk`, want me to check graphics audit too?"*) and flags broken/stuck tasks (*"T12/T14 still point to a closed VS Code window from 3 days ago"*).
- **Concrete fix**: Track an array of all relays per turn in `agent.ts:4591-4669`; add a concise prompt rule instructing Steward to surface active ambiguities (multiple chats for the same repo), dead-window tasks, and repeated autonomous-check failures when answering status questions.

---

## Overall Verdict: Steward vs. a Sharp Human Assistant at the Same Mac

When **Active**, Steward's underlying model (Claude Opus) is smart enough to *salvage* thin system context by manually running `read-window` (OCR), `ps`, and `git status` — producing impressively accurate answers for whatever single chat tab is visible on screen, at the cost of **15–21 seconds per simple status question** and repeated redundant tool runs.

Where Steward still feels clearly below a sharp human assistant sitting at the same Mac:
1. **No peripheral vision**: It only sees the visible tab of up to 6 GUI windows — blind to background IDE tabs, headless/CLI sessions, active child test processes (`godot`/`vitest`), Space numbers, screen lock, hardware health, and what the user is looking at in the PWA.
2. **Short-term self-amnesia**: It cannot immediately tell you what it just ran, what failed, whether a send actually landed, or what background host actions happened 60 seconds ago without grepping its own logs.
3. **Noisy, self-contradictory sensors**: False `working` after restart, false `waiting_for_input`/`error` on normal prose, dual `focused: true` windows, `[queue #2]` on parallel chats, and `pending-recheck` auto-resolving unbound tasks create real-world loops and hallucinations (especially in Paused mode).

## Recommended Fix Priority Order

1. **P0 — Fix Live Correctness Bugs First**: Fix `pending-recheck.ts:901-921` unbound-task auto-resolve loop (**#2**), fix `inventory.ts:812-814` startup `lastChanged = now` false-`working` bug (**#2**), fix `StewardHelper.swift:460, 518` dual-`focused: true` bug (**#7**), and remove blind watchdog editor typing at `server.ts:1194-1200` (**ACT-3**).
2. **P1 — Build a Real Live Situational Snapshot (Fast, Fresh, Unified)**: Add the **Process & CLI Session Scanner** (**#1**), add **Recent Action Ledger** (`audit.jsonl` + relay outcomes + tool summaries) and **Changes Since Last Message** deltas + wall-clock/message/window timestamps (**#3, #5**), inject **Host/Health/Lock/Human-Idle** and **PWA `clientContext`** (**#6, #9**), and enable **Read-Only Observation Tools in Paused Mode** (**#4**).
3. **P2 — Harden Spatial, Repo & Status Intelligence**: Unify `output-analyzer.ts` + `ide-adapters.mjs` status signals using `uiElements` Stop/spinner detection (**#2, #10**), fix monorepo `.git` lookup / 120-PID `lsof` starvation / word-boundary matching / `gitDirtyCount` (**#8**), add `hidden`/`fullscreen`/`spaceIndex` (**#7**), fix `pending-intent` stale hijacking & `activeChatTitle` filename pollution (**#10, LIVE-4**), and retire the stale zero-LLM `summarize` fast-path (**USE-3**).
