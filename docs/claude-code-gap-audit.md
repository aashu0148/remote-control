# Steward vs. Claude Code — Strict Proof-Based Gap Analysis

> **Scope**: Audit of Steward's chat and agent experience against Claude Code (and best-in-class agent apps).  
> **Method**: Direct source inspection across `packages/host`, `packages/pwa`, `packages/shared`, `scripts/`, and `skills/`. Every finding was stress-tested against the codebase for counter-evidence before inclusion; claims without `file:line` proof were dropped. Report only — no code modified.

---

## Executive Summary

Steward already has strong foundations that many mobile wrappers lack: incremental `stream-json` parsing with partial deltas, non-destructive stdin steering, `.inflight.json` restart recovery, repo/app/chat-tab verification guards before IDE relays, and a genuinely mobile-first PWA shell.

However, **four structural gaps keep Steward well below Claude Code's reliability, intelligence, and responsiveness**:
1. **Stateless turns**: Normal chat messages discard Claude's `session_id` and cold-spawn a fresh `claude --print` process with 12 truncated text replies instead of persistent `--resume` sessions, cacheable prefixes, or compaction.
2. **No true background subagent runtime**: Delegated tasks are periodic polling check-ins around external GUI windows whose Claude runs cannot be stopped, steered, or streamed, lack git-worktree isolation, and never return results into General Chat.
3. **Broken permission & safety loop**: All-or-nothing `--dangerously-skip-permissions` paired with a Bash-only `PreToolUse` hook whose block signal is ignored by the host, bypassed by `Write`/`Edit` and live Pause, and disabled globally whenever a user approves a false-positive prompt regex.
4. **Concurrency & lifecycle bugs**: Bypassed chat queues clobber active channel handles, a dead-code `SIGKILL` check leaks hung subprocesses, a scheduler re-entrancy bug double/triple-fires cron jobs, and file-edit tool traces strip the actual diffs.

### Severity Distribution (35 Verified Gaps)
- **Critical**: 7 (Top 10 #1–#7)
- **High**: 14 (Top 10 #8–#10 + 11 domain items)
- **Medium**: 13
- **Low**: 1

---

## Top 10 Most Serious Issues (Ranked by Severity & User Impact)

### #1. Stateless Cold Claude Spawns Every Turn, Destructive 12-Turn Truncation & No Multi-Chat / Compaction
- **Severity**: **Critical** · **Area**: Context Handling & Sessions
- **What Claude Code does**: Persists a `session_id` per conversation (`--resume`), preserving full tool outputs, file reads, reasoning, and Anthropic prompt-cache continuity across turns; compacts long chats automatically or via `/compact`; supports `/clear` and multiple named sessions.
- **What Steward does today**:
  - Every normal turn spawns a brand-new stateless `claude --print` process without `--resume` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:4569-4572`). Although `ClaudeStreamTracker` captures `session_id` (`agent.ts:708-710`) and `invokeClaudeCli` returns it (`agent.ts:3323`), `runClaudeTurnInternal` discards `cliOut.sessionId` on normal completion (`agent.ts:4574-4891`) — `--resume` is used **only** for interrupted-run crash recovery (`agent.ts:4543-4550`).
  - Context is reconstructed on every turn by injecting only the **last 12 messages**, hard-sliced to **1,200 chars** (last 4) and **600 chars** (earlier 8) inside `--append-system-prompt` (`agent.ts:2487-2502`). All prior tool outputs, command results, file contents, and long replies disappear after 1 turn.
  - Channel history is hard-capped at 120 messages on disk (`agent.ts:1994, 2014, 2072-2074`) and 80 returned by `GET /api/chat` (`agent.ts:2025-2027`). There is only one monolithic `general` chat and zero `/clear`, `/compact`, or multi-session endpoints (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/server.ts:2366-2528`).
- **Why it matters**: Steward suffers severe amnesia on multi-turn tasks, repeatedly re-reads the same files and windows, wastes tokens/latency cold-starting every message, and gives users no way to start a clean topic or compact a bloated thread.
- **Suggested fix**: Persist `{ sessionId, model, updatedAt, turnCount }` per channel/session and pass `--resume <sessionId>` on consecutive turns (falling back cleanly to summary injection if expired). Add `POST /api/chat/compact` (rolling LLM summary) and multi-session General Chat (`New Chat`, session picker bottom sheet, `/clear`).

### #2. No True Background Subagent Runtime — and Autonomous Task Checks Cannot Be Stopped, Steered, or Streamed (Plus Zombie Relay Bug)
- **Severity**: **Critical** · **Area**: Background Agents / Subagents
- **What Claude Code does**: Spawns independent background subagents (`Agent` with `run_in_background`) that run continuous multi-step loops with live tool progress, per-agent stop (`TaskStop`), steering (`SendMessage`), and clean shutdown.
- **What Steward does today**:
  - Delegated `AgentTask` items (`/Users/aashu/coding/my-attempts/remote-control/packages/shared/src/types.ts:619-654`) are polling supervisors (default 10m interval, `tasks.ts:642`) that run one-shot stateless `claude --print` check-ins via `runAutonomousTaskCheck` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:2656-2814`) to inspect/nudge GUI windows.
  - `runAutonomousTaskCheck` invokes `this.invokeClaudeCli(userPrompt, systemPrompt, 1, false, { includePartialMessages: false })` (`agent.ts:2794-2796`) with **no `AbortSignal`**, **no `onUpdate`** (zero `chat_progress` streaming — UI only shows static `Checking…`, `TaskDetailView.tsx:84`), **no `allowStreamInput`/`onSteerReady`**, and **no `activeRunPromises`/`activeShutdownHooks` registration**. There is no `POST /api/tasks/:id/cancel` endpoint (`server.ts:2589-2790`).
  - **Zombie relay bug**: `pauseTask` (`tasks.ts:954-971`), `completeTask` (`tasks.ts:992-1033`), and `deleteTask` (`tasks.ts:1070-1086`) do not abort an in-flight `runCheck`. When `await this.callbacks.executeTaskCheck(...)` (`tasks.ts:2644`) resolves, `runCheck` never re-checks whether the task was paused/deleted — it still executes `relay.relayToWindow` (`tasks.ts:2661-2764`), mutates task state, and posts chat messages (`tasks.ts:3019`).
- **Why it matters**: Users cannot launch real parallel headless background workers from chat, cannot see what a background task check is doing for up to 30 minutes (`maxRunMs`), cannot stop a runaway check, and can have unwanted IDE prompts sent *after* pausing or deleting a task.
- **Suggested fix**: Introduce a tracked `BackgroundAgentRun` harness (or `mode: 'supervisor' | 'worker'` on `AgentTask`) sharing `activeRuns`, `activeAbortControllers`, `activeSteerControllers`, and `activeShutdownHooks`; expose `POST /api/tasks/:id/cancel`; abort in-flight checks inside `pauseTask`/`completeTask`/`deleteTask` and re-verify task state before any relay or state mutation.

### #3. All-or-Nothing Permissions, Dead-End Mid-Turn Tool Guard, and Major Safety Bypasses (`Write`/`Edit`, Live Pause, Blanket Bypass)
- **Severity**: **Critical** · **Area**: Tools, Permissions & Security
- **What Claude Code does**: Enforces granular per-tool permissions (`Allow once` / `Allow for session` / `Deny`) across all tools (`Bash`, `Write`, `Edit`, `WebFetch`, MCP), supports read-only Plan mode, and enforces OS-level sandboxing.
- **What Steward does today**:
  - Defaults `claude.skipPermissions: true` (`types.ts:766`) and passes `--dangerously-skip-permissions` whenever `active` (`agent.ts:2932-2933`). Setting `skipPermissions: false` breaks headless `--print` turns because no `--permission-prompt-tool` is wired (`agent.ts:2901-2936`).
  - **Dead-end mid-turn blocks**: When `/Users/aashu/coding/my-attempts/remote-control/scripts/steward-tool-guard.mjs:741-744` blocks a risky Bash command mid-turn, it writes `BLOCKED_REQUIRES_PHONE_CONFIRMATION` to stderr and exits 2 — **nothing in `packages/host/src/` reads or converts this into a `ConfirmationRequest`**. No phone approval card appears.
  - **Blanket guard disable on prompt approval**: Pre-turn `assessActionRisk` (`agent.ts:3491-3539`, `packages/shared/src/security.ts:14-15`) runs regexes on raw user prose (falsely flagging prompts containing `"slack"`, `"mail"`, `"shutdown"`, `"reboot"`). Tapping Approve runs the entire turn with `skipRiskCheck: true` → `skipToolGuard: true` → `STEWARD_SKIP_TOOL_GUARD=1` (`agent.ts:2948, 3501, 4571`; `steward-tool-guard.mjs:720-722`), disabling the tool guard for **every** tool call in that turn.
  - **`Write`/`Edit`/`MultiEdit` completely unguarded**: Despite the comment at `steward-tool-guard.mjs:4`, `agent.ts:2895` registers `PreToolUse` with `matcher: 'Bash'` ONLY and `steward-tool-guard.mjs:738` checks `toolName === 'Bash'` ONLY. Claude (or prompt-injected screen text) can overwrite `~/.ssh/authorized_keys`, `~/.zshrc`, or `~/.steward/config.json` via `Write`/`Edit` with zero check.
  - **Additional bypasses**: `steward-tool-guard.mjs` ignores `python3 -c`/`node -e`/`ruby -e` (`lines 521-542`), shell redirections `>`/`>>` (`lines 321-331`), relative-path deletions like `cd ~ && rm -r Desktop` (`line 668`), and `git clean -fdx` / `git push origin +main` / `chmod -R 777`; `scripts/lib/fast-flows.mjs:1078-1083` uses a weaker 4-regex filter for `recipe save` than `assessSkillRisk`, letting saved recipes execute opaque to the guard.
  - **Live-Pause bypass**: `POST /api/control/pause` (`server.ts:1537-1547`) neither aborts running Claude processes nor is checked by `steward-tool-guard.mjs` or `/Users/aashu/coding/my-attempts/remote-control/scripts/steward-os.sh:58-85` — an in-flight turn keeps mutating the Mac after the user taps Pause.
- **Why it matters**: Users lack interactive per-tool approval from their phone, innocent prompts trigger false confirmation gates that then strip all safety hooks for the turn, prompt injection can trivially bypass Bash-only checks via `Write`/`Edit`, and the Pause safety switch cannot stop an already-running turn.
- **Suggested fix**: Bridge mid-turn tool blocks (via `--permission-prompt-tool` MCP or loopback `POST /internal/tool-approval`) to interactive phone `Allow once / Session / Deny` cards scoped to the specific command/path; expand `PreToolUse` matcher to `Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch` with `isInsideRoots` enforcement; check `.control-runtime.json` in `steward-tool-guard.mjs` and `steward-os.sh` (and abort active runs on Pause); add a mobile `Plan / Ask / Auto` mode selector.

### #4. Concurrency State Clobbering: Scheduler, Confirmations, and Sync `POST /api/chat` Bypass `ChatQueueManager`
- **Severity**: **Critical** · **Area**: Reliability & Queueing
- **What Claude Code does**: Serializes all turns targeting a session through a single mailbox/queue so concurrent triggers cannot overwrite active run handles.
- **What Steward does today**:
  - `StewardScheduler` (`server.ts:427-452`) calls `agent.handleRequest(item.prompt, { channel: 'general' })` directly without `chatQueue`.
  - Confirmation `onApprove` (`agent.ts:3500-3518`) calls `this.handleRequest(trimmed, { ...options, skipRiskCheck: true })` directly on `channel` without `chatQueue`.
  - Sync `POST /api/chat` (`!runAsync`, `server.ts:2496-2528`) calls `executeChatItem` directly without checking `chatQueue.isRunning(ch)`.
  - Because `StewardAgent` keys `activeRuns`, `activeAbortControllers`, `activeRunPromises`, `activeInFlightRuns`, `activeShutdownHooks`, and `activeSteerControllers` purely by `channel` (`agent.ts:1417-1440`), concurrent runs overwrite each other's handles — and when the first finishes, `finalizeRun` (`agent.ts:4494-4499`) deletes the **still-running second turn's** abort controller, steer controller, shutdown hook, and `.inflight.json`.
- **Why it matters**: A scheduled reminder firing or a confirmation being approved while the user is chatting makes the active turn unstoppable, unsteerable, invisible in UI, and unrecoverable on restart.
- **Suggested fix**: Route every channel turn (sync `POST /api/chat`, `StewardScheduler`, confirmation `onApprove`) through `ChatQueueManager`, and guard all `StewardAgent` map deletions by `runId`.

### #5. Dead-Code `SIGKILL` Escalation & Missing Process-Group Cleanup Leak Hung Subprocesses
- **Severity**: **Critical** · **Area**: Reliability & Process Management
- **What Claude Code does**: Terminates timed-out/aborted turns reliably by escalating `SIGTERM` → `SIGKILL` across the entire child process group (`-pid`).
- **What Steward does today**:
  - In `terminateChild()` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:3140-3157`), line `3142` calls `child.kill('SIGTERM')`, and line `3150` schedules `if (!child.killed) child.kill('SIGKILL')` after 3s. In Node.js, `child.kill('SIGTERM')` **synchronously sets `child.killed = true`** even when the child traps/ignores `SIGTERM` (`exitCode === null && signalCode === null` — empirically verified via `node -e`). Thus `SIGKILL` is **dead code and never fires**.
  - `spawn()` (`agent.ts:2983-2987`) does not set `detached: true`, and `terminateChild` only signals `child.pid`, never `-child.pid`, leaving hung Bash grandchild processes (builds, tests, `osascript`) alive as orphans.
  - `prepareForShutdown()` (`agent.ts:1624-1633`) waits only `400ms` after abort while `forceKillTimer` is `3000ms` and `.unref()`ed (`agent.ts:3154-3155`), letting the host exit before killing stubborn children.
- **Why it matters**: Pressing Stop or hitting a timeout can leave runaway Claude or Bash processes consuming CPU/RAM or continuing side effects in the background on the Mac.
- **Suggested fix**: Spawn with `detached: true` on POSIX, replace `if (!child.killed)` with `if (child.exitCode === null && child.signalCode === null)`, signal `-child.pid` (`SIGTERM` → `SIGKILL`), and await child exit (up to 3s) in `prepareForShutdown()`.

### #6. File Edits (`Edit` / `MultiEdit` / `Write`) Strip All Diff Payloads, and There Is No File Checkpointing or `/rewind`
- **Severity**: **Critical** · **Area**: Chat UX & Safety / Undo
- **What Claude Code does**: Renders line-by-line colored unified diffs for every `Edit`/`Write` and automatically checkpoints edited files per turn so `/rewind` (Esc+Esc) can cleanly restore code, conversation, or both.
- **What Steward does today**:
  - `summarizeToolCall()` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/agent.ts:374-383`) sets `detail: filePath.slice(0, MAX_TOOL_DETAIL_CHARS)` for `Read`, `Edit`, `MultiEdit`, and `Write` — **discarding `old_string`, `new_string`, `edits`, and `content` completely**. Tapping an edit step in `TraceDetailSheet` (`/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/ChatTraceView.tsx:365-465`) shows only the filename.
  - Zero file checkpointing or undo exists for user repos. `POST /api/evolution/rollback` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/evolution.ts:408-428`) runs `git reset --hard HEAD~1` only inside `$STEWARD_HOME` (skills/memory), never user codebases, and `InterruptedRunCheckpoint` (`agent.ts:111-126`) only resumes crashed runs.
- **Why it matters**: A user approving or reviewing coding work from a phone is flying blind — they cannot see what lines Steward changed and have no one-tap Undo/Rewind if an edit breaks their repo.
- **Suggested fix**: Preserve structured diff hunks (`old_string`/`new_string` or unified diff) on `ChatTraceItem` and render a mobile diff viewer in `TraceDetailSheet`; capture a lightweight git snapshot (`git stash create` / shadow tree) per mutating turn so users can preview and rewind repo changes from a bottom sheet.

### #7. Cron Scheduler Re-Entrancy Bug Double/Triple-Fires Long-Running Scheduled Jobs
- **Severity**: **Critical** · **Area**: Scheduling & Reliability
- **What Claude Code / reliable schedulers do**: Mark cron slots consumed and hold per-job in-flight locks **before** starting async agent execution so a job runs at most once per trigger.
- **What Steward does today**:
  - `server.ts:3250` runs `scheduler.start(20_000)` (`setInterval(() => { void this.tick(); }, 20_000)` in `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/scheduler.ts:281-286`).
  - `StewardScheduler.tick()` (`scheduler.ts:221-279`) has **no re-entrancy or per-item in-flight guard**, serially `await`s `this.onTrigger(item)` at line `265` (a full Claude CLI turn in `server.ts:428`, routinely >20s), and **only updates `this.lastMinuteKey = minuteKey` at line `274` AFTER the loop finishes**.
  - Any cron job taking >20s re-matches `matchesCronExpression` at `t+20s` and `t+40s` within the same minute, firing **2–3 concurrent duplicate runs** per trigger.
- **Why it matters**: Every non-trivial cron schedule spams General Chat and push notifications 2–3× per trigger and risks double-executing actions (which then also collide on `general` via Gap #4).
- **Suggested fix**: Record `lastMinuteKey` (or per-item `lastFiredMinuteKey`) and disable `once` items **before** firing `onTrigger`, guard each schedule ID in an `inFlightIds` Set, and dispatch `onTrigger` asynchronously instead of blocking `tick()`.

### #8. Zero Workspace / Git-Worktree Isolation, Hardcoded `cwd: repoRoot`, and No Host-Wide OS Focus Mutex
- **Severity**: **High** · **Area**: Isolation & Parallelism
- **What Claude Code does**: Runs in the target workspace directory (discovering project `CLAUDE.md`/`.claude/`), supports `isolation: "worktree"` for parallel workers, and locks shared host resources globally.
- **What Steward does today**:
  - `invokeClaudeCli` (`agent.ts:2983-2987`) hardcodes `cwd: this.paths.repoRoot` (Steward's own repo) for **every** chat turn and task check, ignoring `task.projectPath` and never adding `projectPath` to `--add-dir` (`agent.ts:2915-2925`). Target repos' `CLAUDE.md`, `.claude/rules/`, and `.claude/commands/` are never loaded.
  - Zero `git worktree` isolation exists (`AgentTask` at `types.ts:619-654` has no `worktreePath`/`branch`/`isolation`), so parallel chat + background tasks working on the same repo can clobber uncommitted files and branches.
  - `TaskOrchestrator.relayChain` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/tasks.ts:241, 2217-2224`) only serializes `TaskOrchestrator`'s own relays. `RelayEngine` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/relay.ts:332, 476, 793, 830, 1167`) has **no host-wide mutex**, so `POST /api/windows/:id/relay` (`server.ts:1679`), `ide-action` (`server.ts:1825`), agent fast-paths (`agent.ts:3618, 3695, 4129`), watchdog (`server.ts:1194`), and Bash-invoked `steward-os.sh` steal macOS focus and clipboard from concurrent tasks.
- **Why it matters**: Working on other repos loses project instructions; parallel workers corrupt shared repos; concurrent GUI relays collide on macOS focus/clipboard.
- **Suggested fix**: Set `cwd` to `task.worktreePath ?? task.projectPath ?? this.paths.repoRoot`, add opt-in `git worktree` isolation per worker task, and enforce a host-wide OS-focus/clipboard lock inside `RelayEngine` + `steward-os.sh`.

### #9. Background Task Results, Blockers, and Questions Never Return into General Chat
- **Severity**: **High** · **Area**: Background Agents → Main Chat Integration
- **What Claude Code does**: Automatically delivers background agent completions, failures, and questions back into the parent/main conversation so the main agent synthesizes results and keeps one coherent thread.
- **What Steward does today**:
  - Despite the comment at `/Users/aashu/coding/my-attempts/remote-control/packages/host/src/tasks.ts:2969` (`// Notify user & post to General Chat on meaningful updates`), `runCheck` posts exclusively to `channel: \`task:${task.id}\`` (`tasks.ts:2997`, plus `tasks.ts:2340, 2584`). `server.ts:486-489` and `App.tsx:348-359` store it only in `messagesByChannel['task:<id>']`.
  - Mirroring is strictly one-way (`general` → `task:<id>` at `server.ts:2296-2308`, never `task:<id>` → `general`).
  - General Chat's system prompt only gets `tasks.buildSystemPromptSummary` (`tasks.ts:3172-3219`), which includes active tasks plus the **last 4** completed/failed tasks (`tasks.ts:3178`) with a **120-char `lastSummary`** (`tasks.ts:3203`). Full task findings, outputs, screenshots, and media attachments never enter General Chat.
- **Why it matters**: Users staying in General Chat miss finished or blocked background work once the transient toast fades, and the main Steward agent cannot answer follow-up questions about what a background task actually found or produced.
- **Suggested fix**: Mirror terminal (`completed`, `failed`) and attention (`blocked`, `waiting_user`) task updates back into `general` (or `task.parentChannel`) as structured result cards with deep-links and interactive prompts, and store a richer `finalResult` field injected into the main agent's context.

### #10. Broken Cross-Session Memory Loop: `context.md` Is Write-Orphaned & Invisible, Memory Is Read-Only, Pruning Is Delayed, and `projects.md` Dedup Collides
- **Severity**: **High** · **Area**: Memory
- **What Claude Code does**: Actively saves, updates, deduplicates, and prunes typed long-term memories (preferences, corrections, project facts) across sessions and exposes `/memory` for direct user inspection and editing.
- **What Steward does today**:
  - **Write-orphaned long-term memory**: `AuditAndJournalStore.appendContextMemory()` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/audit.ts:190-204`) has **zero callers** in the entire codebase (verified via grep), and `buildSystemPrompt`/`agent-directives.ts` give Claude no directive or command to write durable user preferences or corrections to `memory/context.md`.
  - **Invisible & unpruned**: `SelfEvolutionEngine.readMemoryFiles()` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/evolution.ts:134-140`) returns only `{ working, projects }`, omitting `context.md` from `GET /api/evolution` (`server.ts:2892-2899`) and `SystemPanel.tsx:1050-1081`. `evolution.ts:689-695` never prunes or deduplicates `context.md`.
  - **No user edit/delete**: Zero `PUT`/`PATCH`/`DELETE` memory APIs exist (`server.ts:2892-2924`); `SystemPanel.tsx:1050-1081` renders read-only `<pre>` blocks.
  - **Pruning cadence & blind tail slicing**: `working.md` claims "auto-pruned after 24 hours" (`config.ts:108`), yet `pruneWorkingMemory()` (`evolution.ts:280-304`) runs only during 3-day evolution reviews (`types.ts:797`), with zero dedup as `agent.ts:4874` appends every turn; `agent.ts:2630, 2633, 2639` blindly `.slice(-2000/-2500)` mid-line.
  - **Dedup collision bug**: `pruneProjectsMemory()` (`evolution.ts:322, 336`) deduplicates by folder basename `projName` rather than normalized path (unlike `audit.ts:162`), silently deleting one repo if two projects share a folder name (e.g., two worktrees or `~/work/api` and `~/personal/api`).
- **Why it matters**: Steward cannot reliably remember user preferences or workflow corrections across sessions, users cannot fix wrong memories from their phone, and multi-worktree repos silently lose project entries on review.
- **Suggested fix**: Add a `[STEWARD_MEMORY]` directive / `steward-os.sh memory` tool with typed categories + conflict updates; include `context.md` in `readMemoryFiles()` and review pruning; add `/api/memory` CRUD + mobile editor sheet; prune `working.md` daily/on-append; fix `evolution.ts:322-340` to deduplicate `projects.md` by `normalizeRepoPath(projPath)`.

---

## Full Domain-by-Domain Gap Analysis

*(Top 10 items are cross-referenced by `#N` below; all additional verified gaps are listed in severity order within each domain.)*

### 1. Background Agents / Subagents, Parallelism & Isolation
*See also: **#2** (no worker lifecycle / unstoppable `runAutonomousTaskCheck` / zombie relay), **#8** (no git worktrees, hardcoded `cwd`, no global relay mutex), **#9** (results never return to General Chat).*

#### BG-4. `runCheck` Races with Interactive `task:<id>` Chat Turns; `tick()` Misses Project Dedupe & Re-Entrancy Lock
- **Severity**: **Medium**
- **Claude Code**: Routes all inputs for an agent through one serialized turn loop.
- **Steward today**: `TaskOrchestrator.runCheck` (`tasks.ts:2369-2508`) never checks `chatQueue.isRunning('task:' + task.id)`, and `POST /api/chat` on `task:<id>` (`server.ts:2406-2528`) never checks `task.isChecking` — allowing concurrent interactive and autonomous turns to race on `task.milestones`/`progress`/`status` (`tasks.ts:1750-1894` vs `2766-2951`). Also, `tick()` (`tasks.ts:3136-3148`) deduplicates `seenWindows` before `Promise.all` but not `seenProjects`, and has no re-entrancy guard on its 15s interval (`tasks.ts:3223-3225`).
- **Why it matters**: Chatting in a task thread can collide with an autonomous check, issuing duplicate IDE prompts or clobbering progress.
- **Suggested fix**: Share a per-task lock between `task:<id>` chat turns and `runCheck`, deduplicate `seenProjects` in `tick()`, and add a `tickInProgress` guard.

#### BG-5. Failed Autonomous Task Checks Are Silent and Non-Resumable
- **Severity**: **Medium**
- **Claude Code**: Surfaces background agent errors clearly with transcript/session state for resumption.
- **Steward today**: When `executeTaskCheck` throws (`tasks.ts:3043-3050`), Steward records `task.lastSummary = 'Check error: ...'` and silently retries in 5m without calling `onChatMessage`, `onNotify`, or saving an `InterruptedRunCheckpoint`/`sessionId`. `resumeTask` (`tasks.ts:973-990`) always cold-starts.
- **Why it matters**: Background task failures repeat silently in a 5-minute loop without notifying the user or preserving partial progress.
- **Suggested fix**: Persist an `InterruptedRunCheckpoint` on check failure, post an error card with `Continue`/`Retry` to the task thread, and push-notify on consecutive failures.

#### BG-6. Flat Subagent Traces (`parent_tool_use_id` Ignored)
- **Severity**: **Medium**
- **Claude Code**: Renders nested subagent tool trees under the spawning `Agent` call with live progress.
- **Steward today**: `parent_tool_use_id` is never parsed anywhere in `packages/` (0 matches). `summarizeToolCall` emits a single flat row for `Agent`/`Task` (`agent.ts:421-429`), and `ClaudeStreamTracker` only captures `task_started`/`task_progress` as generic `status` rows (`agent.ts:733-745`).
- **Why it matters**: When Claude spawns internal subagents, the user cannot inspect which tool calls belonged to which subagent.
- **Suggested fix**: Parse `parent_tool_use_id` onto `ChatTraceItem` and render collapsible nested child rows inside `ChatTraceView.tsx`.

---

### 2. Memory & Recall
*See also: **#10** (`context.md` write-orphaned/invisible, read-only UI, 3-day pruning of "24h" `working.md`, `projects.md` basename collision).*

#### MEM-2. Naive Substring Recall Over 14-Day `.jsonl` Only (Weekly Rollups & Memory Unsearchable)
- **Severity**: **Medium**
- **Claude Code**: Indexes typed memory files with descriptions and searches across transcripts/memory on demand.
- **Steward today**: `searchRelevantPastWork()` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/audit.ts:210-270`) uses raw `hay.includes(tok)` substring matching (e.g., `"log"` matches `"dialog"`, no word boundaries, no BM25/semantic matching, no recency decay) and filters `.filter((f) => f.endsWith('.jsonl')).slice(-lookbackDays)` (`audit.ts:226-228`) — completely ignoring `weekly-*.md` rollups (`evolution.ts:385`), `context.md`, and chat history files.
- **Why it matters**: Work older than 14 days (even rolled-up weekly summaries) or phrased with synonyms is never recalled.
- **Suggested fix**: Index `context.md`, `weekly-*.md`, journals, and task summaries with SQLite FTS5 / BM25 + recency decay, and expose a `search-memory` tool for on-demand deeper lookup.

---

### 3. Context Handling, Prompt Caching & Token Cost
*See also: **#1** (stateless cold spawns, 12-turn / 600–1200 char truncation, no `/clear` or `/compact`).*

#### CTX-2. Prompt-Cache Busting Dynamic Prefix & Uncached Per-Turn Recursive Disk Scans
- **Severity**: **High**
- **Claude Code**: Keeps static instructions/tools at the cacheable prefix and places dynamic state (timestamps, git status) in per-turn user attachments.
- **Steward today**:
  - `buildSystemPrompt` (`agent.ts:2535`) injects `pendingIntentSection` — which embeds a live ticking `${ageSec}s ago` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/pending-intent.ts:719-720`) — **above all Core Rules**, followed by dynamic control state (`agent.ts:2569`), tasks, schedules (`nextRunAt`), history, memory, and live windows (`agent.ts:2610-2646`), all inside `--append-system-prompt` argv (`agent.ts:2911-2912`).
  - Calls `this.discoverLocalProjects(cfg.projectRoots)` (`agent.ts:2137-2184, 2431`) recursively scanning disk with **no cache** on every single turn — duplicating `WindowContextEnricher.getDiscoveredRepos()` (`window-context.ts:176-231`), which already has a 30s cache.
- **Why it matters**: Busts Anthropic prompt caching on every turn (multiplying input token cost and TTFT latency) and adds unnecessary disk I/O before every response.
- **Suggested fix**: Keep `--append-system-prompt` 100% static; move all dynamic state into the user turn preamble; reuse `WindowContextEnricher.getDiscoveredRepos()`.

#### CTX-3. No `--max-turns`, `--max-budget-usd`, `--fallback-model`, or Tiered Model Routing
- **Severity**: **High**
- **Claude Code**: Enforces turn/budget limits, supports fallback models on overload, and routes lightweight background tasks to faster/cheaper models.
- **Steward today**: `invokeClaudeCli` (`agent.ts:2901-2940`) and `StewardConfigSchema.claude` (`types.ts:761-772`) have no `maxTurns`, `maxBudgetUsd`, `fallbackModel`, or separate `autonomousCheckModel`. A single global model (default `'opus'`, `types.ts:764`) runs unbounded up to 30m (`maxRunMs`, `types.ts:770`) even for routine 10-minute `runAutonomousTaskCheck` polls (`agent.ts:2794-2796`).
- **Why it matters**: Runaway loops and frequent background polls burn expensive Opus quota with no cap or overload fallback.
- **Suggested fix**: Add `maxTurns`, `maxBudgetUsd`, `fallbackModel`, and `autonomousCheckModel` (default `'sonnet'`) to `StewardConfigSchema.claude` and pass the corresponding CLI flags.

#### CTX-4. Zero Token, Cache-Hit, Context-Window, or USD Cost Telemetry
- **Severity**: **Medium**
- **Claude Code**: Surfaces input/output/cache tokens, context-window fill %, and session USD spend (`/cost`, `/context`).
- **Steward today**: `ClaudeStreamTracker.consumeLine()` (`agent.ts:755-912`) ignores `usage`, `total_cost_usd`, and `num_turns` from `assistant` and `result` JSONL frames (0 occurrences of `input_tokens`, `total_cost_usd`, or `cache_read` across `packages/`). None of `ChatMessageSchema` (`types.ts:669-690`), `RequestTraceRecord` (`debug-log.ts:16-43`), or `JournalRecord` (`audit.ts:14-25`) record token or cost data.
- **Why it matters**: Users cannot monitor spend, spot prompt bloat, verify cache hit rates, or trigger proactive compaction before hitting context limits.
- **Suggested fix**: Parse `usage` and `total_cost_usd` in `ClaudeStreamTracker`, persist them on `ChatMessage`/`RequestTraceRecord`/`JournalRecord`, and display per-turn + daily spend in `MessageTraceDrawer` and Host overview.

---

### 4. Reliability, Errors, Retries, Queueing & Restart Recovery
*See also: **#4** (bypassed `ChatQueueManager` clobbering channel maps), **#5** (dead-code `SIGKILL` & orphan process leaks), **#7** (cron double/triple firing).*

#### REL-4. CLI `result` Frames with `is_error: true` and Exit Code `0` Are Silently Treated as Success
- **Severity**: **High**
- **Claude Code**: Checks both process exit code and structured `result.is_error` before marking a turn successful.
- **Steward today**: `ClaudeStreamTracker.consumeLine()` (`agent.ts:893-911`) checks `obj.is_error` for live phase display (`line 900`) but **never stores or returns `isError` in `getResult()` (`agent.ts:650-678`)**. `child.on('close')` (`agent.ts:3319-3327`) only checks `code === 0 && stdout.trim().length > 0`, so an API/rate-limit error emitted with exit 0 is treated as `outcome: 'ok'`, appended to `working.md` (`agent.ts:4874`), and gets no recovery checkpoint or Retry chip.
- **Why it matters**: Structured Claude CLI errors masquerade as normal answers with no retry/continue recovery.
- **Suggested fix**: Persist `resultIsError` on `ClaudeStreamTracker`, expose it from `getResult()`, and reject with `ClaudeCliExecutionError` when `parsed.isError` is true.

#### REL-5. Unsafe Blind Crash Retry After Mutating Tools, No Transient Backoff, and Opaque User Errors
- **Severity**: **High**
- **Claude Code**: Classifies failures (429/529/auth/network/context), backs off exponentially on safe transient errors, avoids blindly retrying after side effects, and tells the user the specific cause.
- **Steward today**:
  - `invokeClaudeCli()` (`agent.ts:3339-3366`) retries once after a flat `800ms` on any non-abort/non-timeout/non-resume error **without checking `traceCollector.events` for already-executed mutating or relay tool calls** (bypassing the `CHECK-BEFORE-RETRY` guard used for manual retries).
  - A flat 800ms single retry fails on 429/529 rate limits/outages.
  - `formatInterruptedRunReply()` (`agent.ts:1288-1290, 5004-5011`) turns every non-timeout error (expired `claude login`, rate limit, bad model, missing binary) into `"Steward ran into a problem before finishing this request."` — hiding `msg` and `stderr` completely from the user.
- **Why it matters**: Crashes after a relay or file write can silently double-execute; rate limits fail immediately; users have no idea why Steward broke (e.g., auth expired).
- **Suggested fix**: Classify errors (`auth_expired`, `rate_limited`, `overloaded`, `network`, `context_limit`, `binary_missing`); only auto-retry when zero mutating tools ran (or via `--resume`) with exponential backoff + jitter; show a concise actionable 1-line cause in `formatInterruptedRunReply()`.

#### REL-6. Persisted/Paused Chat Queue Violates FIFO Order After Restart or Stop (and Never Auto-Drains)
- **Severity**: **High**
- **Claude Code / resilient queues**: Preserve strict FIFO order across restarts/pauses with explicit resume controls.
- **Steward today**: `ChatQueueManager` loads `.chat-queue.json` in its constructor (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/chat-queue.ts:64, 67-84`), and Stop pauses draining (`chat-queue.ts:193-196`). Nothing triggers draining after startup (`server.ts:2336-2365`). Worse, when the user later sends a new message `M_new` on that idle channel, `submit()` (`chat-queue.ts:214-229`) sees `runningChannels.has(channel) === false` and calls `startDrainLoop(channel, M_new)` — **executing `M_new` BEFORE the older queued items**, then draining the old items afterward out of order.
- **Why it matters**: Follow-up messages run out of order after restarts or cancellations, and queued items sit frozen forever if no new message is sent.
- **Suggested fix**: In `submit()`, if `this.queues.get(channel)?.length > 0`, push `item` to the back and start draining from the front (preserving FIFO), or surface an explicit "Resume queue / Clear queue" banner after restart/cancel.

#### REL-7. No Client Idempotency Key on `POST /api/chat` (Duplicate Sends on Flaky Mobile Networks)
- **Severity**: **High**
- **Claude Code / mobile chat apps**: Deduplicate retried submits with a client-generated `clientMessageId`.
- **Steward today**: `POST /api/chat` (`server.ts:2220, 2406-2494`) and `api.ts:29-44, 316-342` have no `clientMessageId`/`idempotencyKey`, no request timeout, and no retry. If a mobile POST reaches the Mac over cellular/Cloudflare but the HTTP 202 response drops, the client restores `draft` and a retry submits a **duplicate turn**.
- **Why it matters**: Spotty cellular transitions easily double-send prompts and double-run actions.
- **Suggested fix**: Send a per-compose `clientMessageId` from the PWA and deduplicate per channel on the host (returning the existing turn/queue item within a 10-minute window).

#### REL-8. Pending Confirmations Live Strictly in RAM (Lost with 404 After Host Restart)
- **Severity**: **High**
- **Claude Code / durable daemons**: Persist pending approval state cleanly across restarts.
- **Steward today**: `AuditAndJournalStore.confirmations` and `pendingCallbacks` (`audit.ts:36-40`) are in-memory `Map`s only. Restarting the host wipes all pending confirmations while chat bubbles retain dangling `confirmationId`s that 404 on tap (`server.ts:2546-2548`).
- **Why it matters**: Pending destructive-action or risky-skill approvals silently break across any Mac reboot or Steward update.
- **Suggested fix**: Persist pending confirmations with serializable action descriptors (prompt + options or skill name, not JS closures) to `$STEWARD_HOME/confirmations.json` and restore on startup.

#### REL-9. Brittle Pre-LLM Regex Fast-Paths Hijack Normal Chat Prompts
- **Severity**: **High**
- **Claude Code**: Lets the LLM interpret intent cleanly with tools (and reserves explicit `/` slash commands for deterministic shortcuts).
- **Steward today**: `handleRequest()` intercepts messages with broad regexes **before Claude ever sees them**:
  - `agent.ts:3822`: `/^(summarize|summarise|summary|what happened|catch me up)\b/i` hijacks `"Summarize the diff in auth.ts"` or `"Summarize what we decided"` and returns a canned zero-LLM "Summary Since You Left" dump.
  - `agent.ts:3998-4001`: `^open\s+...` intercepts `"Open auth.ts"` or `"Open settings in Chrome"` and calls `relay.openApp()`.
  - `agent.ts:4191`: `^(?:close|quit)\s+...` intercepts `"Close PR 42"` and calls `relay.closeApp()`.
  - `agent.ts:3492` + `security.ts:14-15`: `assessActionRisk` blocks prose mentioning `"slack"`, `"mail"`, `"shutdown"`, or `"reboot"`.
- **Why it matters**: Normal coding/chat prompts get hijacked into the wrong OS action or blocked behind false confirmations.
- **Suggested fix**: Tighten fast-paths to exact unambiguous phrases (or explicit `/` commands like `/summary`, `/screenshot`), restrict `open`/`close` fast-paths to known installed/running app names, and move destructive risk checks from prose regexes to actual tool-call arguments.

#### REL-10. `sendNow` / `steerItem` Crash-Loss Window & End-of-Turn Silent Steer Drop
- **Severity**: **Medium**
- **Claude Code**: Guarantees steering messages are either acknowledged by the running turn or executed as the next turn.
- **Steward today**: `ChatQueueManager.sendNow()` (`chat-queue.ts:251-279`) deletes the item from disk (`line 252`) *before* `await steerItem()` (`line 259`). Furthermore, `writeStreamJsonUserMessage()` (`agent.ts:3013-3028`) returns `true` synchronously on `stdin.write()`, so if Claude CLI already emitted `result` (`onResult` → `scheduleEndStdin(0)`, `agent.ts:3111, 3119`) and exits before reading the steered line (`onUserMessageReplay` never arrives), `server.ts:2346` still appends the user message to history and **no reply is ever generated**.
- **Why it matters**: Tapping "Send now" near the end of a turn can silently swallow the user's message.
- **Suggested fix**: Persist removal only after `steerItem` succeeds; track unacked steered prompts in `invokeClaudeCli` and automatically re-enqueue any unacked steers at the front of `chatQueue` if the child exits before confirming consumption.

#### REL-11. Unbounded Stream Memory Buffers & Per-Turn Full-File `audit.jsonl` Reads
- **Severity**: **Medium**
- **Claude Code**: Bounds in-memory stream buffers and avoids scanning unbounded logs on the hot turn path.
- **Steward today**:
  - `invokeClaudeCli` appends every chunk of verbose partial-delta JSONL unboundedly to both `stdout` (`agent.ts:3286`) and `ClaudeStreamTracker.rawText` (`agent.ts:594`) for up to 30 minutes (`maxRunMs`).
  - `agent.ts:4818-4841` awaits `autoMineRecipesFromLogs()` on **every completed Claude turn**, which calls `fs.readFile` on the entire `traces.jsonl` (`recipes.ts:897`) AND the entire unrotated `audit.jsonl` (`recipes.ts:937`, `audit.ts:48-88`).
- **Why it matters**: Long runs bloat Steward host RSS (competing with the user's dev processes) and every chat turn gets progressively slower as `audit.jsonl` grows without bound.
- **Suggested fix**: Stop concatenating full `stdout`/`rawText` once JSONL frames are parsed (keep only a 64 KB fallback cap); rotate `audit.jsonl` like `traces.jsonl` (`debug-log.ts:204-217`); move `autoMineRecipesFromLogs` off the hot turn path into a background/periodic task with byte-offset cursoring.

---

### 5. Chat UX, Streaming, Tool Visibility, Attachments & Mobile Experience
*See also: **#6** (file edit diffs stripped; no checkpointing/rewind).*

#### UX-2. O(N²) Full-Snapshot `chat_progress` Broadcasts Every 120ms
- **Severity**: **High**
- **Claude Code**: Streams lightweight incremental deltas (`text_delta`, `thinking_delta`, single tool events).
- **Steward today**: Every 120ms while streaming, `emitRunProgress` (`agent.ts:4362-4402`, `server.ts:587`) clones and broadcasts the **entire** `ChatRunState` — full accumulated `streamingMarkdown` + all up-to-60 `trace` items — causing `App.tsx:370-382` to replace state and `ReactMarkdown` (`ChatTraceView.tsx:273`, `MarkdownView.tsx:78-86`) to re-parse the whole document ~8×/sec.
- **Why it matters**: Wastes megabytes of cellular/tunnel bandwidth on long replies and causes noticeable jank/battery drain on mobile Safari.
- **Suggested fix**: Broadcast compact `chat_delta` frames (`{ runId, channel, seq, textDelta?, tracePatch?, statusText? }`) and reserve full `ChatRunState` snapshots for initial join/reconnect/seq-gap.

#### UX-3. Mobile Background/Resume Sync Gaps, Missing Chat-Completion Push Notifications & No Offline SW Cache
- **Severity**: **High**
- **Claude Code / mobile-first agents**: Resume streams seamlessly without missed turns and notify when a long background reply finishes.
- **Steward today**:
  - `App.tsx:428-453` (`handleForeground`) only reconnects WebSocket if closed or `staleMs > 25_000`; shorter iOS Safari suspensions that drop frames never trigger `api.getChat(activeChannel)`, WS frames have no sequence numbers, and `ws.onopen` (`App.tsx:210-250`) resyncs `general` and `task:*` but omits `window:*`.
  - `server.ts:2272-2295` broadcasts completed chat replies over WS but **never calls `emitNotification` / `push.send`** — locking your phone after sending a long prompt yields zero notification when Steward finishes.
  - `emitNotification` (`server.ts:397-402`) links non-task/non-window pushes to `'/'`, and `App.tsx:47-56` always defaults to `tab = 'now'` with no `?tab=chat` deep-link handler.
  - `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/public/sw.js:1-44` has no `fetch` handler or app-shell cache.
- **Why it matters**: Breaks the core phone workflow of "send task, pocket phone, get pinged when done, tap straight into the reply."
- **Suggested fix**: Resync the active channel on `visibilitychange === 'visible'` after >2s hidden (or add WS `seq` replay); send Web Push on chat reply completion when no visible client is focused; handle `?tab=chat` in `App.tsx`; add basic app-shell caching in `sw.js`.

#### UX-4. Failed Chat Send Permanently Wipes Pending Attachments (Bug)
- **Severity**: **High**
- **Claude Code**: Preserves unsent prompt and attachments on send failure for one-tap retry.
- **Steward today**: Both `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/GeneralChat.tsx:320-354` and `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/TaskDetailView.tsx:409-443` call `media.clearAll()` **before** `await api.sendChat(...)`. On error, `setDraft(trimmed)` restores text, but all attached photos/files are already revoked and gone.
- **Why it matters**: A single cellular hiccup forces the user to re-pick and re-upload screenshots/files from scratch.
- **Suggested fix**: Clear `media` only after `api.sendChat(...)` succeeds (or keep attachments snapshotted until confirmed).

#### UX-5. Silent Hard Truncation of Thinking, Tool Inputs, Tool Outputs & Trace Count
- **Severity**: **High**
- **Claude Code**: Lets users expand full tool stdout/stderr and reasoning without losing older steps.
- **Steward today**: `agent.ts:309-312, 555-558` silently slice `MAX_THINKING_CHARS = 6000`, `MAX_TOOL_DETAIL_CHARS = 1200`, `MAX_TOOL_OUTPUT_CHARS = 2400`, and drop trace items beyond `MAX_TRACE_ITEMS = 60`, with no truncation indicator and no endpoint to load full output (`ChatTraceView.tsx:402-436`). `extractToolResultText` (`agent.ts:314-333`) also does not distinguish stdout vs stderr.
- **Why it matters**: Long stack traces, test logs, or command outputs get silently cut off at 2,400 chars with no way to read the rest on mobile.
- **Suggested fix**: Persist full tool payloads per `traceId`/`toolUseId`, flag `truncated: true` + `totalChars` in `ChatTraceItem`, and add a "Load full output" button in `TraceDetailSheet`.

#### UX-6. Attachments Passed Only as File Paths (Extra Turn per Image) & Media Pruning Desync / Leak
- **Severity**: **Medium**
- **Claude Code**: Sends image/PDF attachments natively as multimodal content blocks in user messages so the model sees them on turn 0.
- **Steward today**:
  - `buildPromptWithAttachments` (`agent.ts:2830-2847`) and `writeStreamJsonUserMessage` (`agent.ts:3013-3028`) send plain text paths telling Claude to call `Read` on each attachment, burning an extra LLM round-trip and tool call on every photo/PDF.
  - `MediaStore.pruneOlderThan()` (`/Users/aashu/coding/my-attempts/remote-control/packages/host/src/media.ts:492-519`) is dead code (never called). Instead, `evolution.ts:257-278` deletes >30d files from `mediaDir` during 3-day reviews **without updating `index.json` or `MediaStore`'s in-memory map** (leaving dangling 404 entries). Also, removing an eagerly uploaded draft attachment (`MediaAttachments.tsx:106-119`) never deletes it from the host (no `DELETE /api/media/:id` in `server.ts:2006-2132`), and `index.json` evicting past 500 entries (`media.ts:14, 275`) orphans old files on disk.
- **Why it matters**: Slower multimodal responses and slow disk/index drift from cancelled uploads and desynced pruning.
- **Suggested fix**: Emit multimodal content blocks in `stream-json` input (keeping `localPath` for relays); call `media.pruneOlderThan(30)` instead of duplicating deletion in `evolution.ts`; add `DELETE /api/media/:id` for cancelled drafts.

#### UX-7. Missing Message Actions, Queue Edit/Reorder, Silent `'prioritized'` Fallback, Chat Search & `/` Slash-Command Picker
- **Severity**: **Medium**
- **Claude Code**: Provides message copy/edit/retry/rewind, editable queued messages, searchable sessions, and `/` slash-command autocomplete (`/model`, `/clear`, `/compact`, `/cost`, `/memory`, skills).
- **Steward today**:
  - `GeneralChat.tsx:493-666` and `TaskDetailView.tsx:822-962` have zero copy/edit/retry actions on arbitrary messages.
  - `ChatQueueBar.tsx:43-85` only supports `Send now` and `Delete` (no edit/reorder/clear-all; long items truncated to 1 line). When `chatQueue.sendNow()` falls back to `action: 'prioritized'` (`chat-queue.ts:270-278`), `api.ts:350` and `GeneralChat.tsx:380-385` ignore it with zero user feedback.
  - Zero chat/task search UI or `/api/chat/search` endpoint; zero `/` command picker in composer (`GeneralChat.tsx:871-892`) — changing models requires navigating away to `Host → Model & Host Settings` (`SystemPanel.tsx:1248-1260`).
- **Why it matters**: Everyday power-user actions (copying an answer, fixing a typo in a queued prompt, switching models, finding an earlier link) are missing or buried.
- **Suggested fix**: Add a message action sheet (`Copy`, `Edit & Resend`, `Retry`); add `PATCH /api/chat/queue/:id` + reorder + toast feedback for `'prioritized'`; add `GET /api/chat/search`; add a slide-up `/` command & skill picker in the composer.

#### UX-8. Missing Syntax Highlighting, Unused User Markdown Variant, Hidden Live Voice Partials & Streaming Scroll Jitter
- **Severity**: **Medium**
- **Claude Code**: Syntax-highlights code blocks with language badges, displays interim voice text, and keeps streaming scroll smooth without fighting user scroll.
- **Steward today**:
  - `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/package.json:12-20` has no syntax highlighter; `MarkdownView.tsx:11-57` renders monochrome `<pre><code>` without language labels or tall-block collapse. `MarkdownView` supports `variant="user"` (`MarkdownView.tsx:8, 75-77`, `index.css:159-183`), yet `GeneralChat.tsx:512` and `TaskDetailView.tsx:841` omit it.
  - `useVoiceInput` streams and stores live `partialText` (`VoiceInputButton.tsx:190, 409-410, 638`), **but `VoiceRecordingPill` (`VoiceInputButton.tsx:714-773`) never renders it** (0 consumers in `packages/pwa/src/`).
  - `GeneralChat.tsx:239-261` and `TaskDetailView.tsx:301-324` invoke `scrollIntoView({ behavior: 'smooth' })` on every 120ms streaming update, fighting iOS touch scroll, with no floating "Jump to bottom" button when scrolled up.
- **Why it matters**: Monochrome walls of code are harder to read on a phone, voice users record blind despite live STT already working on the backend, and streaming scroll jitters on iOS Safari.
- **Suggested fix**: Add lightweight syntax/diff highlighting + language header + collapse >20 lines; pass `variant="user"` on user bubbles; render `voice.partialText` in `VoiceRecordingPill`; switch streaming auto-scroll to direct `scrollTop` + add a 44×44px "Jump to bottom" pill.

#### UX-9. `AGENTS.md` Mobile-Only Ergonomics & Attachment Preview Nits
- **Severity**: **Low**
- **Claude Code / Steward `AGENTS.md`**: Slide-up bottom sheets (no native `<select>`), minimum 44×44px touch targets, responsive upload feedback.
- **Steward today**:
  - Native `<select>` for `Default Claude Model` at `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/SystemPanel.tsx:1251-1259` (violates `AGENTS.md` Rule 4).
  - Sub-44px hit targets (violates `AGENTS.md` Rule 2): `MarkdownView.tsx:38` (`h-8`, 32px Copy button), `GeneralChat.tsx:760` (`w-9 h-9`, 36px clear task context), `ChatTraceView.tsx:327` (`min-h-[38px]`), `TasksView.tsx:615` (`min-h-[40px]`), `SystemPanel.tsx:682` (`min-h-[36px]`), `SystemPanel.tsx:900` (`min-h-[38px]`), `SystemPanel.tsx:996` (`h-10`, 40px).
  - Floating popover `+` menu (`GeneralChat.tsx:789-833`) instead of a slide-up `BottomSheet`; no upload progress % (`api.ts:281-287`) or inline text/PDF preview sheet (`MediaAttachments.tsx:495-517`).
- **Why it matters**: Small tap targets cause mis-taps on phones and native `<select>` breaks Steward's mobile UX polish.
- **Suggested fix**: Swap the `<select>` for a `BottomSheet` picker, raise listed controls to `min-h-[44px]`/`w-11 h-11`, and add XHR upload progress + inline text/PDF preview sheet.

---

### 6. Tools, Permissions, MCP, Skills/Recipes & Scheduling
*See also: **#3** (all-or-nothing permissions & guard bypasses), **#7** (cron double/triple firing).*

#### EXT-2. MCP Servers Hard-Disabled by Default & Fragile Text-Tag Directives Instead of a Steward MCP Server
- **Severity**: **High**
- **Claude Code**: First-class MCP server configuration (`.mcp.json`, `/mcp` management) and typed tool schemas for all structured actions.
- **Steward today**:
  - `agent.ts:2928-2930` forces `--strict-mcp-config --mcp-config '{"mcpServers":{}}'` unless manually overridden in `claude.extraArgs`, and `StewardConfigSchema` (`types.ts:761-772`) has no MCP configuration UI or schema.
  - Steward's own structured capabilities rely on fragile markdown tags (`[STEWARD_QUESTION]`, `[STEWARD_TASK_ACTION]`, `[STEWARD_ALERTS]`, `[STEWARD_SUGGESTIONS]`, `[STEWARD_ATTACH_MEDIA]`, `[ATTACH_SCREENSHOT]`) parsed post-hoc by regex (`packages/shared/src/agent-directives.ts:387-472`, `agent.ts:1077-1093`) rather than typed MCP tools with immediate return values and schema validation.
- **Why it matters**: Users cannot plug in GitHub/Linear/Notion/DB MCP servers from Steward, and malformed JSON tags silently drop interactive cards or task updates.
- **Suggested fix**: Add an explicit `mcpServers` allowlist in `StewardConfigSchema` + PWA toggles, and ship a lightweight local `steward-mcp` stdio server exposing typed Steward tools alongside `--permission-prompt-tool`.

#### EXT-3. Fragmented Skills/Recipes Architecture, Invisible Recipes UI, Corrupted Bundled Skill & Brittle Auto-Synthesis
- **Severity**: **Medium**
- **Claude Code**: Unified `.claude/skills/<name>/SKILL.md` system with clean discovery, direct `/skill` invocation, and no broken auto-generated bash templates.
- **Steward today**:
  - **Three disconnected systems**: Bundled/global `SKILL.md` (`scripts-runner.ts:115-161`), self-evolved skills (`evolution.ts:66-102`), and Bash recipes (`recipes.ts`). Global skill dirs (`types.ts:805-810`) are listed in the prompt (`agent.ts:2467-2470`) with no cap, yet omitted from `--add-dir` (`agent.ts:2917-2921`), while `agent.ts:2536-2565` duplicates large chunks of `drive-coding-agent`/`mac-control` into the system prompt.
  - **Zero PWA UI for Recipes & limited Skills UI**: `/api/recipes`, `/api/recipes/mine`, and `/api/recipes/heal` (`server.ts:2853-2890`) have **zero** callers or UI in `packages/pwa/src/`. `SystemPanel.tsx:987-1048` cannot view `SKILL.md` bodies, edit, create, or delete skills.
  - **Corrupted bundled skill**: `/Users/aashu/coding/my-attempts/remote-control/skills/chrome-control/SKILL.md:6-9` contains pasted warning spam inside its H1 header (`# chrome-controlyou are using a lot of memory...` ×4). Also `agent.ts:3912` logs `'summarize-since-away'` instead of `'summarize-away'` (`skills/summarize-away/SKILL.md:2`).
  - **Brittle synthesis**: `evolution.ts:532-588` stamps out boilerplate `SKILL.md` (turning tool steps like `Bash:git status` into `Run scripts/steward-os.sh Bash:git status`) and broken `run.sh` scripts passing identical `"$@"` to every chained script (`evolution.ts:585`). `recipes.ts:775-834, 1899-1938` can hardcode literal trace arguments into generic/repaired recipes without committing changes to `$STEWARD_HOME` git.
- **Why it matters**: Users cannot see, manage, or fix saved recipes/skills from their phone; corrupted/auto-synthesized skills degrade tool accuracy and waste system-prompt tokens.
- **Suggested fix**: Clean `skills/chrome-control/SKILL.md:6-9`; deduplicate prompt rules vs bundled `SKILL.md`; add unified Skills & Recipes viewer/editor/delete/heal UI in `SystemPanel.tsx`; stop generating naive `"$@"` `run.sh` wrappers in `evolution.ts:575-588` and require curated templates or LLM-assisted parameterization for auto-mined recipes.

#### EXT-4. Chat Cannot Manage Standalone Schedules, Limited Cron Parser & Incomplete Mobile Schedule UI
- **Severity**: **Medium**
- **Claude Code / full schedulers**: Agent has create/list/edit/pause/delete schedule tools with full cron/natural-language support and complete UI editing.
- **Steward today**:
  - `parseScheduleIntent` (`agent.ts:225-307, 3964-3994`) only regex-matches 3 narrow shapes (`every N min/hr`, `remind me in N`, `remind me at H`). Requests like `"every weekday at 9am"` or `"cancel my 6pm reminder"` fall through to Claude, which has **no `[STEWARD_SCHEDULE_ACTION]` directive** (`agent-directives.ts:404-472`) and no `steward-os.sh schedule` command — and editing `schedules.json` directly gets overwritten by `StewardScheduler`'s in-memory `this.items` (`scheduler.ts:71, 128`).
  - `matchCronField` (`scheduler.ts:7-56`) lacks `range/step` (`0-30/5`), named days/months (`MON-FRI`), `7=Sun`, timezones, and >31-day lookahead (`scheduler.ts:48`). Standalone schedules always post to `channel: 'general'` (`server.ts:428-431`).
  - Mobile Schedule UI (`/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/TasksView.tsx:1011-1117`) offers only 5 presets (`15m`, `30m`, `60m`, `Daily 6 PM`, `Custom Cron`) with no date/time picker and **no Edit action**, even though `PATCH /api/schedules/:id` (`server.ts:2819-2836`) already exists.
- **Why it matters**: Natural scheduling requests from a phone fail or require hand-typing raw cron expressions, and typos cannot be edited without deleting and recreating.
- **Suggested fix**: Add `[STEWARD_SCHEDULE_ACTION]` (or MCP schedule tools) for full CRUD; adopt a standard cron library (`cron-parser`); wire Edit + `<input type="datetime-local">` in `TasksView.tsx`.

#### EXT-5. Incomplete Audit & Observability Coverage
- **Severity**: **Medium**
- **Claude Code**: Logs every permission decision/block cleanly and makes full execution traces inspectable.
- **Steward today**: `steward-tool-guard.mjs:741-744` never records blocked commands to `audit.jsonl`; `SystemPanel.tsx:888-978` filters only `All / agent / phone` (omitting `watchdog`, `scheduler`, `evolution`, `host` from `types.ts:431`) and never displays `e.target` or `e.details`; `GET /api/debug/traces` (`server.ts:1613-1617`) has zero PWA UI.
- **Why it matters**: Security hook blocks leave no audit trail, and debugging failed runs or evolution actions from mobile requires SSHing to read JSONL files.
- **Suggested fix**: Log tool-guard blocks to `audit.jsonl`; add expandable detail sheets and all actor filters in Activity Log; expose recent failed traces in Host diagnostics.

---

## Disproved / Ruled-Out Findings (What Steward Already Does Well)

To keep this audit strictly factual, the following areas were inspected and **explicitly excluded as false gaps**:
- **Live token/thinking streaming exists**: Steward already runs `--output-format stream-json --verbose --include-partial-messages` (`agent.ts:2905-2908`), parses `thinking_delta`/`text_delta`/`input_json_delta` (`agent.ts:914-1054`), and renders live text in `LiveActivityCard` (`ChatTraceView.tsx:271-275`). (The real gap is O(N²) full-snapshot broadcasts — **UX-2** — not absence of streaming.)
- **Interactive chat cancellation & mid-run steering exist**: Interactive turns already support `POST /api/chat/cancel` (`server.ts:2375-2381`) and live `--input-format stream-json` steering via `send-now` (`agent.ts:2904, 3013-3028, 4404-4429`). (The real gaps are dead-code `SIGKILL` **#5**, unstoppable autonomous task checks **#2**, and end-of-turn steer races **REL-10**.)
- **Host-restart crash recovery for interactive chat exists**: `.inflight.json` atomic checkpointing, graceful shutdown draining, startup recovery of unanswered messages, and `Continue`/`Retry` with `CHECK-BEFORE-RETRY` guards are already implemented (`agent.ts:1332-1939`). (The real gaps are lost RAM confirmations **REL-8**, stranded/out-of-order `.chat-queue.json` **REL-6**, and untracked autonomous checks **#2**.)
- **User-configurable scheduling exists**: `StewardScheduler` is not limited to 3-day evolution reviews; it already persists arbitrary `once`/`cron` user schedules in `schedules.json` with CRUD APIs (`scheduler.ts:108-219`, `server.ts:2793-2850`). (The real gaps are the re-entrancy double-fire bug **#7** and missing chat/UI management **EXT-4**.)
- **Mobile-only layout fundamentals are strong**: Zero `window.confirm()`/`window.prompt()`, zero `100vh` (uses `100dvh`), zero `md:`/`lg:`/`xl:` breakpoints, global `16px` input font rule (`index.css:42-46`), `ConfirmSheet` for destructive flows, and zoomable `ImageLightbox`. (Only targeted touch-target and `<select>` nits remain — **UX-9**.)

---

## Recommended Execution Order

1. **Phase 1 — Stop the Bleeding (Correctness & Safety)**: Fix **#5** (process-group + `exitCode === null` `SIGKILL`), **#7** (scheduler re-entrancy lock), **#4** (route all turns through `ChatQueueManager` + `runId`-guarded cleanup), **REL-4** (`result.is_error`), **REL-6** (queue FIFO after restart/stop), **UX-4** (preserve attachments on send error), and **#3** (`Write`/`Edit` hook coverage + live `.control-runtime.json` pause check + scoped approvals).
2. **Phase 2 — Core Claude Code Parity (Intelligence & Visibility)**: Implement **#1** (persistent `--resume` sessions, `/compact`, multi-chat), **CTX-2** (static cacheable system prompt + cached repo discovery), **#6** (real file-edit diffs in trace + git-backed `/rewind`), **#2** (true cancellable/streamed/steerable background worker harness + fix zombie relay), **#9** (deliver background results back to General Chat), and **#8** (per-task `cwd` + optional git worktrees + global `RelayEngine` mutex).
3. **Phase 3 — Polish & Best-in-Class Mobile Experience**: Implement **#3** interactive `--permission-prompt-tool` / `Plan-Ask-Auto` mode, **EXT-2** (Steward MCP server + MCP allowlist), **#10** (writable/editable/pruned `context.md` + memory CRUD UI), **UX-2/UX-3** (incremental `chat_delta` + chat-completion push + iOS foreground resync), **CTX-3/CTX-4** (turn/budget caps + token/cost telemetry), and **UX-7/UX-8/EXT-3/EXT-4** (`/` command sheet, syntax highlighting, live voice partials, Recipes UI, and full schedule management).
