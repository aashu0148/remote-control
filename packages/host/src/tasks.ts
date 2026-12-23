import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  analyzeTaskChatOutcome,
  chatTitlesMatch,
  computeTaskProgress,
  extractConciseTaskSummary,
  isIdeQuickActionKind,
  matchCompletedMilestonesInText,
  normalizeChatPanel,
  sanitizeBoundChatTitle,
  seedMilestonesFromCriteria,
  type AgentTask,
  type ChatMessage,
  type InteractivePrompt,
  type MediaAttachment,
  type StructuredOutput,
  type TaskActionDirective,
  type TaskActivityEntry,
  type TaskCheckResultDirective,
  type TaskDelta,
  type TaskMilestone,
  type TaskPriority,
  type TaskSchedule,
  type TaskStaleReason,
  type TaskStatus,
  type TaskUpdateSummary,
  type WindowEntry,
} from '@steward/shared';
import type { AuditAndJournalStore } from './audit.js';
import type { StewardPaths } from './config.js';
import type { ControlManager } from './control.js';
import type { WindowInventory, WindowTransitionEvent } from './inventory.js';
import {
  detectGitQuestionIntent,
  evaluateGitResolution,
  findMatchingCompletionCommit,
  gitBranchExists,
  inspectGitRepo,
  isGitIntent,
  isUserCompletionReply,
  type GitRepoSnapshot,
} from './pending-recheck.js';
import type { RelayEngine } from './relay.js';
import { appsMatch, pathsMatchRepo } from './repo-context.js';
import { computeNextCronDate } from './scheduler.js';

const execFileAsync = promisify(execFile);

export interface TaskRealitySnapshot {
  checkedAt: string;
  boundWindowExpected: boolean;
  boundWindowOpen: boolean;
  projectExists: boolean | null;
  gitBranch?: string;
  gitDirtyCount?: number;
  recentCommitsSinceLastUpdate: string[];
  summaryLines: string[];
}

export interface ResourceHandoffNote {
  fromTaskId: string;
  fromShortId: string;
  fromTitle: string;
  note: string;
  at: string;
}

export interface TaskCheckContext {
  task: AgentTask;
  boundWindow: WindowEntry | null;
  boundWindowOutput: StructuredOutput | null;
  siblingWindowTasks: AgentTask[];
  otherActiveTasks: AgentTask[];
  recentHandoffNote?: ResourceHandoffNote;
  realitySnapshot?: TaskRealitySnapshot;
  triggerReason:
    | 'scheduled'
    | 'manual'
    | 'window_event'
    | 'user_answered'
    | 'resource_freed'
    | 'reconcile_startup'
    | 'reconcile_human_return';
  effectiveActing: boolean;
  verifiedChatSwitched?: boolean;
}

export interface TaskCheckExecutionResult {
  markdown: string;
  directive?: TaskCheckResultDirective;
  screenshotUrl?: string;
  attachments?: MediaAttachment[];
}

export interface TaskOrchestratorCallbacks {
  executeTaskCheck: (ctx: TaskCheckContext) => Promise<TaskCheckExecutionResult>;
  getTaskChatHistory?: (taskId: string) => ChatMessage[];
  onTasksChanged?: (tasks: AgentTask[]) => void;
  onTaskUpdated?: (task: AgentTask) => void;
  onTasksDelta?: (delta: TaskDelta) => void;
  onChatMessage?: (msg: ChatMessage) => void;
  onNotify?: (
    kind: 'task_progress' | 'task_blocked' | 'task_waiting' | 'task_completed',
    title: string,
    body: string,
    meta?: { windowId?: string; taskId?: string },
  ) => void;
}

export interface StaleTaskPolicy {
  /** Active task with disabled/missing schedule and no activity */
  pausedScheduleStaleMs: number;
  /** Explicitly paused task untouched for this duration */
  pausedTaskStaleMs: number;
  /** Task whose bound window/app is closed and untouched */
  windowClosedStaleMs: number;
  /** Task whose bound window/app is closed AND schedule is paused */
  windowClosedPausedStaleMs: number;
  /** Task stuck at >= highProgressThreshold% with no new activity/progress */
  highProgressStaleMs: number;
  /** Progress percentage threshold considered high-progress stuck */
  highProgressThreshold: number;
  /** Any non-terminal task untouched for this long */
  inactiveStaleMs: number;
  /** Minimum idle age before checking idle bound chat for completion proof */
  idleCompletionMinAgeMs: number;
  /** How often tick() runs the deterministic stale sweep */
  sweepIntervalMs: number;
}

export const DEFAULT_STALE_TASK_POLICY: StaleTaskPolicy = {
  pausedScheduleStaleMs: 24 * 60 * 60_000,
  pausedTaskStaleMs: 48 * 60 * 60_000,
  windowClosedStaleMs: 4 * 60 * 60_000,
  windowClosedPausedStaleMs: 60 * 60_000,
  highProgressStaleMs: 24 * 60 * 60_000,
  highProgressThreshold: 80,
  inactiveStaleMs: 72 * 60 * 60_000,
  idleCompletionMinAgeMs: 10 * 60_000,
  sweepIntervalMs: 5 * 60_000,
};

export interface StaleSweepOutcome {
  task: AgentTask;
  action: 'completed' | 'marked_stale';
  reason: string;
  note: string;
  detail?: string;
}

export interface StaleSweepResult {
  checkedAt: string;
  checkedCount: number;
  completed: AgentTask[];
  markedStale: AgentTask[];
  outcomes: StaleSweepOutcome[];
}

export interface TaskOrchestratorOptions {
  deltaBatchMs?: number;
  windowCooldownMs?: number;
  windowDebounceMs?: number;
  stalePolicy?: Partial<StaleTaskPolicy>;
}

export interface CreateTaskInput {
  title: string;
  objective?: string;
  instructions?: string;
  acceptanceCriteria?: string[];
  milestones?: string[];
  priority?: TaskPriority;
  windowId?: string;
  windowApp?: string;
  windowTitle?: string;
  chatTitle?: string;
  chatPanel?: string;
  projectPath?: string;
  schedule?: {
    enabled?: boolean;
    mode?: 'interval' | 'cron' | 'once';
    intervalMinutes?: number;
    cron?: string;
    runAt?: string;
    maxChecks?: number;
  };
  nextPlannedAction?: string;
}

export interface UpdateTaskInput {
  title?: string;
  objective?: string;
  instructions?: string;
  acceptanceCriteria?: string[];
  milestones?: Array<{ id?: string; title: string; done?: boolean }>;
  completedMilestones?: string[];
  addMilestones?: string[];
  priority?: TaskPriority;
  progress?: number;
  status?: TaskStatus;
  lastSummary?: string;
  windowId?: string | null;
  windowApp?: string | null;
  windowTitle?: string | null;
  chatTitle?: string | null;
  chatPanel?: string | null;
  projectPath?: string | null;
  currentBlocker?: string | null;
  nextPlannedAction?: string | null;
  schedule?: {
    enabled?: boolean;
    mode?: 'interval' | 'cron' | 'once';
    intervalMinutes?: number;
    cron?: string;
    runAt?: string;
    maxChecks?: number;
  };
}

interface PersistedTasksFile {
  nextSeq: number;
  tasks: AgentTask[];
}

const MAX_ACTIVITY_ENTRIES = 80;
const PRIORITY_RANK: Record<TaskPriority, number> = { high: 0, normal: 1, low: 2 };
const MEANINGFUL_PROGRESS_KINDS = new Set<TaskActivityEntry['kind']>([
  'created',
  'instructed_window',
  'milestone_done',
  'review_result',
  'user_answered',
  'user_updated',
  'resumed',
]);

function parseValidIsoMs(iso?: string): number | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function formatAgeCompact(ms: number): string {
  const safeMs = Math.max(0, ms);
  const mins = Math.floor(safeMs / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function getTaskLastTouchMs(task: AgentTask, fallbackNowMs: number): number {
  const candidates = [
    parseValidIsoMs(task.updatedAt),
    parseValidIsoMs(task.schedule.lastCheckAt),
    task.status === 'waiting_user' ? parseValidIsoMs(task.pendingQuestion?.askedAt) : null,
  ].filter((v): v is number => v !== null);
  if (candidates.length > 0) return Math.max(...candidates);
  return parseValidIsoMs(task.createdAt) ?? fallbackNowMs;
}

function getTaskProgressIdleMs(task: AgentTask, nowMs: number, lastTouchMs: number): number {
  const baseIdleMs = Math.max(0, nowMs - lastTouchMs);
  const createdMs = parseValidIsoMs(task.createdAt);
  if (createdMs === null || createdMs > lastTouchMs + 1_000) {
    return baseIdleMs;
  }
  let latestMeaningfulMs: number | null = null;
  for (const act of task.activity) {
    if (!MEANINGFUL_PROGRESS_KINDS.has(act.kind)) continue;
    const ts = parseValidIsoMs(act.timestamp);
    if (ts !== null && (latestMeaningfulMs === null || ts > latestMeaningfulMs)) {
      latestMeaningfulMs = ts;
    }
  }
  if (latestMeaningfulMs !== null && latestMeaningfulMs < lastTouchMs) {
    return Math.max(baseIdleMs, nowMs - latestMeaningfulMs);
  }
  return baseIdleMs;
}

function getTaskEarliestReferenceIso(task: AgentTask): string {
  const candidates = [
    parseValidIsoMs(task.createdAt),
    parseValidIsoMs(task.updatedAt),
    parseValidIsoMs(task.schedule.lastCheckAt),
  ].filter((v): v is number => v !== null);
  if (candidates.length === 0) return task.createdAt;
  return new Date(Math.min(...candidates)).toISOString();
}

/**
 * Returns a stable workspace/window label for persistence on AgentTask so we never
 * reuse a transient active-tab title (e.g. VS Code's "<Chat Tab> — sword-game")
 * as a chat identity or pollute sibling tasks with whichever tab was focused last.
 */
function stableWindowTitle(win: WindowEntry): string {
  if (win.agentKind === 'vscode') {
    if (win.projectName?.trim()) return win.projectName.trim();
    if (win.projectPath?.trim()) {
      const base = path.basename(win.projectPath.replace(/\/+$/, ''));
      if (base) return base;
    }
    const segments = win.title
      .split(/\s+[—–]\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length >= 2) {
      const last = segments[segments.length - 1];
      if (!/^(?:visual studio code|code(?:\s*-\s*insiders)?)$/i.test(last)) return last;
      if (segments.length >= 3) return segments[segments.length - 2];
    }
  }
  return win.title;
}

export function computeTaskNextCheckAt(schedule: TaskSchedule, from = new Date(), overrideMinutes?: number): string | undefined {
  if (!schedule.enabled) return undefined;
  if (overrideMinutes && overrideMinutes > 0) {
    return new Date(from.getTime() + overrideMinutes * 60_000).toISOString();
  }
  if (schedule.mode === 'interval') {
    const mins = Math.max(1, schedule.intervalMinutes ?? 10);
    return new Date(from.getTime() + mins * 60_000).toISOString();
  }
  if (schedule.mode === 'cron' && schedule.cron) {
    return computeNextCronDate(schedule.cron, from)?.toISOString();
  }
  if (schedule.mode === 'once' && schedule.runAt) {
    const t = new Date(schedule.runAt).getTime();
    if (Number.isFinite(t) && t > from.getTime()) return new Date(t).toISOString();
  }
  return undefined;
}

export class TaskOrchestrator extends EventEmitter {
  private readonly paths: StewardPaths;
  private readonly control: ControlManager;
  private readonly inventory: WindowInventory;
  private readonly relay: RelayEngine;
  private readonly store: AuditAndJournalStore;
  private callbacks: TaskOrchestratorCallbacks;

  private tasks: AgentTask[] = [];
  private nextSeq = 1;
  private timer: NodeJS.Timeout | null = null;
  private readonly checkingTaskIds = new Set<string>();
  private readonly pendingRecheckAfterCurrent = new Set<string>();
  private readonly activeWindowLocks = new Map<string, string>(); // windowKey -> taskId currently checking
  private readonly activeProjectLocks = new Map<string, string>(); // projectKey -> taskId currently checking
  private readonly windowBusyOwner = new Map<string, { taskId: string; sinceMs: number }>(); // windowId -> task that last relayed
  private readonly projectBusyOwner = new Map<string, { taskId: string; sinceMs: number }>(); // projectKey -> task currently owning folder
  private readonly resourceHandoffs = new Map<string, ResourceHandoffNote>(); // windowKey/projectKey -> last handoff note
  private readonly windowEventDebounce = new Map<string, NodeJS.Timeout>();
  private readonly wakeupTimers = new Set<NodeJS.Timeout>();
  private readonly lastWindowLiveUpdateMs = new Map<string, number>();
  private readonly lastObservedContentHash = new Map<string, string>();
  private readonly dirtyTaskIds = new Set<string>();
  private readonly deletedTaskIds = new Set<string>();
  private deltaFlushTimer: NodeJS.Timeout | null = null;
  private batchDepth = 0;
  private saveChain: Promise<void> = Promise.resolve();
  private relayChain: Promise<void> = Promise.resolve();
  private readonly deltaBatchMs: number;
  private readonly windowCooldownMs: number;
  private readonly windowDebounceMs: number;
  private readonly stalePolicy: StaleTaskPolicy;
  private lastStaleSweepMs = 0;

  constructor(
    paths: StewardPaths,
    control: ControlManager,
    inventory: WindowInventory,
    relay: RelayEngine,
    store: AuditAndJournalStore,
    callbacks: TaskOrchestratorCallbacks,
    options: TaskOrchestratorOptions = {},
  ) {
    super();
    this.paths = paths;
    this.control = control;
    this.inventory = inventory;
    this.relay = relay;
    this.store = store;
    this.callbacks = callbacks;
    this.deltaBatchMs = Math.max(0, options.deltaBatchMs ?? 40);
    this.windowCooldownMs = Math.max(0, options.windowCooldownMs ?? 20_000);
    this.windowDebounceMs = Math.max(0, options.windowDebounceMs ?? 2_500);
    this.stalePolicy = { ...DEFAULT_STALE_TASK_POLICY, ...(options.stalePolicy ?? {}) };
  }

  public setCallbacks(callbacks: Partial<TaskOrchestratorCallbacks>): void {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  public async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.paths.tasksPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedTasksFile>;
      if (Array.isArray(parsed.tasks)) {
        this.tasks = parsed.tasks.map((t) => ({
          ...t,
          isChecking: false,
          milestones: Array.isArray(t.milestones) ? t.milestones : [],
          acceptanceCriteria: Array.isArray(t.acceptanceCriteria) ? t.acceptanceCriteria : [],
          activity: Array.isArray(t.activity) ? t.activity : [],
        }));
      }
      if (typeof parsed.nextSeq === 'number' && parsed.nextSeq >= 1) {
        this.nextSeq = parsed.nextSeq;
      } else {
        this.nextSeq = this.tasks.length + 1;
      }
      this.recomputeWindowQueues();
    } catch {
      this.tasks = [];
      this.nextSeq = 1;
    }
  }

  private markTaskDirty(taskId: string): void {
    this.deletedTaskIds.delete(taskId);
    this.dirtyTaskIds.add(taskId);
  }

  private markTaskDeleted(taskId: string): void {
    this.dirtyTaskIds.delete(taskId);
    this.deletedTaskIds.add(taskId);
  }

  public flushPendingDeltas(): TaskDelta | null {
    if (this.deltaFlushTimer) {
      clearTimeout(this.deltaFlushTimer);
      this.deltaFlushTimer = null;
    }
    if (this.dirtyTaskIds.size === 0 && this.deletedTaskIds.size === 0) {
      return null;
    }
    const updated: AgentTask[] = [];
    for (const id of this.dirtyTaskIds) {
      const found = this.tasks.find((t) => t.id === id);
      if (found) updated.push(this.cloneTask(found));
    }
    const deletedIds = Array.from(this.deletedTaskIds);
    this.dirtyTaskIds.clear();
    this.deletedTaskIds.clear();

    if (updated.length === 0 && deletedIds.length === 0) {
      return null;
    }

    const delta: TaskDelta = { updated, deletedIds };
    this.emit('tasks_delta', delta);
    this.callbacks.onTasksDelta?.(delta);
    for (const task of updated) {
      this.emit('task_updated', task);
      this.callbacks.onTaskUpdated?.(task);
    }
    return delta;
  }

  private scheduleDeltaFlush(immediate = false): void {
    if (this.batchDepth > 0) return;
    if (immediate || this.deltaBatchMs === 0) {
      this.flushPendingDeltas();
      return;
    }
    if (this.deltaFlushTimer) return;
    this.deltaFlushTimer = setTimeout(() => {
      this.deltaFlushTimer = null;
      this.flushPendingDeltas();
    }, this.deltaBatchMs);
  }

  private async save(options: { immediateFlush?: boolean } = {}): Promise<void> {
    this.recomputeWindowQueues();
    const snapshot = JSON.stringify(
      {
        nextSeq: this.nextSeq,
        tasks: this.tasks,
      } satisfies PersistedTasksFile,
      null,
      2,
    ) + '\n';

    const writeOp = this.saveChain.then(
      async () => {
        const tmpPath = `${this.paths.tasksPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
        try {
          await fs.writeFile(tmpPath, snapshot, 'utf8');
          await fs.rename(tmpPath, this.paths.tasksPath);
        } catch {
          await fs.unlink(tmpPath).catch(() => undefined);
          await fs.writeFile(this.paths.tasksPath, snapshot, 'utf8');
        }
      },
      async () => {
        await fs.writeFile(this.paths.tasksPath, snapshot, 'utf8');
      },
    );
    this.saveChain = writeOp.catch(() => undefined);
    await writeOp;

    this.callbacks.onTasksChanged?.(this.list());
    this.scheduleDeltaFlush(options.immediateFlush ?? true);
  }

  private emitTaskUpdate(task: AgentTask, options: { immediate?: boolean } = {}): void {
    this.markTaskDirty(task.id);
    this.scheduleDeltaFlush(options.immediate ?? false);
  }

  private cloneTask(task: AgentTask): AgentTask {
    return {
      ...task,
      acceptanceCriteria: [...task.acceptanceCriteria],
      milestones: task.milestones.map((m) => ({ ...m })),
      schedule: { ...task.schedule },
      pendingQuestion: task.pendingQuestion
        ? { ...task.pendingQuestion, options: task.pendingQuestion.options.map((o) => ({ ...o })) }
        : undefined,
      activity: task.activity.map((a) => ({ ...a })),
    };
  }

  private windowKeyForTask(task: AgentTask): string | null {
    if (task.windowId) return `id:${task.windowId}`;
    if (task.windowApp && task.projectPath) {
      return `app:${task.windowApp.toLowerCase()}::proj:${task.projectPath.replace(/\/+$/, '').toLowerCase()}`;
    }
    if (task.windowApp) return `app:${task.windowApp.toLowerCase()}`;
    return null;
  }

  private projectKeyForTask(task: AgentTask): string | null {
    const raw = task.projectPath?.trim();
    if (!raw) return null;
    return `proj:${raw.replace(/\/+$/, '').toLowerCase()}`;
  }

  private recordResourceHandoff(task: AgentTask, note: string): void {
    const trimmed = note.trim();
    if (!trimmed) return;
    task.handoffNote = trimmed.slice(0, 280);
    const handoff: ResourceHandoffNote = {
      fromTaskId: task.id,
      fromShortId: task.shortId,
      fromTitle: task.title,
      note: task.handoffNote,
      at: new Date().toISOString(),
    };
    const winKey = this.windowKeyForTask(task);
    const projKey = this.projectKeyForTask(task);
    if (winKey) this.resourceHandoffs.set(winKey, handoff);
    if (projKey) this.resourceHandoffs.set(projKey, handoff);
  }

  private releaseTaskResourcesAndWakeWaiters(task: AgentTask, handoffSummary?: string, triggerAutoWake = true): void {
    if (handoffSummary) {
      this.recordResourceHandoff(task, handoffSummary);
    }
    for (const [winId, owner] of this.windowBusyOwner.entries()) {
      if (owner.taskId === task.id) this.windowBusyOwner.delete(winId);
    }
    for (const [projKey, owner] of this.projectBusyOwner.entries()) {
      if (owner.taskId === task.id) this.projectBusyOwner.delete(projKey);
    }

    const waiters = this.tasks.filter(
      (t) =>
        t.id !== task.id &&
        t.waitingOnTaskId === task.id &&
        (t.status === 'active' || t.status === 'blocked') &&
        t.schedule.enabled,
    );
    if (waiters.length === 0) return;

    waiters.sort((a, b) => {
      const pa = PRIORITY_RANK[a.priority] ?? 1;
      const pb = PRIORITY_RANK[b.priority] ?? 1;
      if (pa !== pb) return pa - pb;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

    for (const w of waiters) {
      w.waitingOnTaskId = undefined;
      w.waitingOnTaskShortId = undefined;
      w.waitingOnReason = undefined;
      w.schedule.nextCheckAt = new Date().toISOString();
      this.appendActivity(w, {
        kind: 'observation',
        summary: `${task.shortId} released shared resource — ready to resume`,
      });
      this.markTaskDirty(w.id);
    }

    if (triggerAutoWake) {
      const nextWaiter = waiters[0];
      if (nextWaiter && !this.checkingTaskIds.has(nextWaiter.id)) {
        const timer = setTimeout(() => {
          this.wakeupTimers.delete(timer);
          void this.runCheck(nextWaiter.id, 'resource_freed');
        }, 40);
        this.wakeupTimers.add(timer);
      }
    }
  }

  private recomputeWindowQueues(): void {
    const prevPositions = new Map<string, number | undefined>();
    for (const t of this.tasks) {
      prevPositions.set(t.id, t.queuePosition);
      t.queuePosition = undefined;
    }

    const byWindow = new Map<string, AgentTask[]>();
    for (const t of this.tasks) {
      if (t.status === 'completed' || t.status === 'failed' || t.status === 'paused' || t.status === 'stale') continue;
      const key = this.windowKeyForTask(t);
      if (!key) continue;
      const arr = byWindow.get(key) ?? [];
      arr.push(t);
      byWindow.set(key, arr);
    }

    for (const group of byWindow.values()) {
      if (group.length < 2) continue;
      group.sort((a, b) => {
        const pa = PRIORITY_RANK[a.priority] ?? 1;
        const pb = PRIORITY_RANK[b.priority] ?? 1;
        if (pa !== pb) return pa - pb;
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      });
      group.forEach((t, idx) => {
        t.queuePosition = idx + 1;
      });
    }

    for (const t of this.tasks) {
      if (prevPositions.get(t.id) !== t.queuePosition) {
        this.markTaskDirty(t.id);
      }
    }
  }

  public list(): AgentTask[] {
    return this.tasks.map((t) => this.cloneTask(t));
  }

  public get(idOrRef: string): AgentTask | undefined {
    const found = this.findTaskMutable(idOrRef);
    return found ? this.cloneTask(found) : undefined;
  }

  private findTaskMutable(ref: string): AgentTask | undefined {
    const cleaned = ref.trim();
    if (!cleaned) return undefined;
    const normalizedShort = cleaned.replace(/^#/, '').toUpperCase();
    const byExact = this.tasks.find((t) => t.id === cleaned || t.shortId.toUpperCase() === normalizedShort);
    if (byExact) return byExact;

    const lower = cleaned.toLowerCase();
    const activeMatch = this.tasks.find(
      (t) => t.status !== 'completed' && t.status !== 'failed' && t.status !== 'stale' && t.title.toLowerCase().includes(lower),
    );
    if (activeMatch) return activeMatch;
    return this.tasks.find((t) => t.title.toLowerCase().includes(lower));
  }

  private matchWindowByCriteria(criteria: {
    windowId?: string;
    windowApp?: string;
    windowTitle?: string;
    projectPath?: string;
  }): WindowEntry | null {
    const wins = this.inventory.getWindows();
    if (criteria.windowId) {
      const exact = wins.find((w) => w.id === criteria.windowId);
      if (exact) {
        const appOk = !criteria.windowApp || appsMatch(criteria.windowApp, exact.app);
        const projOk =
          !criteria.projectPath ||
          !exact.projectPath ||
          pathsMatchRepo(exact.projectPath, criteria.projectPath);
        if (appOk && projOk) return exact;
      }
    }

    if (criteria.windowApp) {
      const appMatches = wins.filter((w) => appsMatch(criteria.windowApp!, w.app));
      if (criteria.projectPath) {
        const byProject = appMatches.find(
          (w) => w.projectPath && pathsMatchRepo(w.projectPath, criteria.projectPath!),
        );
        if (byProject) return byProject;
      }
      if (criteria.windowTitle) {
        const titleLower = criteria.windowTitle.toLowerCase();
        const byTitle = appMatches.find((w) => w.title.toLowerCase().includes(titleLower));
        if (byTitle) return byTitle;
      }
      // Only fall back to an app-name-only match when unambiguous (strictly 1 window of that app)
      // AND we weren't specifically constrained to a different projectPath/windowTitle.
      if (appMatches.length === 1 && !criteria.projectPath && !criteria.windowTitle) {
        return appMatches[0];
      }
      if (criteria.projectPath || criteria.windowTitle || criteria.windowId) {
        // Never hijack a sibling window of a multi-window app (e.g. another VS Code window)
        return null;
      }
    }

    if (criteria.projectPath) {
      const projMatches = wins.filter(
        (w) => w.projectPath && pathsMatchRepo(w.projectPath, criteria.projectPath!) && w.isAgentApp,
      );
      if (projMatches.length === 1) return projMatches[0];
    }
    return null;
  }

  /**
   * Resolves the live WindowEntry associated with a task, matching by windowId first and
   * gracefully falling back to windowApp + projectPath / title if the OS window ID changed.
   * Never silently rebinds to an unrelated sibling window of a multi-window app.
   */
  public resolveTaskWindow(task: AgentTask): WindowEntry | null {
    return this.matchWindowByCriteria({
      windowId: task.windowId,
      windowApp: task.windowApp,
      windowTitle: task.windowTitle,
      projectPath: task.projectPath,
    });
  }

  private appendActivity(task: AgentTask, entry: Omit<TaskActivityEntry, 'id' | 'timestamp'>): TaskActivityEntry {
    const full: TaskActivityEntry = {
      id: `act_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    task.activity.push(full);
    if (task.activity.length > MAX_ACTIVITY_ENTRIES) {
      task.activity.splice(0, task.activity.length - MAX_ACTIVITY_ENTRIES);
    }
    task.updatedAt = full.timestamp;
    return full;
  }

  public async createTask(input: CreateTaskInput): Promise<AgentTask> {
    const now = new Date();
    const nowIso = now.toISOString();
    const shortId = `T${this.nextSeq++}`;

    // Resolve bound window metadata if provided (strictly disambiguating multi-window apps)
    const resolvedWin = this.matchWindowByCriteria({
      windowId: input.windowId,
      windowApp: input.windowApp,
      windowTitle: input.windowTitle,
      projectPath: input.projectPath,
    });

    const mode = input.schedule?.mode ?? (input.schedule?.cron ? 'cron' : input.schedule?.runAt ? 'once' : 'interval');
    const schedule: TaskSchedule = {
      enabled: input.schedule?.enabled ?? true,
      mode,
      intervalMinutes: mode === 'interval' ? Math.max(1, input.schedule?.intervalMinutes ?? 10) : input.schedule?.intervalMinutes,
      cron: input.schedule?.cron,
      runAt: input.schedule?.runAt,
      checkCount: 0,
      maxChecks: input.schedule?.maxChecks,
    };
    schedule.nextCheckAt = computeTaskNextCheckAt(schedule, now);

    const acceptanceCriteria = (input.acceptanceCriteria ?? []).map((c) => c.trim()).filter(Boolean);
    const explicitMilestones: TaskMilestone[] = (input.milestones ?? [])
      .filter((m) => m.trim().length > 0)
      .map((m, idx) => ({
        id: `ms_${Date.now()}_${idx + 1}`,
        title: m.trim(),
        done: false,
      }));
    const milestones = seedMilestonesFromCriteria(
      explicitMilestones,
      acceptanceCriteria,
      (idx) => `ms_${Date.now()}_${idx + 1}`,
    );

    const objective = (input.objective ?? input.title).trim();
    const instructions = (input.instructions ?? objective).trim();

    const task: AgentTask = {
      id: `task_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      shortId,
      title: input.title.trim().slice(0, 120),
      objective,
      instructions,
      acceptanceCriteria,
      status: 'active',
      priority: input.priority ?? 'normal',
      progress: 0,
      milestones,
      windowId: resolvedWin?.id ?? input.windowId,
      windowApp: resolvedWin?.app ?? input.windowApp,
      windowTitle: resolvedWin ? stableWindowTitle(resolvedWin) : input.windowTitle,
      chatTitle: sanitizeBoundChatTitle(input.chatTitle),
      chatPanel: normalizeChatPanel(input.chatPanel),
      projectPath: resolvedWin?.projectPath ?? input.projectPath,
      isChecking: false,
      schedule,
      nextPlannedAction: input.nextPlannedAction ?? 'Inspect current state and begin driving objective',
      lastSummary: 'Delegated to Steward — autonomous ownership active.',
      activity: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const chatLabel = task.chatTitle
      ? ` [chat: "${task.chatTitle}"${task.chatPanel ? ` (${task.chatPanel})` : ''}]`
      : '';
    this.appendActivity(task, {
      kind: 'created',
      summary: `Took ownership of "${task.title}"`,
      detail: task.windowApp
        ? `Bound to ${task.windowApp}${task.windowTitle ? ` (${task.windowTitle})` : ''}${chatLabel}. Cadence: ${this.describeSchedule(task.schedule)}.`
        : `Cadence: ${this.describeSchedule(task.schedule)}.`,
      windowId: task.windowId,
      windowApp: task.windowApp,
    });

    this.tasks.unshift(task);
    this.markTaskDirty(task.id);
    await this.save();

    if (task.projectPath && task.windowApp) {
      await this.store.upsertProjectMemory({
        name: path.basename(task.projectPath.replace(/\/+$/, '')) || task.projectPath,
        projectPath: task.projectPath,
        tool: task.windowApp,
        branch: resolvedWin?.gitBranch,
        rootEntries: resolvedWin?.rootEntries,
        state: `task ${task.shortId}`,
        explicit: true,
      });
    }

    await this.store.logAudit({
      actor: 'agent',
      action: 'task_created',
      target: `${task.shortId}: ${task.title}`,
      summary: `Created autonomous task ${task.shortId} (${this.describeSchedule(task.schedule)})`,
      details: { taskId: task.id, windowId: task.windowId, windowApp: task.windowApp },
      outcome: 'ok',
      controlState: this.control.getState(),
    });

    return this.cloneTask(task);
  }

  public async updateTask(idOrRef: string, patch: UpdateTaskInput): Promise<AgentTask | null> {
    const task = this.findTaskMutable(idOrRef);
    if (!task) return null;

    const changedParts: string[] = [];
    if (patch.title !== undefined && patch.title.trim()) {
      task.title = patch.title.trim().slice(0, 120);
      changedParts.push('title');
    }
    if (patch.objective !== undefined && patch.objective.trim()) {
      task.objective = patch.objective.trim();
      changedParts.push('objective');
    }
    if (patch.instructions !== undefined) {
      task.instructions = patch.instructions.trim();
      changedParts.push('instructions');
    }
    if (patch.acceptanceCriteria !== undefined) {
      task.acceptanceCriteria = patch.acceptanceCriteria.map((c) => c.trim()).filter(Boolean);
      changedParts.push('acceptance criteria');
    }
    const nowIso = new Date().toISOString();
    let milestonesChanged = false;
    if (patch.milestones !== undefined) {
      const prevById = new Map(task.milestones.map((m) => [m.id, m]));
      const prevByTitle = new Map(task.milestones.map((m) => [m.title.toLowerCase(), m]));
      task.milestones = patch.milestones
        .filter((m) => m.title.trim().length > 0)
        .map((m, idx) => {
          const prev = (m.id ? prevById.get(m.id) : undefined) ?? prevByTitle.get(m.title.trim().toLowerCase());
          const done = Boolean(m.done);
          return {
            id: m.id || prev?.id || `ms_${Date.now()}_${idx + 1}`,
            title: m.title.trim(),
            done,
            completedAt: done ? (prev?.completedAt ?? nowIso) : undefined,
          };
        });
      milestonesChanged = true;
      changedParts.push('milestones');
    }
    if (patch.addMilestones && patch.addMilestones.length > 0) {
      for (const title of patch.addMilestones) {
        const cleanTitle = title.trim();
        if (!cleanTitle) continue;
        if (!task.milestones.some((m) => m.title.toLowerCase() === cleanTitle.toLowerCase())) {
          task.milestones.push({
            id: `ms_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
            title: cleanTitle,
            done: false,
          });
          milestonesChanged = true;
        }
      }
      if (milestonesChanged && !changedParts.includes('milestones')) {
        changedParts.push('milestones');
      }
    }
    if (patch.completedMilestones && patch.completedMilestones.length > 0) {
      for (const completedTitle of patch.completedMilestones) {
        const lower = completedTitle.trim().toLowerCase();
        if (!lower) continue;
        const match = task.milestones.find(
          (m) =>
            !m.done &&
            (m.title.toLowerCase() === lower ||
              m.title.toLowerCase().includes(lower) ||
              lower.includes(m.title.toLowerCase())),
        );
        if (match) {
          match.done = true;
          match.completedAt = nowIso;
          milestonesChanged = true;
          this.appendActivity(task, {
            kind: 'milestone_done',
            summary: `Completed milestone: ${match.title}`,
          });
        }
      }
      if (milestonesChanged && !changedParts.includes('milestones')) {
        changedParts.push('milestones');
      }
    }
    if (patch.priority !== undefined) {
      task.priority = patch.priority;
      changedParts.push(`priority=${patch.priority}`);
    }
    if (patch.lastSummary !== undefined && patch.lastSummary.trim()) {
      task.lastSummary = patch.lastSummary.trim();
      changedParts.push('summary');
    }
    if (patch.status !== undefined) {
      task.status = patch.status;
      if (patch.status === 'completed') {
        task.completedAt = nowIso;
        task.progress = 100;
        task.schedule.enabled = false;
        task.schedule.nextCheckAt = undefined;
        task.currentBlocker = undefined;
        task.pendingQuestion = undefined;
        task.staleNote = undefined;
        task.staleReason = undefined;
        task.staleAt = undefined;
        for (const m of task.milestones) {
          if (!m.done) {
            m.done = true;
            m.completedAt = nowIso;
          }
        }
      } else if (patch.status === 'stale') {
        task.staleAt = nowIso;
        task.staleReason = task.staleReason ?? 'abandoned';
        task.schedule.enabled = false;
        task.schedule.nextCheckAt = undefined;
        task.currentBlocker = undefined;
        task.pendingQuestion = undefined;
        task.waitingOnTaskId = undefined;
        task.waitingOnTaskShortId = undefined;
        task.waitingOnReason = undefined;
      } else if (patch.status === 'active') {
        task.staleNote = undefined;
        task.staleReason = undefined;
        task.staleAt = undefined;
      }
      changedParts.push(`status=${patch.status}`);
    }
    if (patch.progress !== undefined && Number.isFinite(patch.progress)) {
      task.progress = computeTaskProgress({
        status: task.status,
        milestones: task.milestones,
        acceptanceCriteria: task.acceptanceCriteria,
        activity: task.activity,
        checkCount: task.schedule.checkCount,
        currentProgress: task.progress,
        explicitProgress: patch.progress,
        allowDecrease: true,
      });
      changedParts.push(`progress=${task.progress}%`);
    } else if (milestonesChanged && task.milestones.length > 0 && task.status !== 'completed') {
      const doneCount = task.milestones.filter((m) => m.done).length;
      task.progress = Math.round((doneCount / task.milestones.length) * 100);
    }
    if (patch.windowId !== undefined) {
      if (patch.windowId === null || patch.windowId === '') {
        task.windowId = undefined;
        task.windowApp = undefined;
        task.windowTitle = undefined;
        if (patch.chatTitle === undefined) task.chatTitle = undefined;
        if (patch.chatPanel === undefined) task.chatPanel = undefined;
      } else {
        const win = this.inventory.getWindow(patch.windowId);
        task.windowId = patch.windowId;
        if (win) {
          task.windowApp = win.app;
          task.windowTitle = stableWindowTitle(win);
          if (win.projectPath) task.projectPath = win.projectPath;
        }
      }
      changedParts.push('window');
    } else if (patch.windowApp !== undefined) {
      if (patch.windowApp === null || patch.windowApp === '') {
        task.windowApp = undefined;
        task.windowId = undefined;
        task.windowTitle = undefined;
        if (patch.chatTitle === undefined) task.chatTitle = undefined;
        if (patch.chatPanel === undefined) task.chatPanel = undefined;
      } else {
        const win = this.matchWindowByCriteria({
          windowApp: patch.windowApp,
          windowTitle: patch.windowTitle ?? task.windowTitle,
          projectPath: patch.projectPath ?? task.projectPath,
        });
        task.windowApp = win?.app ?? patch.windowApp;
        if (win) {
          task.windowId = win.id;
          task.windowTitle = stableWindowTitle(win);
          if (win.projectPath) task.projectPath = win.projectPath;
        }
      }
      changedParts.push('window');
    }
    if (patch.windowTitle !== undefined) {
      task.windowTitle = patch.windowTitle ?? undefined;
    }
    if (patch.chatTitle !== undefined) {
      task.chatTitle = patch.chatTitle === null || patch.chatTitle === '' ? undefined : sanitizeBoundChatTitle(patch.chatTitle);
      changedParts.push('chat');
    }
    if (patch.chatPanel !== undefined) {
      task.chatPanel = patch.chatPanel === null || patch.chatPanel === '' ? undefined : normalizeChatPanel(patch.chatPanel);
      if (!changedParts.includes('chat')) changedParts.push('chat');
    }
    if (patch.projectPath !== undefined) {
      task.projectPath = patch.projectPath ?? undefined;
    }
    if (patch.currentBlocker !== undefined) {
      task.currentBlocker = patch.currentBlocker ?? undefined;
    }
    if (patch.nextPlannedAction !== undefined) {
      task.nextPlannedAction = patch.nextPlannedAction ?? undefined;
    }

    let scheduleChanged = false;
    if (patch.schedule) {
      scheduleChanged = true;
      const s = patch.schedule;
      if (s.enabled !== undefined) task.schedule.enabled = s.enabled;
      if (s.mode !== undefined) task.schedule.mode = s.mode;
      if (s.intervalMinutes !== undefined) task.schedule.intervalMinutes = Math.max(1, Math.min(1440, Math.round(s.intervalMinutes)));
      if (s.cron !== undefined) task.schedule.cron = s.cron;
      if (s.runAt !== undefined) task.schedule.runAt = s.runAt;
      if (s.maxChecks !== undefined) task.schedule.maxChecks = s.maxChecks;
      task.schedule.nextCheckAt =
        task.status === 'active' || task.status === 'blocked'
          ? computeTaskNextCheckAt(task.schedule, new Date())
          : undefined;
      changedParts.push(`schedule (${this.describeSchedule(task.schedule)})`);
    }

    if (changedParts.length > 0) {
      this.appendActivity(task, {
        kind: scheduleChanged && changedParts.length === 1 ? 'schedule_updated' : 'user_updated',
        summary: `Updated ${changedParts.join(', ')}`,
      });
    }

    if (patch.status === 'completed' || patch.status === 'stale') {
      this.releaseTaskResourcesAndWakeWaiters(
        task,
        task.lastSummary || (patch.status === 'stale' ? 'Moved to stale' : 'Objective completed'),
      );
    }

    this.markTaskDirty(task.id);
    await this.save();
    return this.cloneTask(task);
  }

  public async pauseTask(idOrRef: string, reason?: string): Promise<AgentTask | null> {
    const task = this.findTaskMutable(idOrRef);
    if (!task) return null;
    task.status = 'paused';
    task.schedule.enabled = false;
    task.schedule.nextCheckAt = undefined;
    task.staleNote = undefined;
    task.staleReason = undefined;
    task.staleAt = undefined;
    task.waitingOnTaskId = undefined;
    task.waitingOnTaskShortId = undefined;
    task.waitingOnReason = undefined;
    this.appendActivity(task, {
      kind: 'paused',
      summary: reason ? `Paused: ${reason}` : 'Paused autonomous checks',
    });
    this.releaseTaskResourcesAndWakeWaiters(task, reason ? `Paused: ${reason}` : task.lastSummary || 'Paused by user');
    this.markTaskDirty(task.id);
    await this.save();
    return this.cloneTask(task);
  }

  public async resumeTask(idOrRef: string, triggerSoon = false): Promise<AgentTask | null> {
    const task = this.findTaskMutable(idOrRef);
    if (!task) return null;
    task.status = 'active';
    task.currentBlocker = undefined;
    task.pendingQuestion = undefined;
    task.staleNote = undefined;
    task.staleReason = undefined;
    task.staleAt = undefined;
    task.completedAt = undefined;
    task.schedule.enabled = true;
    const now = new Date();
    task.schedule.nextCheckAt = triggerSoon
      ? new Date(now.getTime() + 5_000).toISOString()
      : computeTaskNextCheckAt(task.schedule, now);
    this.appendActivity(task, {
      kind: 'resumed',
      summary: `Resumed autonomous ownership (${this.describeSchedule(task.schedule)})`,
    });
    this.markTaskDirty(task.id);
    await this.save();
    return this.cloneTask(task);
  }

  public async markTaskStale(
    idOrRef: string,
    options: { reason: TaskStaleReason; note: string; detail?: string; now?: Date },
  ): Promise<AgentTask | null> {
    const task = this.findTaskMutable(idOrRef);
    if (!task) return null;
    if (task.status === 'completed' || task.status === 'failed') {
      return this.cloneTask(task);
    }
    const nowIso = (options.now ?? new Date()).toISOString();
    task.status = 'stale';
    task.staleReason = options.reason;
    task.staleAt = nowIso;
    task.staleNote = options.note;
    task.schedule.enabled = false;
    task.schedule.nextCheckAt = undefined;
    task.currentBlocker = undefined;
    task.pendingQuestion = undefined;
    task.waitingOnTaskId = undefined;
    task.waitingOnTaskShortId = undefined;
    task.waitingOnReason = undefined;
    if (!task.lastSummary?.trim()) {
      task.lastSummary = options.note;
    }
    this.appendActivity(task, {
      kind: 'stale',
      summary: options.note,
      detail: options.detail,
      windowId: task.windowId,
      windowApp: task.windowApp,
    });
    this.releaseTaskResourcesAndWakeWaiters(task, options.note);
    this.markTaskDirty(task.id);
    await this.save();
    await this.store
      .logAudit({
        actor: 'host',
        action: 'task_marked_stale',
        target: `${task.shortId}: ${task.title}`,
        summary: options.note,
        details: { taskId: task.id, reason: options.reason, progress: task.progress },
        outcome: 'ok',
        controlState: this.control.getState(),
      })
      .catch(() => undefined);
    return this.cloneTask(task);
  }

  public async completeTask(
    idOrRef: string,
    summary?: string,
    options?: { silent?: boolean; detail?: string },
  ): Promise<AgentTask | null> {
    const task = this.findTaskMutable(idOrRef);
    if (!task) return null;
    const nowIso = new Date().toISOString();
    task.status = 'completed';
    task.progress = 100;
    task.completedAt = nowIso;
    task.schedule.enabled = false;
    task.schedule.nextCheckAt = undefined;
    task.currentBlocker = undefined;
    task.pendingQuestion = undefined;
    task.staleNote = undefined;
    task.staleReason = undefined;
    task.staleAt = undefined;
    task.waitingOnTaskId = undefined;
    task.waitingOnTaskShortId = undefined;
    task.waitingOnReason = undefined;
    for (const m of task.milestones) {
      if (!m.done) {
        m.done = true;
        m.completedAt = nowIso;
      }
    }
    if (summary) task.lastSummary = summary;
    this.appendActivity(task, {
      kind: 'completed',
      summary: summary || 'Marked objective complete',
      detail: options?.detail,
    });
    this.releaseTaskResourcesAndWakeWaiters(task, summary || task.lastSummary || 'Objective completed');
    this.markTaskDirty(task.id);
    await this.save();
    if (!options?.silent) {
      this.callbacks.onNotify?.('task_completed', `Completed ${task.shortId}: ${task.title}`, task.lastSummary || 'Objective complete.', {
        taskId: task.id,
        windowId: task.windowId,
      });
    }
    return this.cloneTask(task);
  }

  /**
   * Quietly resolves a waiting_user/blocked task when a live state check confirms
   * the user already handled the pending item themselves.
   */
  public async autoResolvePendingTask(
    idOrRef: string,
    options: { mode: 'complete' | 'resume'; note: string; detail?: string },
  ): Promise<AgentTask | null> {
    const task = this.findTaskMutable(idOrRef);
    if (!task) return null;
    if (task.status === 'completed' || task.status === 'failed') {
      return this.cloneTask(task);
    }

    if (options.mode === 'complete') {
      return this.completeTask(task.id, options.note, { silent: true, detail: options.detail });
    }

    task.pendingQuestion = undefined;
    task.currentBlocker = undefined;
    task.staleNote = undefined;
    task.staleReason = undefined;
    task.staleAt = undefined;
    task.status = 'active';
    task.schedule.enabled = true;
    task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date());
    task.lastSummary = options.note;
    this.appendActivity(task, {
      kind: 'observation',
      summary: options.note,
      detail: options.detail,
    });
    this.markTaskDirty(task.id);
    await this.save();
    return this.cloneTask(task);
  }

  public async deleteTask(idOrRef: string): Promise<boolean> {
    const task = this.findTaskMutable(idOrRef);
    if (!task) return false;
    this.tasks = this.tasks.filter((t) => t.id !== task.id);
    this.markTaskDeleted(task.id);
    this.releaseTaskResourcesAndWakeWaiters(task, 'Task removed');
    await this.save();
    await this.store.logAudit({
      actor: 'phone',
      action: 'task_deleted',
      target: `${task.shortId}: ${task.title}`,
      summary: `Deleted task ${task.shortId}`,
      outcome: 'ok',
      controlState: this.control.getState(),
    });
    return true;
  }

  public async answerQuestion(
    idOrRef: string,
    answer: { selectedOptionIds?: string[]; customAnswer?: string; runImmediately?: boolean },
  ): Promise<AgentTask | null> {
    const task = this.findTaskMutable(idOrRef);
    if (!task) return null;

    const selectedLabels: string[] = [];
    const selectedValues: string[] = [];
    if (task.pendingQuestion && Array.isArray(answer.selectedOptionIds)) {
      for (const optId of answer.selectedOptionIds) {
        const match = task.pendingQuestion.options.find((o) => o.id === optId);
        if (match) {
          selectedLabels.push(match.label);
          selectedValues.push((match.value ?? match.label).trim());
        }
      }
    }
    const answerText = [
      selectedLabels.length > 0 ? selectedLabels.join(', ') : '',
      answer.customAnswer?.trim() ?? '',
    ]
      .filter(Boolean)
      .join(' — ');

    if (!answerText) return this.cloneTask(task);

    const isChatBindingQuestion = Boolean(task.pendingQuestion?.id.startsWith('tq_chat_'));
    if (isChatBindingQuestion) {
      const candidateChat =
        answer.customAnswer?.trim() ||
        selectedValues.find((v) => v && !v.startsWith('__')) ||
        '';
      const sanitizedChat = sanitizeBoundChatTitle(candidateChat);
      if (sanitizedChat) {
        task.chatTitle = sanitizedChat;
      }
    }

    const questionTitle = task.pendingQuestion?.question;
    task.pendingQuestion = undefined;
    task.currentBlocker = undefined;
    task.staleNote = undefined;
    task.staleReason = undefined;
    task.staleAt = undefined;
    task.status = 'active';
    task.schedule.enabled = true;
    task.instructions = `${task.instructions}\n\n[User decision${questionTitle ? ` on "${questionTitle}"` : ''}]: ${answerText}`.trim();
    task.lastSummary = `User answered: ${answerText}`;
    task.nextPlannedAction = `Apply user decision ("${answerText.slice(0, 80)}") and continue driving objective`;
    task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date(), 1);

    this.appendActivity(task, {
      kind: 'user_answered',
      summary: `User answered: ${answerText}`,
      detail: questionTitle ? `Question: ${questionTitle}` : undefined,
    });

    this.markTaskDirty(task.id);
    await this.save();

    if (answer.runImmediately !== false) {
      void this.runCheck(task.id, 'user_answered');
    }
    return this.cloneTask(task);
  }

  /**
   * Dismisses a stale or unwanted pending question / blocker so it stops nagging the user.
   * By default pauses the task cleanly until resumed; optionally keeps it active.
   */
  public async dismissTaskPrompt(
    idOrRef: string,
    options?: { pause?: boolean; reason?: string },
  ): Promise<AgentTask | null> {
    const task = this.findTaskMutable(idOrRef);
    if (!task) return null;
    const pause = options?.pause !== false;
    const hadQuestion = Boolean(task.pendingQuestion);
    const hadBlocker = Boolean(task.currentBlocker);
    task.pendingQuestion = undefined;
    task.currentBlocker = undefined;
    task.staleNote = undefined;
    task.staleReason = undefined;
    task.staleAt = undefined;
    if (pause && task.status !== 'completed' && task.status !== 'failed') {
      task.status = 'paused';
      task.schedule.nextCheckAt = undefined;
    } else if (task.status === 'waiting_user' || task.status === 'blocked') {
      task.status = 'active';
      task.schedule.enabled = true;
      task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date());
    }
    const reasonText =
      options?.reason?.trim() ||
      (pause
        ? hadQuestion || hadBlocker
          ? 'Dismissed prompt and paused task'
          : 'Paused task'
        : 'Dismissed stale prompt');
    task.lastSummary = reasonText;
    this.appendActivity(task, {
      kind: pause ? 'paused' : 'user_updated',
      summary: reasonText,
    });
    if (pause) {
      this.releaseTaskResourcesAndWakeWaiters(task, reasonText);
    }
    this.markTaskDirty(task.id);
    await this.save();
    return this.cloneTask(task);
  }

  /**
   * Captures a fast, bounded read-only snapshot of real Mac & git state for a task
   * so Steward can tell if the user already completed or closed the work directly.
   */
  private async gatherRealitySnapshot(
    task: AgentTask,
    resolvedWin: WindowEntry | null,
  ): Promise<TaskRealitySnapshot> {
    const checkedAt = new Date().toISOString();
    const boundWindowExpected = Boolean(task.windowId || task.windowApp);
    const boundWindowOpen = Boolean(resolvedWin);
    let projectExists: boolean | null = null;
    let gitBranch: string | undefined;
    let gitDirtyCount: number | undefined;
    const recentCommitsSinceLastUpdate: string[] = [];
    const summaryLines: string[] = [];

    if (boundWindowExpected) {
      if (resolvedWin) {
        if (resolvedWin.workspaceMismatch) {
          summaryLines.push(
            `Bound window ${resolvedWin.app} is open, but is currently showing a cross-workspace conversation${resolvedWin.activeChatTitle ? ` ("${resolvedWin.activeChatTitle}")` : ''}${resolvedWin.conversationWorkspace ? ` from ${resolvedWin.conversationWorkspace}` : ''} — status not attributed to this task.`,
          );
        } else {
          summaryLines.push(
            `Bound window ${resolvedWin.app} is open (status=${resolvedWin.status}${resolvedWin.activeChatTitle ? `, chat="${resolvedWin.activeChatTitle}"` : ''}${resolvedWin.gitBranch ? `, branch=${resolvedWin.gitBranch}` : ''}).`,
          );
        }
      } else {
        summaryLines.push(`Previously bound window (${task.windowApp || task.windowId}) is currently CLOSED.`);
      }
    }

    const projectDir = task.projectPath || resolvedWin?.projectPath;
    if (projectDir) {
      try {
        await fs.access(projectDir);
        projectExists = true;
      } catch {
        projectExists = false;
        summaryLines.push(`Project folder "${projectDir}" no longer exists on disk.`);
      }

      if (projectExists) {
        const sinceIso = task.pendingQuestion?.askedAt || task.schedule.lastCheckAt || task.updatedAt;
        try {
          const { stdout: branchOut } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
            cwd: projectDir,
            timeout: 2000,
          });
          gitBranch = branchOut.trim() || undefined;
        } catch {
          // Not a git repo or git unavailable
        }

        if (gitBranch) {
          try {
            const { stdout: statusOut } = await execFileAsync('git', ['status', '--short'], {
              cwd: projectDir,
              timeout: 2000,
            });
            const lines = statusOut
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean);
            gitDirtyCount = lines.length;
          } catch {
            // ignore
          }

          try {
            const { stdout: logOut } = await execFileAsync(
              'git',
              ['log', `--since=${sinceIso}`, '--pretty=format:%h %s (%cr)', '-n', '8'],
              { cwd: projectDir, timeout: 2000 },
            );
            for (const line of logOut.split('\n').map((l) => l.trim()).filter(Boolean)) {
              recentCommitsSinceLastUpdate.push(line);
            }
          } catch {
            // ignore
          }

          summaryLines.push(
            `Git repo (${projectDir}) on branch "${gitBranch}", ${gitDirtyCount ?? 0} uncommitted file(s), ${recentCommitsSinceLastUpdate.length} commit(s) since last task update.`,
          );
          if (recentCommitsSinceLastUpdate.length > 0) {
            summaryLines.push(`Recent commits: ${recentCommitsSinceLastUpdate.slice(0, 5).join(' | ')}`);
          }
        }
      }
    }

    return {
      checkedAt,
      boundWindowExpected,
      boundWindowOpen,
      projectExists,
      gitBranch,
      gitDirtyCount,
      recentCommitsSinceLastUpdate,
      summaryLines,
    };
  }

  /**
   * Inspects real local state (milestones, task thread, git repository, and live idle coding-agent chat)
   * to prove whether a task's work is genuinely finished before marking it complete or stale.
   */
  private async verifyTaskCompletionFromReality(
    task: AgentTask,
    resolvedWin: WindowEntry | null,
    effectiveWinStatus: WindowEntry['status'] | undefined,
  ): Promise<{ summary: string; detail: string; reason: string } | null> {
    // 1. All milestones already marked done with no blocker or pending question
    if (
      task.milestones.length > 0 &&
      task.milestones.every((m) => m.done) &&
      !task.currentBlocker &&
      !task.pendingQuestion
    ) {
      return {
        summary: 'Auto-completed: all milestones finished',
        detail: `All ${task.milestones.length} milestones are already marked done.`,
        reason: 'milestones_done',
      };
    }

    // 2. Task thread history (`task:<id>`)
    const threadMsgs = this.callbacks.getTaskChatHistory?.(task.id) ?? [];
    const askedAtIso = task.pendingQuestion?.askedAt || task.schedule.lastCheckAt || task.updatedAt;
    const askedAtMs = parseValidIsoMs(askedAtIso) ?? 0;

    if (threadMsgs.length > 0) {
      const laterUserDone = [...threadMsgs].reverse().find((m) => {
        if (m.role !== 'user') return false;
        const ts = parseValidIsoMs(m.timestamp);
        return ts !== null && ts >= askedAtMs && isUserCompletionReply(m.markdown);
      });
      if (laterUserDone) {
        return {
          summary: 'Auto-completed: confirmed done in task thread',
          detail: `User message confirmed completion: "${laterUserDone.markdown.slice(0, 140)}"`,
          reason: 'thread_user_done',
        };
      }

      const lastMsg = threadMsgs[threadMsgs.length - 1];
      if (
        lastMsg &&
        lastMsg.role === 'steward' &&
        !lastMsg.interactivePrompt &&
        !task.pendingQuestion &&
        !task.currentBlocker
      ) {
        const threadSignal = analyzeTaskChatOutcome({
          task,
          text: lastMsg.markdown,
          source: 'task_chat',
        });
        if (threadSignal.verifiedDone) {
          return {
            summary: threadSignal.summary
              ? `Auto-completed: ${threadSignal.summary}`
              : 'Auto-completed: verified complete in task thread',
            detail: `Latest Steward thread update confirmed completion: "${lastMsg.markdown.slice(0, 180)}"`,
            reason: 'thread_steward_done',
          };
        }
      }
    }

    // 3. Git repository real state (fast, local-only)
    const projectDir = task.projectPath || resolvedWin?.projectPath;
    const taskText = `${task.title}\n${task.objective}`;
    const taskGitIntent = detectGitQuestionIntent(taskText, {
      allTextForFiles: `${taskText}\n${task.instructions}\n${task.lastSummary ?? ''}`,
    });
    const taskIsGitOp = isGitIntent(taskGitIntent);
    const gitSinceIso =
      task.status === 'waiting_user' && task.pendingQuestion?.askedAt
        ? task.pendingQuestion.askedAt
        : getTaskEarliestReferenceIso(task);

    let gitSnap: GitRepoSnapshot | null = null;
    if (projectDir) {
      gitSnap = await inspectGitRepo(projectDir, gitSinceIso, taskGitIntent.mentionedPaths);
    }

    if (gitSnap && taskIsGitOp) {
      if (taskGitIntent.branchToDelete) {
        const exists = await gitBranchExists(gitSnap.rootDir, taskGitIntent.branchToDelete);
        if (exists === false) {
          return {
            summary: `Auto-completed: branch ${taskGitIntent.branchToDelete} already deleted`,
            detail: `Verified locally that branch ${taskGitIntent.branchToDelete} no longer exists.`,
            reason: 'git_branch_deleted',
          };
        }
      } else {
        const evalRes = evaluateGitResolution(taskGitIntent, gitSnap);
        if (evalRes.satisfied) {
          return {
            summary: `Auto-completed: ${evalRes.note}`,
            detail: evalRes.detail,
            reason: 'git_state_clean',
          };
        }
      }
    }

    if (
      gitSnap &&
      gitSnap.isClean &&
      !gitSnap.mergeOrRebaseInProgress &&
      gitSnap.recentCommitsSinceAsked.length > 0 &&
      !taskIsGitOp
    ) {
      const matchingCommit = findMatchingCompletionCommit(
        gitSnap.recentCommitsSinceAsked,
        `${task.title} ${task.objective}`,
      );
      if (matchingCommit) {
        return {
          summary: `Auto-completed: verified commit ${matchingCommit.sha} ("${matchingCommit.subject}")`,
          detail: `Clean git tree on ${gitSnap.branch} with matching commit ${matchingCommit.sha}: "${matchingCommit.subject}".`,
          reason: 'git_matching_commit',
        };
      }
    }

    // 4. Bound coding window / chat output when open and idle (strictly same workspace & bound chat)
    if (resolvedWin && effectiveWinStatus === 'idle' && !taskIsGitOp) {
      const prevCached = this.inventory.getCachedOutput(resolvedWin.id);
      const liveOutput = await this.inventory
        .readWindowOutput(resolvedWin.id, { allowOcr: false })
        .catch(() => prevCached ?? null);
      const freshWin = this.inventory.getWindow(resolvedWin.id) ?? resolvedWin;

      if (liveOutput && liveOutput.source !== 'none') {
        const observedChat = sanitizeBoundChatTitle(
          liveOutput.chatTitle ?? liveOutput.conversation?.chatTitle ?? freshWin.activeChatTitle,
        );
        const isWorkspaceMismatch = Boolean(liveOutput.workspaceMismatch || freshWin.workspaceMismatch);
        const isChatMismatch = Boolean(
          task.chatTitle &&
            ((observedChat && !chatTitlesMatch(task.chatTitle, observedChat)) ||
              (!observedChat && isIdeQuickActionKind(freshWin.agentKind))),
        );
        const winStatusNow = isWorkspaceMismatch || isChatMismatch ? null : liveOutput.status;
        const winChangedAfterQuestion =
          task.status !== 'waiting_user' ||
          (parseValidIsoMs(freshWin.lastChangedAt) ?? 0) > askedAtMs + 1_000;

        if (
          winStatusNow === 'idle' &&
          !liveOutput.waitingPrompt &&
          !liveOutput.errorSummary &&
          winChangedAfterQuestion
        ) {
          const signal = analyzeTaskChatOutcome({
            task,
            text: liveOutput.markdown,
            windowStatus: 'idle',
            source: 'window_reply',
          });
          const remainingMilestones =
            task.milestones.length > 0
              ? task.milestones.filter(
                  (m) =>
                    !m.done &&
                    !signal.matchedMilestones.some((t) => t.toLowerCase() === m.title.toLowerCase()),
                ).length
              : 0;
          const gitHasNoConflicts =
            !gitSnap || (!gitSnap.mergeOrRebaseInProgress && gitSnap.unmergedFiles.length === 0);
          const chatProvesDone =
            !signal.hasBlocker &&
            !signal.hasIncompleteSignal &&
            !signal.relayedWork &&
            gitHasNoConflicts &&
            (signal.verifiedDone ||
              (signal.hasPositiveDone &&
                (remainingMilestones === 0 || task.progress >= this.stalePolicy.highProgressThreshold)));

          if (chatProvesDone) {
            return {
              summary: signal.summary
                ? `Auto-completed: ${freshWin.app} finished — ${signal.summary}`
                : `Auto-completed: ${freshWin.app} is idle and confirmed work complete`,
              detail: `Verified ${freshWin.app} chat is idle with completion confirmation${gitSnap ? ` (git branch ${gitSnap.branch}, ${gitSnap.isClean ? 'clean tree' : `${gitSnap.dirtyFiles.length} edited file(s)`})` : ''}.`,
              reason: 'idle_chat_verified_done',
            };
          }
        }
      }
    }

    return null;
  }

  /**
   * Deterministic real-state cleanup sweep across active, paused, waiting_user, and blocked tasks.
   * Covers paused schedules, closed bound windows/apps, missing project directories, tasks stuck
   * at high progress with no new activity, long-inactive tasks, and idle agents whose work is finished.
   * Auto-completes when real state proves the work is done; otherwise marks `stale` and moves out of Active.
   */
  public async sweepStaleTasks(options?: {
    now?: Date;
    force?: boolean;
    taskIds?: string[];
    refreshWindows?: boolean;
    skipTaskIds?: Set<string>;
  }): Promise<StaleSweepResult> {
    const now = options?.now ?? new Date();
    const nowMs = now.getTime();
    this.lastStaleSweepMs = nowMs;

    if (options?.refreshWindows) {
      await this.inventory.refresh(false).catch(() => undefined);
    }

    const filterIds = options?.taskIds && options.taskIds.length > 0 ? new Set(options.taskIds) : null;
    const candidates = this.tasks.filter((t) => {
      if (t.status === 'completed' || t.status === 'failed' || t.status === 'stale') return false;
      if (this.checkingTaskIds.has(t.id)) return false;
      if (options?.skipTaskIds?.has(t.id)) return false;
      if (filterIds && !filterIds.has(t.id)) return false;
      return true;
    });

    const completed: AgentTask[] = [];
    const markedStale: AgentTask[] = [];
    const outcomes: StaleSweepOutcome[] = [];
    let checkedCount = 0;

    for (const candidate of candidates) {
      const task = this.findTaskMutable(candidate.id);
      if (!task || task.status === 'completed' || task.status === 'failed' || task.status === 'stale') {
        continue;
      }

      const resolvedWin = this.resolveTaskWindow(task);
      const boundWindowExpected = Boolean(task.windowId || task.windowApp);
      const windowMissing = boundWindowExpected && !resolvedWin;
      const effectiveWinStatus = this.effectiveWindowStatusForTask(task, resolvedWin);

      // Never touch a task whose bound coding agent is actively working right now
      if (effectiveWinStatus === 'working') {
        continue;
      }

      const lastTouchMs = getTaskLastTouchMs(task, nowMs);
      const ageMs = Math.max(0, nowMs - lastTouchMs);
      const progressIdleMs = getTaskProgressIdleMs(task, nowMs, lastTouchMs);

      const schedulePaused =
        !task.schedule.enabled || (task.status === 'active' && !task.schedule.nextCheckAt);
      const isPausedStatus = task.status === 'paused';

      let projectMissing = false;
      if (task.projectPath && ageMs >= this.stalePolicy.windowClosedPausedStaleMs) {
        try {
          await fs.access(task.projectPath);
        } catch {
          projectMissing = true;
        }
      }

      const triggerWindowClosedPaused =
        windowMissing &&
        (schedulePaused || isPausedStatus) &&
        ageMs >= this.stalePolicy.windowClosedPausedStaleMs;
      const triggerWindowClosed = windowMissing && ageMs >= this.stalePolicy.windowClosedStaleMs;
      const triggerSchedulePaused =
        (task.status === 'active' && schedulePaused && ageMs >= this.stalePolicy.pausedScheduleStaleMs) ||
        (isPausedStatus && ageMs >= this.stalePolicy.pausedTaskStaleMs);
      const triggerHighProgressStuck =
        task.progress >= this.stalePolicy.highProgressThreshold &&
        progressIdleMs >= this.stalePolicy.highProgressStaleMs;
      const triggerInactive = ageMs >= this.stalePolicy.inactiveStaleMs;

      const isStaleCandidate =
        projectMissing ||
        triggerWindowClosedPaused ||
        triggerWindowClosed ||
        triggerSchedulePaused ||
        triggerHighProgressStuck ||
        triggerInactive;

      const isIdleCompletionCandidate = Boolean(
        resolvedWin &&
          effectiveWinStatus === 'idle' &&
          (options?.force || ageMs >= this.stalePolicy.idleCompletionMinAgeMs),
      );

      if (!isStaleCandidate && !isIdleCompletionCandidate) {
        continue;
      }

      checkedCount += 1;

      // Always verify real state first before marking complete or stale
      const completionProof = await this.verifyTaskCompletionFromReality(
        task,
        resolvedWin,
        effectiveWinStatus,
      );
      if (completionProof) {
        const done = await this.completeTask(task.id, completionProof.summary, {
          silent: true,
          detail: completionProof.detail,
        });
        if (done) {
          completed.push(done);
          outcomes.push({
            task: done,
            action: 'completed',
            reason: completionProof.reason,
            note: completionProof.summary,
            detail: completionProof.detail,
          });
        }
        continue;
      }

      if (!isStaleCandidate) {
        continue;
      }

      // No proof of completion — decide clear stale reason & concise human-readable note
      let staleReason: TaskStaleReason;
      if (projectMissing) {
        staleReason = 'project_missing';
      } else if (triggerWindowClosedPaused || triggerWindowClosed) {
        staleReason = 'window_closed';
      } else if (triggerHighProgressStuck) {
        staleReason = 'high_progress_inactive';
      } else if (triggerSchedulePaused) {
        staleReason = 'schedule_paused';
      } else {
        staleReason = 'inactive';
      }

      const noteParts: string[] = [];
      if (projectMissing) {
        noteParts.push('Project folder missing');
      } else if (windowMissing) {
        noteParts.push(`${task.windowApp || 'Bound window'} closed`);
      }
      if (triggerHighProgressStuck) {
        noteParts.push(`Stuck at ${task.progress}%`);
      }
      if (schedulePaused || isPausedStatus) {
        noteParts.push('Schedule paused');
      }
      const displayAgeMs = triggerHighProgressStuck ? Math.max(ageMs, progressIdleMs) : ageMs;
      if (displayAgeMs >= 60_000) {
        noteParts.push(`No activity ${formatAgeCompact(displayAgeMs)}`);
      }
      const staleNote = noteParts.join(' · ') || 'No recent activity';
      const detail = `No completion proof found in git or chat (${staleNote}). Moved out of Active so you can complete, resume, or delete it.`;

      const staled = await this.markTaskStale(task.id, {
        reason: staleReason,
        note: staleNote,
        detail,
        now,
      });
      if (staled) {
        markedStale.push(staled);
        outcomes.push({
          task: staled,
          action: 'marked_stale',
          reason: staleReason,
          note: staleNote,
          detail,
        });
      }
    }

    return {
      checkedAt: now.toISOString(),
      checkedCount,
      completed,
      markedStale,
      outcomes,
    };
  }

  /**
   * Context-aware reconciliation: inspects stale `waiting_user` / `blocked` tasks via LLM reality check
   * AND sweeps all stale/abandoned/idle-completed tasks (paused schedules, closed windows, stuck high progress)
   * after startup (or offline gap) or after the user finishes working directly on their Mac.
   */
  public async reconcileStaleTasks(
    reason: 'reconcile_startup' | 'reconcile_human_return',
    options?: { staleAfterMs?: number; maxTasks?: number; force?: boolean; now?: Date },
  ): Promise<AgentTask[]> {
    const staleAfterMs = options?.staleAfterMs ?? (reason === 'reconcile_startup' ? 30 * 60_000 : 0);
    const maxTasks = options?.maxTasks ?? 4;
    const now = options?.now ?? new Date();
    const nowMs = now.getTime();

    const candidates = this.tasks.filter(
      (t) =>
        (t.status === 'waiting_user' || t.status === 'blocked') &&
        !this.checkingTaskIds.has(t.id),
    );

    const reconciledById = new Map<string, AgentTask>();
    for (const task of candidates) {
      if (reconciledById.size >= maxTasks) break;
      const refIso = task.pendingQuestion?.askedAt || task.schedule.lastCheckAt || task.updatedAt;
      const ageMs = Math.max(0, nowMs - new Date(refIso).getTime());
      const resolvedWin = this.resolveTaskWindow(task);
      const windowMissing = Boolean((task.windowId || task.windowApp) && !resolvedWin);

      let shouldRun = Boolean(options?.force);
      if (reason === 'reconcile_startup') {
        shouldRun = shouldRun || ageMs >= staleAfterMs || windowMissing;
      } else {
        // Human returned from Mac: check if window closed, git repo changed, or question has been sitting > 5 min
        if (windowMissing || ageMs >= 5 * 60_000) {
          shouldRun = true;
        } else if (task.projectPath || resolvedWin?.projectPath) {
          const snap = await this.gatherRealitySnapshot(task, resolvedWin);
          if (snap.recentCommitsSinceLastUpdate.length > 0 || snap.projectExists === false) {
            shouldRun = true;
          }
        }
      }

      if (!shouldRun) continue;

      if (windowMissing) {
        task.staleNote = `${task.windowApp || 'Bound window'} is closed — checking if still needed`;
        this.markTaskDirty(task.id);
        await this.save();
      }

      const updated = await this.runCheck(task.id, reason);
      if (updated) reconciledById.set(updated.id, updated);
    }

    // Follow up with deterministic real-state sweep covering active (paused schedule, closed window,
    // high progress stuck, idle finished), paused, and any unresolved multi-day waiting_user/blocked tasks
    const sweepRes = await this.sweepStaleTasks({
      now,
      force: options?.force,
    });
    for (const outcome of sweepRes.outcomes) {
      reconciledById.set(outcome.task.id, outcome.task);
    }

    return Array.from(reconciledById.values());
  }

  /**
   * Applies structured `[STEWARD_TASK_ACTION]` directives emitted during normal conversation.
   */
  public async applyDirectives(directives: TaskActionDirective[]): Promise<TaskUpdateSummary[]> {
    const summaries: TaskUpdateSummary[] = [];
    this.batchDepth += 1;

    try {
      for (const d of directives) {
        if (d.action === 'create') {
          const title = d.title || d.objective?.slice(0, 80) || 'Delegated objective';
          const created = await this.createTask({
            title,
            objective: d.objective ?? title,
            instructions: d.instructions ?? d.objective ?? title,
            acceptanceCriteria: d.acceptanceCriteria,
            milestones: d.milestones,
            priority: d.priority,
            windowId: d.windowId,
            windowApp: d.windowApp,
            chatTitle: d.chatTitle,
            chatPanel: d.chatPanel,
            projectPath: d.projectPath,
            nextPlannedAction: d.nextPlannedAction,
            schedule: {
              enabled: d.scheduleEnabled ?? true,
              mode: d.scheduleMode ?? (d.cron ? 'cron' : d.runAt ? 'once' : 'interval'),
              intervalMinutes: d.intervalMinutes ?? 10,
              cron: d.cron,
              runAt: d.runAt,
            },
          });
          summaries.push({
            taskId: created.id,
            shortId: created.shortId,
            title: created.title,
            action: 'created',
            status: created.status,
            progress: created.progress,
            nextCheckAt: created.schedule.nextCheckAt,
            windowApp: created.windowApp,
            summary: `Checking ${this.describeSchedule(created.schedule)}`,
          });
          if (d.runImmediately) {
            void this.runCheck(created.id, 'manual');
          }
          continue;
        }

        if (!d.taskRef) continue;
        const target = this.findTaskMutable(d.taskRef);
        if (!target) continue;

        if (d.action === 'pause') {
          const updated = await this.pauseTask(target.id, d.note);
          if (updated) {
            summaries.push({
              taskId: updated.id,
              shortId: updated.shortId,
              title: updated.title,
              action: 'paused',
              status: updated.status,
              progress: updated.progress,
              windowApp: updated.windowApp,
              summary: d.note || 'Paused checks',
            });
          }
        } else if (d.action === 'resume') {
          const updated = await this.resumeTask(target.id, Boolean(d.runImmediately));
          if (updated) {
            summaries.push({
              taskId: updated.id,
              shortId: updated.shortId,
              title: updated.title,
              action: 'resumed',
              status: updated.status,
              progress: updated.progress,
              nextCheckAt: updated.schedule.nextCheckAt,
              windowApp: updated.windowApp,
              summary: `Resumed (${this.describeSchedule(updated.schedule)})`,
            });
          }
        } else if (d.action === 'complete') {
          const updated = await this.completeTask(target.id, d.note);
          if (updated) {
            summaries.push({
              taskId: updated.id,
              shortId: updated.shortId,
              title: updated.title,
              action: 'completed',
              status: updated.status,
              progress: updated.progress,
              windowApp: updated.windowApp,
              summary: d.note || 'Objective completed',
            });
          }
        } else if (d.action === 'delete') {
          const snap = this.cloneTask(target);
          const ok = await this.deleteTask(target.id);
          if (ok) {
            summaries.push({
              taskId: snap.id,
              shortId: snap.shortId,
              title: snap.title,
              action: 'deleted',
              status: snap.status,
              progress: snap.progress,
              windowApp: snap.windowApp,
              summary: 'Deleted task',
            });
          }
        } else if (d.action === 'run_now') {
          void this.runCheck(target.id, 'manual');
          summaries.push({
            taskId: target.id,
            shortId: target.shortId,
            title: target.title,
            action: 'checked',
            status: target.status,
            progress: target.progress,
            windowApp: target.windowApp,
            summary: 'Triggered immediate check',
          });
        } else if (d.action === 'log_note' && (d.note || d.progress !== undefined || d.completedMilestones?.length || d.status || d.chatTitle || d.chatPanel)) {
          if (d.status === 'completed' || (d.progress === 100 && !d.blocker)) {
            const completed = await this.completeTask(target.id, d.note || 'Objective completed');
            if (completed) {
              summaries.push({
                taskId: completed.id,
                shortId: completed.shortId,
                title: completed.title,
                action: 'completed',
                status: completed.status,
                progress: completed.progress,
                windowApp: completed.windowApp,
                summary: d.note || 'Objective completed',
              });
            }
          } else {
            const updated = await this.updateTask(target.id, {
              completedMilestones: d.completedMilestones,
              addMilestones: d.addMilestones,
              progress: d.progress,
              status: d.status,
              lastSummary: d.note,
              chatTitle: d.chatTitle,
              chatPanel: d.chatPanel,
              currentBlocker: d.blocker,
              nextPlannedAction: d.nextPlannedAction,
            });
            if (updated) {
              if (d.note) {
                const live = this.findTaskMutable(updated.id);
                if (live) {
                  this.appendActivity(live, { kind: 'observation', summary: d.note });
                  this.markTaskDirty(live.id);
                  await this.save();
                }
              }
              const fresh = this.get(updated.id) ?? updated;
              summaries.push({
                taskId: fresh.id,
                shortId: fresh.shortId,
                title: fresh.title,
                action: 'updated',
                status: fresh.status,
                progress: fresh.progress,
                nextCheckAt: fresh.schedule.nextCheckAt,
                windowApp: fresh.windowApp,
                summary: d.note || fresh.lastSummary || 'Logged progress note',
              });
            }
          }
        } else if (d.action === 'update') {
          if (d.status === 'completed' || (d.progress === 100 && !d.blocker)) {
            const completed = await this.completeTask(target.id, d.note || target.lastSummary);
            if (completed) {
              summaries.push({
                taskId: completed.id,
                shortId: completed.shortId,
                title: completed.title,
                action: 'completed',
                status: completed.status,
                progress: completed.progress,
                windowApp: completed.windowApp,
                summary: d.note || 'Objective completed',
              });
            }
            continue;
          }

          // Preserve existing milestone done state when updating milestone titles
          const existingByTitle = new Map(target.milestones.map((m) => [m.title.toLowerCase(), m]));
          const preservedMilestones = d.milestones?.map((title) => {
            const prev = existingByTitle.get(title.trim().toLowerCase());
            return { id: prev?.id, title, done: prev?.done ?? false };
          });

          const updated = await this.updateTask(target.id, {
            title: d.title,
            objective: d.objective,
            instructions: d.instructions,
            acceptanceCriteria: d.acceptanceCriteria,
            milestones: preservedMilestones,
            completedMilestones: d.completedMilestones,
            addMilestones: d.addMilestones,
            priority: d.priority,
            progress: d.progress,
            status: d.status,
            lastSummary: d.note,
            windowId: d.windowId,
            windowApp: d.windowApp,
            chatTitle: d.chatTitle,
            chatPanel: d.chatPanel,
            projectPath: d.projectPath,
            currentBlocker: d.blocker,
            nextPlannedAction: d.nextPlannedAction,
            schedule:
              d.scheduleMode !== undefined ||
              d.intervalMinutes !== undefined ||
              d.cron !== undefined ||
              d.runAt !== undefined ||
              d.scheduleEnabled !== undefined
                ? {
                    mode: d.scheduleMode,
                    intervalMinutes: d.intervalMinutes,
                    cron: d.cron,
                    runAt: d.runAt,
                    enabled: d.scheduleEnabled,
                  }
                : undefined,
          });
          if (updated) {
            // If all milestones are now done and there is no blocker, mark completed!
            const allDone =
              updated.milestones.length > 0 &&
              updated.milestones.every((m) => m.done) &&
              !updated.currentBlocker &&
              updated.status === 'active';
            const finalTask = allDone
              ? (await this.completeTask(updated.id, d.note || 'All milestones completed')) ?? updated
              : updated;

            summaries.push({
              taskId: finalTask.id,
              shortId: finalTask.shortId,
              title: finalTask.title,
              action: finalTask.status === 'completed' ? 'completed' : 'updated',
              status: finalTask.status,
              progress: finalTask.progress,
              nextCheckAt: finalTask.schedule.nextCheckAt,
              windowApp: finalTask.windowApp,
              summary: d.note || finalTask.lastSummary || 'Updated task configuration',
            });
            if (d.runImmediately && finalTask.status !== 'completed') {
              void this.runCheck(finalTask.id, 'manual');
            }
          }
        }
      }
    } finally {
      this.batchDepth = Math.max(0, this.batchDepth - 1);
      if (this.batchDepth === 0) {
        this.flushPendingDeltas();
      }
    }

    return summaries;
  }

  /**
   * Applies a `[STEWARD_TASK_CHECK_RESULT]` block emitted during a normal chat turn
   * so check results in task threads update task progress, milestones, and status identically to autonomous checks.
   */
  public async applyCheckResultFromChat(
    idOrRef: string,
    dir: TaskCheckResultDirective,
    markdown = '',
  ): Promise<TaskUpdateSummary | null> {
    const task = this.findTaskMutable(idOrRef);
    if (!task) return null;
    const nowIso = new Date().toISOString();

    if (dir.addMilestones?.length) {
      for (const title of dir.addMilestones) {
        if (!task.milestones.some((m) => m.title.toLowerCase() === title.toLowerCase())) {
          task.milestones.push({
            id: `ms_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
            title,
            done: false,
          });
        }
      }
    }

    const toComplete = new Set<string>(dir.completedMilestones ?? []);
    for (const inferred of matchCompletedMilestonesInText(markdown, task.milestones)) {
      toComplete.add(inferred);
    }
    for (const completedTitle of toComplete) {
      const lower = completedTitle.toLowerCase();
      const match = task.milestones.find(
        (m) =>
          !m.done &&
          (m.title.toLowerCase() === lower ||
            m.title.toLowerCase().includes(lower) ||
            lower.includes(m.title.toLowerCase())),
      );
      if (match) {
        match.done = true;
        match.completedAt = nowIso;
        this.appendActivity(task, {
          kind: 'milestone_done',
          summary: `Completed milestone: ${match.title}`,
        });
      }
    }

    if (dir.blocker !== undefined) {
      task.currentBlocker = dir.blocker ?? undefined;
    }
    if (dir.nextPlannedAction) {
      task.nextPlannedAction = dir.nextPlannedAction;
    }
    if (dir.decision) {
      task.lastDecision = dir.decision;
    }
    const summaryText = dir.summary || extractConciseTaskSummary(markdown) || 'Updated from task chat.';
    task.lastSummary = summaryText;

    const allMilestonesDone = task.milestones.length > 0 && task.milestones.every((m) => m.done);
    if (dir.status === 'completed' || (allMilestonesDone && !task.currentBlocker && !dir.userQuestion && dir.status !== 'blocked' && dir.status !== 'waiting_user')) {
      const completed = await this.completeTask(task.id, summaryText);
      if (!completed) return null;
      return {
        taskId: completed.id,
        shortId: completed.shortId,
        title: completed.title,
        action: 'completed',
        status: completed.status,
        progress: completed.progress,
        windowApp: completed.windowApp,
        summary: summaryText,
      };
    }

    if (dir.status) {
      task.status = dir.status;
    } else if (task.currentBlocker) {
      task.status = 'blocked';
    } else if (task.status === 'blocked' && !task.currentBlocker) {
      task.status = 'active';
    }

    const boundWin = this.resolveTaskWindow(task);
    task.progress = computeTaskProgress({
      status: task.status,
      milestones: task.milestones,
      acceptanceCriteria: task.acceptanceCriteria,
      activity: task.activity,
      checkCount: task.schedule.checkCount,
      currentProgress: task.progress,
      explicitProgress: dir.progress,
      boundWindowStatus: this.effectiveWindowStatusForTask(task, boundWin),
      hasObservedWork: true,
    });

    this.appendActivity(task, {
      kind: task.currentBlocker ? 'blocker' : 'decision',
      summary: summaryText,
      decision: dir.decision,
      actionTaken: dir.actionTaken,
      blocker: task.currentBlocker,
      windowId: task.windowId,
      windowApp: task.windowApp,
    });

    this.markTaskDirty(task.id);
    await this.save();
    return {
      taskId: task.id,
      shortId: task.shortId,
      title: task.title,
      action: 'checked',
      status: task.status,
      progress: task.progress,
      nextCheckAt: task.schedule.nextCheckAt,
      windowApp: task.windowApp,
      summary: summaryText,
    };
  }

  /**
   * Synchronizes a task's live status, progress, milestones, and summary when a Steward chat turn
   * finishes inside its thread (`task:<id>`) or references the task without emitting a directive.
   */
  public async syncFromChatTurn(
    idOrRef: string,
    info: {
      markdown: string;
      steps?: string[];
      hasPendingQuestion?: boolean;
      relayedWindowId?: string;
      relayedMessage?: string;
      relayedChatTitle?: string;
      relayedChatPanel?: string;
    },
  ): Promise<TaskUpdateSummary | null> {
    const task = this.findTaskMutable(idOrRef);
    if (!task || task.status === 'completed' || task.status === 'failed') return null;

    const signal = analyzeTaskChatOutcome({
      task,
      text: info.markdown,
      steps: info.steps,
      hasPendingQuestion: info.hasPendingQuestion,
      source: 'task_chat',
    });

    let chatBoundChanged = false;
    const cleanRelayedChat = sanitizeBoundChatTitle(info.relayedChatTitle);
    const cleanRelayedPanel = normalizeChatPanel(info.relayedChatPanel);
    if (cleanRelayedChat && !task.chatTitle) {
      task.chatTitle = cleanRelayedChat;
      chatBoundChanged = true;
    }
    if (cleanRelayedPanel && !task.chatPanel) {
      task.chatPanel = cleanRelayedPanel;
      chatBoundChanged = true;
    }

    // If Steward relayed an instruction to a coding window during this chat turn, bind & track ownership
    if (info.relayedWindowId) {
      const win = this.inventory.getWindow(info.relayedWindowId);
      if (win) {
        if (!task.windowId) {
          task.windowId = win.id;
          task.windowApp = win.app;
          task.windowTitle = stableWindowTitle(win);
        }
        if (win.projectPath && !task.projectPath) {
          task.projectPath = win.projectPath;
        }
        this.windowBusyOwner.set(win.id, { taskId: task.id, sinceMs: Date.now() });
        const projKey = this.projectKeyForTask(task);
        if (projKey) this.projectBusyOwner.set(projKey, { taskId: task.id, sinceMs: Date.now() });
      }
      this.appendActivity(task, {
        kind: 'instructed_window',
        summary: info.relayedMessage
          ? `Instructed ${win?.app ?? task.windowApp ?? 'coding agent'}: "${info.relayedMessage.slice(0, 120)}"`
          : signal.summary || 'Relayed instruction to coding agent',
        windowId: info.relayedWindowId,
        windowApp: win?.app ?? task.windowApp,
      });
    }

    const nowIso = new Date().toISOString();
    let changed = Boolean(info.relayedWindowId || chatBoundChanged);

    for (const msTitle of signal.matchedMilestones) {
      const match = task.milestones.find((m) => !m.done && m.title.toLowerCase() === msTitle.toLowerCase());
      if (match) {
        match.done = true;
        match.completedAt = nowIso;
        changed = true;
        this.appendActivity(task, {
          kind: 'milestone_done',
          summary: `Completed milestone: ${match.title}`,
        });
      }
    }

    if (signal.verifiedDone) {
      const completed = await this.completeTask(task.id, signal.summary || 'Verified complete in task thread');
      if (!completed) return null;
      return {
        taskId: completed.id,
        shortId: completed.shortId,
        title: completed.title,
        action: 'completed',
        status: completed.status,
        progress: completed.progress,
        windowApp: completed.windowApp,
        summary: completed.lastSummary,
      };
    }

    const boundWin = this.resolveTaskWindow(task);
    const nextProgress = computeTaskProgress({
      status: task.status,
      milestones: task.milestones,
      acceptanceCriteria: task.acceptanceCriteria,
      activity: task.activity,
      checkCount: task.schedule.checkCount,
      currentProgress: task.progress,
      explicitProgress: signal.suggestedProgress,
      boundWindowStatus: this.effectiveWindowStatusForTask(task, boundWin),
      hasObservedWork: signal.matchedMilestones.length > 0 || (signal.suggestedProgress ?? 0) >= 35,
    });

    if (nextProgress !== task.progress) {
      task.progress = nextProgress;
      changed = true;
    }

    if (signal.hasBlocker && signal.blockerText) {
      task.currentBlocker = signal.blockerText;
      if (task.status === 'active') task.status = 'blocked';
      changed = true;
    }

    if (signal.summary && signal.summary !== task.lastSummary) {
      task.lastSummary = signal.summary;
      changed = true;
      if (!info.relayedWindowId) {
        this.appendActivity(task, {
          kind: signal.hasBlocker ? 'blocker' : 'observation',
          summary: signal.summary,
          windowId: task.windowId,
          windowApp: task.windowApp,
        });
      }
    }

    if (!changed) return null;

    this.markTaskDirty(task.id);
    await this.save();
    return {
      taskId: task.id,
      shortId: task.shortId,
      title: task.title,
      action: 'updated',
      status: task.status,
      progress: task.progress,
      nextCheckAt: task.schedule.nextCheckAt,
      windowApp: task.windowApp,
      summary: task.lastSummary,
    };
  }

  /**
   * Notifies TaskOrchestrator when a prompt is relayed to a coding agent window (from Window chat,
   * IDE quick action, or General/Task chat) so the bound task reflects live activity immediately
   * and owns the window completion callback.
   */
  public onWindowRelayed(
    windowId: string,
    message: string,
    options?: { taskId?: string; chatTitle?: string; chatPanel?: string },
  ): void {
    const win = this.inventory.getWindow(windowId);
    const cleanChat = sanitizeBoundChatTitle(options?.chatTitle);
    const cleanPanel = normalizeChatPanel(options?.chatPanel);

    let targetTask: AgentTask | undefined;
    if (options?.taskId) {
      targetTask = this.findTaskMutable(options.taskId);
    } else {
      const boundForWin = this.findBoundTasksForWindow(windowId);
      if (cleanChat) {
        targetTask =
          boundForWin.find((t) => t.chatTitle && chatTitlesMatch(t.chatTitle, cleanChat)) ??
          (boundForWin.length === 1 && !boundForWin[0].chatTitle ? boundForWin[0] : undefined);
      } else if (boundForWin.length === 1) {
        targetTask = boundForWin[0];
      } else if (boundForWin.length > 1) {
        const busyId = this.windowBusyOwner.get(windowId)?.taskId;
        targetTask = busyId ? boundForWin.find((t) => t.id === busyId) : undefined;
      }
    }
    if (
      !targetTask ||
      targetTask.status === 'completed' ||
      targetTask.status === 'failed' ||
      targetTask.status === 'paused' ||
      targetTask.status === 'stale'
    ) {
      return;
    }

    if (win) {
      if (!targetTask.windowId) {
        targetTask.windowId = win.id;
        targetTask.windowApp = win.app;
        targetTask.windowTitle = stableWindowTitle(win);
      }
      if (win.projectPath && !targetTask.projectPath) {
        targetTask.projectPath = win.projectPath;
      }
    }
    if (cleanChat && !targetTask.chatTitle) {
      targetTask.chatTitle = cleanChat;
    }
    if (cleanPanel && !targetTask.chatPanel) {
      targetTask.chatPanel = cleanPanel;
    }

    this.windowBusyOwner.set(windowId, { taskId: targetTask.id, sinceMs: Date.now() });
    const projKey = this.projectKeyForTask(targetTask);
    if (projKey) this.projectBusyOwner.set(projKey, { taskId: targetTask.id, sinceMs: Date.now() });

    const preview = message.trim().slice(0, 120);
    const appLabel = win?.app ?? targetTask.windowApp ?? 'coding agent';
    targetTask.lastSummary = preview
      ? `Instructed ${appLabel}: "${preview}"`
      : `Sent update to ${appLabel}`;

    this.appendActivity(targetTask, {
      kind: 'instructed_window',
      summary: targetTask.lastSummary,
      windowId,
      windowApp: appLabel,
    });

    targetTask.progress = computeTaskProgress({
      status: targetTask.status,
      milestones: targetTask.milestones,
      acceptanceCriteria: targetTask.acceptanceCriteria,
      activity: targetTask.activity,
      checkCount: targetTask.schedule.checkCount,
      currentProgress: targetTask.progress,
      boundWindowStatus: 'working',
    });

    this.markTaskDirty(targetTask.id);
    void this.save({ immediateFlush: false }).catch(() => undefined);
  }

  private findBoundTasksForWindow(windowId: string): AgentTask[] {
    const busyOwnerId = this.windowBusyOwner.get(windowId)?.taskId;
    const bound = this.tasks.filter(
      (t) =>
        (t.status === 'active' || t.status === 'blocked') &&
        this.resolveTaskWindow(t)?.id === windowId,
    );
    bound.sort((a, b) => {
      if (busyOwnerId) {
        if (a.id === busyOwnerId && b.id !== busyOwnerId) return -1;
        if (b.id === busyOwnerId && a.id !== busyOwnerId) return 1;
      }
      const pa = PRIORITY_RANK[a.priority] ?? 1;
      const pb = PRIORITY_RANK[b.priority] ?? 1;
      if (pa !== pb) return pa - pb;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });
    return bound;
  }

  private findLeadBoundTaskForWindow(windowId: string): AgentTask | undefined {
    return this.findBoundTasksForWindow(windowId)[0];
  }

  private scheduleWindowTriggeredCheck(leadTask: AgentTask, winId: string): void {
    if (!leadTask.schedule.enabled) return;
    if (this.checkingTaskIds.has(leadTask.id)) {
      this.pendingRecheckAfterCurrent.add(leadTask.id);
      return;
    }

    const lastCheckMs = leadTask.schedule.lastCheckAt ? new Date(leadTask.schedule.lastCheckAt).getTime() : 0;
    const elapsed = Date.now() - lastCheckMs;
    const delayMs =
      elapsed < this.windowCooldownMs
        ? Math.max(this.windowDebounceMs, this.windowCooldownMs - elapsed)
        : this.windowDebounceMs;

    const existingTimer = this.windowEventDebounce.get(winId);
    if (existingTimer) clearTimeout(existingTimer);
    const debounce = setTimeout(() => {
      this.windowEventDebounce.delete(winId);
      void this.runCheck(leadTask.id, 'window_event');
    }, delayMs);
    this.windowEventDebounce.set(winId, debounce);
  }

  private effectiveWindowStatusForTask(
    task: AgentTask,
    win: WindowEntry | null | undefined,
    observedChatOverride?: string,
  ): WindowEntry['status'] | undefined {
    if (!win || win.workspaceMismatch) return undefined;
    const observedChat = sanitizeBoundChatTitle(observedChatOverride ?? win.activeChatTitle);
    if (task.chatTitle) {
      if (observedChat && !chatTitlesMatch(task.chatTitle, observedChat)) {
        return undefined;
      }
      if (!observedChat && isIdeQuickActionKind(win.agentKind)) {
        return undefined;
      }
    }
    return win.status;
  }

  private resolveBoundTaskForObservedChat(
    win: WindowEntry,
    observedChatRaw?: string,
    source: 'inventory' | 'watch_reply' | 'transition' = 'inventory',
  ): AgentTask | undefined {
    const boundTasks = this.findBoundTasksForWindow(win.id);
    if (boundTasks.length === 0) return undefined;
    const observedChat = sanitizeBoundChatTitle(observedChatRaw ?? win.activeChatTitle);
    const busyOwnerId = this.windowBusyOwner.get(win.id)?.taskId;

    // 1. If we know which conversation is on screen, ONLY match a task bound to that exact chat
    //    (or a sole unbound task when no sibling owns that chat). Never borrow another chat's status!
    if (observedChat) {
      const exactChatMatches = boundTasks.filter((t) => t.chatTitle && chatTitlesMatch(t.chatTitle, observedChat));
      if (exactChatMatches.length > 0) {
        return exactChatMatches[0];
      }
      if (boundTasks.length === 1 && !boundTasks[0].chatTitle) {
        return boundTasks[0];
      }
      if (busyOwnerId) {
        const owner = boundTasks.find((t) => t.id === busyOwnerId);
        if (owner && !owner.chatTitle) return owner;
      }
      return undefined;
    }

    // 2. Active conversation title is unknown.
    const candidate =
      boundTasks.length === 1
        ? boundTasks[0]
        : busyOwnerId
          ? boundTasks.find((t) => t.id === busyOwnerId)
          : undefined;
    if (!candidate) return undefined;

    // On multi-chat IDEs, if the task has a bound chatTitle and passive polling could not verify
    // which conversation is currently on screen, never blindly borrow the visible window's status.
    if (candidate.chatTitle && isIdeQuickActionKind(win.agentKind) && source !== 'watch_reply') {
      return undefined;
    }
    return candidate;
  }

  /**
   * Real-time bridge from watched coding-agent windows (WindowInventory reads & watchForAgentReply)
   * directly into bound tasks so progress, live summaries, and completion checks react immediately
   * even if the window settled between polls without catching a working->idle transition.
   */
  public onWindowOutputObserved(
    win: WindowEntry,
    output: StructuredOutput,
    source: 'inventory' | 'watch_reply' = 'inventory',
  ): void {
    // Hard cross-workspace guard: never attribute a cross-workspace conversation's status/output to ANY task!
    if (output.workspaceMismatch || win.workspaceMismatch) {
      return;
    }

    const winId = win.id;
    const observedChat = output.chatTitle ?? output.conversation?.chatTitle ?? win.activeChatTitle;
    const hashScopeKey = `${winId}::${observedChat ? observedChat.toLowerCase() : '_default'}`;
    const prevHash = this.lastObservedContentHash.get(hashScopeKey);
    const hashChanged = prevHash !== undefined && prevHash !== output.contentHash;
    this.lastObservedContentHash.set(hashScopeKey, output.contentHash);

    const leadTask = this.resolveBoundTaskForObservedChat(win, observedChat, source);
    if (!leadTask) return;

    const nowMs = Date.now();
    if (output.status === 'working') {
      const lastLiveMs = this.lastWindowLiveUpdateMs.get(leadTask.id) ?? 0;
      if (nowMs - lastLiveMs < 4_000 && leadTask.progress > 0) return;
      this.lastWindowLiveUpdateMs.set(leadTask.id, nowMs);

      const liveNote = output.oneLineStatus
        ? `${win.app}: ${output.oneLineStatus}`
        : `${win.app} is actively working…`;
      const nextProgress = computeTaskProgress({
        status: leadTask.status,
        milestones: leadTask.milestones,
        acceptanceCriteria: leadTask.acceptanceCriteria,
        activity: leadTask.activity,
        checkCount: leadTask.schedule.checkCount,
        currentProgress: leadTask.progress,
        boundWindowStatus: 'working',
      });
      if (leadTask.progress !== nextProgress || leadTask.lastSummary !== liveNote) {
        leadTask.progress = nextProgress;
        leadTask.lastSummary = liveNote;
        leadTask.updatedAt = new Date(nowMs).toISOString();
        this.markTaskDirty(leadTask.id);
        this.scheduleDeltaFlush(false);
      }
      return;
    }

    // Only react on settled output if content actually changed or watch_reply delivered a fresh response
    if (!hashChanged && source !== 'watch_reply') return;

    const prevOwner = this.windowBusyOwner.get(winId);
    if (output.status === 'idle' || output.status === 'waiting_for_input' || output.status === 'error') {
      this.windowBusyOwner.delete(winId);
      if (prevOwner && output.status === 'idle') {
        const ownerTask = this.tasks.find((t) => t.id === prevOwner.taskId);
        if (ownerTask) {
          this.releaseTaskResourcesAndWakeWaiters(ownerTask, ownerTask.lastSummary, false);
        }
      }
    }

    // Immediate zero-LLM progress & summary update from observed coding-agent reply
    const signal = analyzeTaskChatOutcome({
      task: leadTask,
      text: output.markdown,
      windowStatus: output.status,
      source: 'window_reply',
    });

    const nowIso = new Date(nowMs).toISOString();
    let mutated = false;
    for (const msTitle of signal.matchedMilestones) {
      const match = leadTask.milestones.find((m) => !m.done && m.title.toLowerCase() === msTitle.toLowerCase());
      if (match) {
        match.done = true;
        match.completedAt = nowIso;
        mutated = true;
        this.appendActivity(leadTask, {
          kind: 'milestone_done',
          summary: `Completed milestone: ${match.title}`,
          windowId: winId,
          windowApp: win.app,
        });
      }
    }

    const nextProgress = computeTaskProgress({
      status: leadTask.status,
      milestones: leadTask.milestones,
      acceptanceCriteria: leadTask.acceptanceCriteria,
      activity: leadTask.activity,
      checkCount: leadTask.schedule.checkCount,
      currentProgress: leadTask.progress,
      explicitProgress: signal.suggestedProgress,
      boundWindowStatus: output.status,
      hasObservedWork: output.status === 'idle' && Boolean(signal.summary),
    });

    const summaryLine =
      signal.summary
        ? `${win.app} posted: ${signal.summary}`
        : `${win.app} finished (${output.oneLineStatus || output.status})`;

    if (nextProgress !== leadTask.progress || leadTask.lastSummary !== summaryLine || (output.status === 'error' && !leadTask.currentBlocker)) {
      leadTask.progress = nextProgress;
      leadTask.lastSummary = summaryLine.slice(0, 220);
      if (output.status === 'error') {
        leadTask.currentBlocker = (output.errorSummary || output.oneLineStatus || 'Coding agent reported an error').slice(0, 220);
      } else if (output.status === 'idle' && leadTask.currentBlocker && leadTask.status === 'active') {
        leadTask.currentBlocker = undefined;
      }
      this.appendActivity(leadTask, {
        kind: output.status === 'error' ? 'blocker' : 'observation',
        summary: leadTask.lastSummary,
        windowId: winId,
        windowApp: win.app,
      });
      mutated = true;
    }

    if (mutated) {
      this.markTaskDirty(leadTask.id);
      void this.save({ immediateFlush: false }).catch(() => undefined);
    }

    // Schedule autonomous verification check to confirm criteria & mark completed
    if (leadTask.schedule.enabled) {
      this.scheduleWindowTriggeredCheck(leadTask, winId);
    }
  }

  /**
   * Reactive orchestration hook: when a coding agent window finishes working, waits for input,
   * or hits an error, immediately notify / trigger the active task bound to that window!
   */
  public onWindowTransition(tr: WindowTransitionEvent): void {
    // Hard cross-workspace guard: never attribute transitions from another workspace's conversation!
    if (tr.window.workspaceMismatch) {
      return;
    }

    const winId = tr.window.id;
    const prevOwner = this.windowBusyOwner.get(winId);

    if (tr.nextStatus === 'working') {
      const lead = this.resolveBoundTaskForObservedChat(tr.window, tr.window.activeChatTitle, 'transition');
      if (lead && lead.progress === 0) {
        lead.progress = computeTaskProgress({
          status: lead.status,
          milestones: lead.milestones,
          acceptanceCriteria: lead.acceptanceCriteria,
          activity: lead.activity,
          checkCount: lead.schedule.checkCount,
          currentProgress: lead.progress,
          boundWindowStatus: 'working',
        });
        lead.lastSummary = tr.window.oneLineStatus
          ? `${tr.window.app}: ${tr.window.oneLineStatus}`
          : `${tr.window.app} is working…`;
        lead.updatedAt = new Date().toISOString();
        this.markTaskDirty(lead.id);
        this.scheduleDeltaFlush(false);
      }
      return;
    }

    if (tr.nextStatus === 'idle' || tr.nextStatus === 'waiting_for_input' || tr.nextStatus === 'error') {
      this.windowBusyOwner.delete(winId);
      if (prevOwner && tr.nextStatus === 'idle') {
        const ownerTask = this.tasks.find((t) => t.id === prevOwner.taskId);
        if (ownerTask) {
          this.releaseTaskResourcesAndWakeWaiters(ownerTask, ownerTask.lastSummary, false);
        }
      }
    }

    const interesting =
      (tr.previousStatus === 'working' && tr.nextStatus === 'idle') ||
      tr.nextStatus === 'waiting_for_input' ||
      tr.nextStatus === 'error';
    if (!interesting) return;

    const leadTask = this.resolveBoundTaskForObservedChat(tr.window, tr.window.activeChatTitle, 'transition');
    if (!leadTask || !leadTask.schedule.enabled) return;

    this.scheduleWindowTriggeredCheck(leadTask, winId);
  }

  /**
   * Serializes OS focus/relay operations across tasks so multi-window orchestration never collides on macOS focus.
   */
  private enqueueRelay<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.relayChain.then(fn, fn);
    this.relayChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private findSiblingTasksForWindow(task: AgentTask, win: WindowEntry | null): AgentTask[] {
    const winKey = this.windowKeyForTask(task);
    return this.tasks
      .filter((t) => {
        if (t.id === task.id || t.status === 'completed' || t.status === 'failed' || t.status === 'stale') return false;
        if (win && this.resolveTaskWindow(t)?.id === win.id) return true;
        const otherKey = this.windowKeyForTask(t);
        return Boolean(winKey && otherKey && otherKey === winKey);
      })
      .map((t) => this.cloneTask(t));
  }

  private async escalateUnboundSharedWindowChat(
    task: AgentTask,
    targetWin: WindowEntry,
    siblings: AgentTask[],
  ): Promise<void> {
    const nowIso = new Date().toISOString();
    const winLabel = `${targetWin.app}${targetWin.projectName ? ` (${targetWin.projectName})` : ''}`;
    const siblingSummary = siblings
      .slice(0, 3)
      .map((s) => `${s.shortId} "${s.title}"${s.chatTitle ? ` [chat: "${s.chatTitle}"]` : ''}`)
      .join(', ');

    // Best-effort read-only discovery of open chats (zero UI clicks) to populate quick-tap options
    let detectedChats: string[] = [];
    if (isIdeQuickActionKind(targetWin.agentKind)) {
      const readRes = await this.relay
        .runIdeQuickAction(targetWin.id, {
          action: 'read-reply',
          panel: task.chatPanel,
          captureScreenshot: false,
          actor: 'agent',
        })
        .catch(() => null);
      if (Array.isArray(readRes?.availableChats)) {
        detectedChats = readRes.availableChats
          .map((c) => sanitizeBoundChatTitle(c))
          .filter((c): c is string => Boolean(c));
      } else if (readRes?.selectedChat) {
        const clean = sanitizeBoundChatTitle(readRes.selectedChat);
        if (clean) detectedChats = [clean];
      }
    }

    const siblingBoundChats = siblings
      .map((s) => s.chatTitle)
      .filter((c): c is string => Boolean(c));
    const candidateOptions = detectedChats.slice(0, 6).map((title, idx) => {
      const usedBySibling = siblingBoundChats.some((sc) => chatTitlesMatch(sc, title));
      return {
        id: `chat_${idx + 1}`,
        label: title.slice(0, 64),
        value: title,
        description: usedBySibling ? 'Currently bound to a sibling task' : 'Open chat in this window',
        recommended: !usedBySibling && idx === 0,
      };
    });

    if (candidateOptions.length === 0) {
      candidateOptions.push({
        id: 'specify_chat',
        label: 'Reply with exact chat title',
        value: '__specify_chat__',
        description: `Enter the exact ${targetWin.app} chat title for ${task.shortId}`,
        recommended: true,
      });
    }

    const chatQuestion: InteractivePrompt = {
      id: `tq_chat_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      question: `Which chat in ${winLabel} should "${task.title}" use?`,
      context: `Shared window with ${siblingSummary}. Bind a specific chat so check-ins never land in the wrong conversation.`,
      multiSelect: false,
      allowCustom: true,
      submitLabel: 'Bind chat',
      taskId: task.id,
      options: candidateOptions,
      askedAt: nowIso,
    };

    const summary = `Paused before sending: ${task.shortId} has no bound chat in shared ${winLabel} window — asking which chat to use.`;
    task.pendingQuestion = chatQuestion;
    task.status = 'waiting_user';
    task.staleNote = undefined;
    task.schedule.nextCheckAt = undefined;
    task.lastSummary = summary;
    task.nextPlannedAction = `Bind ${task.shortId} to its specific chat in ${winLabel}`;

    this.appendActivity(task, {
      kind: 'question_asked',
      summary,
      windowId: targetWin.id,
      windowApp: targetWin.app,
    });

    await this.store.logAudit({
      actor: 'scheduler',
      action: 'task_autonomous_check',
      target: `${task.shortId}: ${task.title}`,
      summary,
      details: {
        taskId: task.id,
        refused: true,
        reason: 'unbound_shared_window_chat',
        windowId: targetWin.id,
        siblingTaskIds: siblings.map((s) => s.id),
      },
      outcome: 'blocked',
      controlState: this.control.getState(),
    });

    this.callbacks.onChatMessage?.({
      id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      channel: `task:${task.id}`,
      role: 'steward',
      markdown: `Input Needed — **${task.shortId}: ${task.title}**\n\nThis window (${winLabel}) is shared with ${siblingSummary}, and **${task.shortId}** does not have a bound chat yet. I did not send anything so it wouldn't land in the wrong chat. Which chat should this task use?`,
      timestamp: nowIso,
      interactivePrompt: chatQuestion,
      referencedTaskIds: [task.id],
      taskUpdates: [
        {
          taskId: task.id,
          shortId: task.shortId,
          title: task.title,
          action: 'checked',
          status: task.status,
          progress: task.progress,
          windowApp: task.windowApp,
          summary: summary.slice(0, 140),
        },
      ],
    });

    this.callbacks.onNotify?.('task_waiting', `${task.shortId} needs a bound chat`, chatQuestion.question, {
      taskId: task.id,
      windowId: targetWin.id,
    });
  }

  /**
   * Executes a single autonomous project-owner check cycle for a task.
   */
  public async runCheck(
    idOrRef: string,
    triggerReason: TaskCheckContext['triggerReason'] = 'scheduled',
  ): Promise<AgentTask | null> {
    const task = this.findTaskMutable(idOrRef);
    if (!task) return null;

    if (this.checkingTaskIds.has(task.id)) {
      return this.cloneTask(task);
    }
    const isReconcile =
      triggerReason === 'reconcile_startup' || triggerReason === 'reconcile_human_return';
    if (
      triggerReason !== 'manual' &&
      triggerReason !== 'user_answered' &&
      !isReconcile &&
      (task.status === 'paused' ||
        task.status === 'stale' ||
        task.status === 'completed' ||
        task.status === 'failed' ||
        task.status === 'waiting_user')
    ) {
      return this.cloneTask(task);
    }
    if (isReconcile && (task.status === 'paused' || task.status === 'completed' || task.status === 'failed')) {
      return this.cloneTask(task);
    }

    const resolvedWin = this.resolveTaskWindow(task);
    if (resolvedWin) {
      task.windowId = resolvedWin.id;
      task.windowApp = resolvedWin.app;
      task.windowTitle = stableWindowTitle(resolvedWin);
      if (resolvedWin.projectPath && !task.projectPath) {
        task.projectPath = resolvedWin.projectPath;
      }
    }

    // Same-window & same-project multi-task coordination: prevent clobbering a sibling task currently driving the same resource
    const winKey = this.windowKeyForTask(task);
    const projKey = this.projectKeyForTask(task);
    if (winKey) {
      const lockOwner = this.activeWindowLocks.get(winKey);
      if (lockOwner && lockOwner !== task.id) {
        const ownerTask = this.tasks.find((t) => t.id === lockOwner);
        task.waitingOnTaskId = ownerTask?.id ?? lockOwner;
        task.waitingOnTaskShortId = ownerTask?.shortId;
        task.waitingOnReason = `Using ${task.windowApp || 'shared window'}`;
        task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date(), 2);
        this.appendActivity(task, {
          kind: 'observation',
          summary: `Queued on ${task.windowApp || 'window'} — waiting for ${ownerTask?.shortId || 'sibling task'} check to finish`,
          windowId: task.windowId,
          windowApp: task.windowApp,
        });
        this.markTaskDirty(task.id);
        await this.save();
        return this.cloneTask(task);
      }

      if (resolvedWin && !resolvedWin.workspaceMismatch && resolvedWin.status === 'working') {
        const busyOwner = this.windowBusyOwner.get(resolvedWin.id);
        if (busyOwner && busyOwner.taskId !== task.id && Date.now() - busyOwner.sinceMs < 15 * 60_000) {
          const ownerTask = this.tasks.find((t) => t.id === busyOwner.taskId);
          if (ownerTask && (ownerTask.status === 'active' || ownerTask.status === 'blocked')) {
            task.waitingOnTaskId = ownerTask.id;
            task.waitingOnTaskShortId = ownerTask.shortId;
            task.waitingOnReason = `Using ${resolvedWin.app}`;
            task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date(), 2);
            task.lastSummary = `Waiting for ${resolvedWin.app} to finish ${ownerTask.shortId} before next step.`;
            this.appendActivity(task, {
              kind: 'observation',
              summary: `${resolvedWin.app} is currently busy with ${ownerTask.shortId} — deferred 2m to avoid interleaving`,
              windowId: resolvedWin.id,
              windowApp: resolvedWin.app,
            });
            this.markTaskDirty(task.id);
            await this.save();
            return this.cloneTask(task);
          }
          this.windowBusyOwner.delete(resolvedWin.id);
        }
      }
    }

    if (projKey) {
      const projLockOwner = this.activeProjectLocks.get(projKey);
      const projBusy = this.projectBusyOwner.get(projKey);
      const blockingOwnerId =
        projLockOwner && projLockOwner !== task.id
          ? projLockOwner
          : projBusy && projBusy.taskId !== task.id && Date.now() - projBusy.sinceMs < 15 * 60_000
            ? projBusy.taskId
            : null;
      if (blockingOwnerId) {
        const ownerTask = this.tasks.find((t) => t.id === blockingOwnerId);
        if (ownerTask && (ownerTask.status === 'active' || ownerTask.status === 'blocked')) {
          const folderLabel = task.projectPath ? task.projectPath.split('/').filter(Boolean).pop() || task.projectPath : 'project folder';
          task.waitingOnTaskId = ownerTask.id;
          task.waitingOnTaskShortId = ownerTask.shortId;
          task.waitingOnReason = `Using ${folderLabel}`;
          task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date(), 2);
          task.lastSummary = `Waiting on ${ownerTask.shortId} (using ${folderLabel}) — will resume automatically.`;
          this.appendActivity(task, {
            kind: 'observation',
            summary: `Shared project folder "${folderLabel}" is in use by ${ownerTask.shortId} — waiting for handoff`,
            windowId: task.windowId,
            windowApp: task.windowApp,
          });
          this.markTaskDirty(task.id);
          await this.save();
          return this.cloneTask(task);
        }
        this.projectBusyOwner.delete(projKey);
      }
    }

    const effectiveActing = this.control.getStatus().effectiveActing;
    if (!effectiveActing && triggerReason === 'scheduled') {
      // Respect explicit paused (read-only) mode
      task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date(), Math.min(5, task.schedule.intervalMinutes ?? 5));
      task.lastSummary = 'Deferred check while Steward is paused (read-only mode).';
      this.appendActivity(task, {
        kind: 'observation',
        summary: task.lastSummary,
        windowId: task.windowId,
        windowApp: task.windowApp,
      });
      this.markTaskDirty(task.id);
      await this.save();
      return this.cloneTask(task);
    }

    this.checkingTaskIds.add(task.id);
    if (winKey) this.activeWindowLocks.set(winKey, task.id);
    if (projKey) this.activeProjectLocks.set(projKey, task.id);
    task.waitingOnTaskId = undefined;
    task.waitingOnTaskShortId = undefined;
    task.waitingOnReason = undefined;
    task.isChecking = true;
    const now = new Date();
    task.schedule.lastCheckAt = now.toISOString();
    task.schedule.checkCount += 1;
    this.emitTaskUpdate(task, { immediate: true });

    try {
      const siblingWindowTasks = this.findSiblingTasksForWindow(task, resolvedWin);

      // Guard 1 (Shared window without bound chat): NEVER read/send into whatever chat happens to be active.
      // Mark the task waiting_user asking which chat belongs to it.
      if (
        !isReconcile &&
        resolvedWin &&
        isIdeQuickActionKind(resolvedWin.agentKind) &&
        siblingWindowTasks.length > 0 &&
        !task.chatTitle
      ) {
        await this.escalateUnboundSharedWindowChat(task, resolvedWin, siblingWindowTasks);
        return this.cloneTask(task);
      }

      // Guard 2 (Bound chat switch + verification): switch-chat to this task's bound chat BEFORE reading
      // window output or running the check, verify the active chat title matches, and refuse on mismatch.
      let verifiedActiveChatTitle: string | undefined;
      let skipWindowReadForReconcile = false;
      if (
        resolvedWin &&
        isIdeQuickActionKind(resolvedWin.agentKind) &&
        task.chatTitle
      ) {
        if (!isReconcile && effectiveActing) {
          const switchRes = await this.enqueueRelay(() =>
            this.relay.runIdeQuickAction(resolvedWin.id, {
              action: 'switch-chat',
              chatTitle: task.chatTitle,
              panel: task.chatPanel,
              captureScreenshot: false,
              actor: 'agent',
            }),
          );
          const activeChat = switchRes.selectedChat;
          const chatMatched = Boolean(
            switchRes.ok &&
              switchRes.verified &&
              activeChat &&
              chatTitlesMatch(task.chatTitle, activeChat) &&
              !switchRes.workspaceMismatch,
          );
          if (!chatMatched) {
            const actualChat = switchRes.actualChat || switchRes.selectedChat;
            const refusalReason = switchRes.workspaceMismatch
              ? 'conversation_workspace_mismatch'
              : (switchRes.reason || 'chat_mismatch');
            const refusalMsg =
              switchRes.error ||
              `Couldn't read bound chat "${task.chatTitle}" for ${task.shortId}: active chat "${actualChat || 'unknown'}" in ${resolvedWin.app} does not match.`;
            task.lastSummary = refusalMsg;
            task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date());
            this.appendActivity(task, {
              kind: 'error',
              summary: refusalMsg,
              windowId: resolvedWin.id,
              windowApp: resolvedWin.app,
            });
            await this.store.logAudit({
              actor: 'scheduler',
              action: 'task_autonomous_check',
              target: `${task.shortId}: ${task.title}`,
              summary: refusalMsg,
              details: {
                taskId: task.id,
                triggerReason,
                refused: true,
                reason: refusalReason,
                expectedChat: task.chatTitle,
                actualChat,
                availableChats: switchRes.availableChats,
              },
              outcome: 'blocked',
              controlState: this.control.getState(),
            });
            this.callbacks.onChatMessage?.({
              id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
              channel: `task:${task.id}`,
              role: 'steward',
              markdown: `Check-In Refused — **${task.shortId}: ${task.title}**\n\n${refusalMsg}`,
              timestamp: new Date().toISOString(),
              referencedTaskIds: [task.id],
            });
            return this.cloneTask(task);
          }
          verifiedActiveChatTitle = activeChat;
          if (switchRes.panel && !task.chatPanel) {
            task.chatPanel = normalizeChatPanel(switchRes.panel);
          }
        } else {
          const readRes = await this.relay
            .runIdeQuickAction(resolvedWin.id, {
              action: 'read-reply',
              chatTitle: task.chatTitle,
              panel: task.chatPanel,
              captureScreenshot: false,
              actor: 'agent',
            })
            .catch(() => null);
          const activeChat = readRes?.selectedChat;
          const matchesBound = Boolean(
            activeChat && chatTitlesMatch(task.chatTitle, activeChat) && !readRes?.workspaceMismatch,
          );
          if (!matchesBound) {
            if (isReconcile) {
              // In read-only reconciliation, never borrow another chat's output; rely on git/disk reality snapshot only.
              skipWindowReadForReconcile = true;
            } else {
              const refusalMsg = `Couldn't read bound chat "${task.chatTitle}" for ${task.shortId} while paused: active chat "${activeChat || 'unknown'}" in ${resolvedWin.app} does not match.`;
              task.lastSummary = refusalMsg;
              task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date());
              this.appendActivity(task, {
                kind: 'error',
                summary: refusalMsg,
                windowId: resolvedWin.id,
                windowApp: resolvedWin.app,
              });
              return this.cloneTask(task);
            }
          } else {
            verifiedActiveChatTitle = activeChat;
          }
        }
      }

      let boundWindowOutput =
        resolvedWin && !skipWindowReadForReconcile
          ? await this.inventory.readWindowOutput(resolvedWin.id).catch(() => null)
          : null;

      // Post-read guard: NEVER pass cross-workspace output or another chat's output into executeTaskCheck!
      const observedReadChat = sanitizeBoundChatTitle(
        boundWindowOutput?.chatTitle ?? boundWindowOutput?.conversation?.chatTitle,
      );
      const readIsWorkspaceMismatch = Boolean(boundWindowOutput?.workspaceMismatch);
      const readIsWrongChat = Boolean(
        task.chatTitle && observedReadChat && !chatTitlesMatch(task.chatTitle, observedReadChat),
      );
      if (boundWindowOutput && (readIsWorkspaceMismatch || readIsWrongChat)) {
        if (isReconcile) {
          boundWindowOutput = null;
        } else {
          const mismatchMsg = readIsWorkspaceMismatch
            ? `Couldn't read ${task.shortId} in ${resolvedWin!.app}: window is showing a conversation${observedReadChat ? ` ("${observedReadChat}")` : ''} from a different workspace${boundWindowOutput.conversationWorkspace ? ` ("${boundWindowOutput.conversationWorkspace}")` : ''}.`
            : `Couldn't read bound chat "${task.chatTitle}" for ${task.shortId}: window output came from "${observedReadChat}".`;
          task.lastSummary = mismatchMsg;
          task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date());
          this.appendActivity(task, {
            kind: 'error',
            summary: mismatchMsg,
            windowId: resolvedWin!.id,
            windowApp: resolvedWin!.app,
          });
          await this.store.logAudit({
            actor: 'scheduler',
            action: 'task_autonomous_check',
            target: `${task.shortId}: ${task.title}`,
            summary: mismatchMsg,
            details: {
              taskId: task.id,
              triggerReason,
              refused: true,
              reason: readIsWorkspaceMismatch ? 'conversation_workspace_mismatch' : 'chat_mismatch',
              expectedChat: task.chatTitle,
              actualChat: observedReadChat,
              conversationWorkspace: boundWindowOutput.conversationWorkspace,
            },
            outcome: 'blocked',
            controlState: this.control.getState(),
          });
          return this.cloneTask(task);
        }
      }

      const otherActiveTasks = this.tasks
        .filter((t) => t.id !== task.id && (t.status === 'active' || t.status === 'blocked' || t.status === 'waiting_user'))
        .map((t) => this.cloneTask(t));

      const candidateHandoff =
        (projKey ? this.resourceHandoffs.get(projKey) : undefined) ??
        (winKey ? this.resourceHandoffs.get(winKey) : undefined);
      const recentHandoffNote =
        candidateHandoff && candidateHandoff.fromTaskId !== task.id ? candidateHandoff : undefined;

      const shouldGatherReality =
        isReconcile ||
        task.status === 'waiting_user' ||
        task.status === 'blocked' ||
        (Boolean(task.projectPath || resolvedWin?.projectPath) &&
          (!resolvedWin || resolvedWin.status === 'idle' || triggerReason === 'window_event'));
      const realitySnapshot = shouldGatherReality
        ? await this.gatherRealitySnapshot(task, resolvedWin)
        : undefined;

      const execRes = await this.callbacks.executeTaskCheck({
        task: this.cloneTask(task),
        boundWindow: resolvedWin,
        boundWindowOutput,
        siblingWindowTasks,
        otherActiveTasks,
        recentHandoffNote,
        realitySnapshot,
        triggerReason,
        effectiveActing: isReconcile ? false : effectiveActing,
        verifiedChatSwitched: !skipWindowReadForReconcile && Boolean(verifiedActiveChatTitle),
      });

      const dir = execRes.directive;
      let relayedNote: string | undefined;

      // Dispatch relay instruction to coding agent window if requested & acting is permitted
      // (Never fire OS relays during read-only reconciliation checks)
      if (dir?.relayInstruction && effectiveActing && !isReconcile) {
        let relayTargetWin: WindowEntry | null = null;
        if (dir.relayInstruction.windowId) {
          // Strict: if a specific windowId was requested, never silently fall back to a sibling window
          relayTargetWin = this.inventory.getWindow(dir.relayInstruction.windowId) ?? null;
        } else if (dir.relayInstruction.windowApp) {
          const appLower = dir.relayInstruction.windowApp.toLowerCase();
          if (resolvedWin && resolvedWin.app.toLowerCase().includes(appLower)) {
            relayTargetWin = resolvedWin;
          } else {
            const matches = this.inventory.findWindowsByApp(dir.relayInstruction.windowApp);
            relayTargetWin = matches.length === 1 ? matches[0] : null;
          }
        } else {
          relayTargetWin = resolvedWin;
        }

        if (!relayTargetWin && dir.relayInstruction.windowId) {
          relayedNote = `Skipped relay: target window ${dir.relayInstruction.windowId} was not found`;
          this.appendActivity(task, {
            kind: 'error',
            summary: relayedNote,
            windowId: dir.relayInstruction.windowId,
            windowApp: dir.relayInstruction.windowApp ?? task.windowApp,
          });
        }

        if (relayTargetWin) {
          const requestedRelayChat = sanitizeBoundChatTitle(dir.relayInstruction.chatTitle);
          const requestedRelayPanel = normalizeChatPanel(dir.relayInstruction.chatPanel);
          const relayTargetSiblings = this.findSiblingTasksForWindow(task, relayTargetWin);

          if (task.chatTitle && requestedRelayChat && !chatTitlesMatch(task.chatTitle, requestedRelayChat)) {
            relayedNote = `Refused relay to ${relayTargetWin.app}: requested chat "${requestedRelayChat}" does not match bound chat "${task.chatTitle}".`;
            this.appendActivity(task, {
              kind: 'error',
              summary: relayedNote,
              windowId: relayTargetWin.id,
              windowApp: relayTargetWin.app,
            });
          } else if (
            isIdeQuickActionKind(relayTargetWin.agentKind) &&
            relayTargetSiblings.length > 0 &&
            !(task.chatTitle || requestedRelayChat)
          ) {
            await this.escalateUnboundSharedWindowChat(task, relayTargetWin, relayTargetSiblings);
            return this.cloneTask(task);
          } else {
            const effectiveChatTitle = task.chatTitle ?? requestedRelayChat;
            const effectiveChatPanel = task.chatPanel ?? requestedRelayPanel;
            try {
              const relayRes = await this.enqueueRelay(() =>
                this.relay.relayToWindow(relayTargetWin.id, dir.relayInstruction!.message, {
                  liveViewActive: false,
                  actor: 'scheduler',
                  mediaPaths: dir.relayInstruction!.mediaPaths,
                  expectedProjectPath: task.projectPath,
                  expectedApp: task.windowApp,
                  chatTitle: effectiveChatTitle,
                  chatPanel: effectiveChatPanel,
                }),
              );
              if (relayRes.refused) {
                relayedNote = `Refused relay to ${relayTargetWin.app}: ${relayRes.error || relayRes.reason || 'project/chat mismatch'}`;
                this.appendActivity(task, {
                  kind: 'error',
                  summary: relayedNote,
                  windowId: relayTargetWin.id,
                  windowApp: relayTargetWin.app,
                });
              } else {
                const boundChatNow = sanitizeBoundChatTitle(relayRes.selectedChat ?? effectiveChatTitle);
                if (boundChatNow && !task.chatTitle) {
                  task.chatTitle = boundChatNow;
                }
                const boundPanelNow = normalizeChatPanel(relayRes.panel ?? effectiveChatPanel);
                if (boundPanelNow && !task.chatPanel) {
                  task.chatPanel = boundPanelNow;
                }
                this.windowBusyOwner.set(relayTargetWin.id, { taskId: task.id, sinceMs: Date.now() });
                if (projKey) this.projectBusyOwner.set(projKey, { taskId: task.id, sinceMs: Date.now() });
                relayedNote = `Instructed ${relayTargetWin.app}${task.chatTitle ? ` [chat: "${task.chatTitle}"]` : ''}: "${dir.relayInstruction.message.slice(0, 140)}" (${relayRes.delivered ? 'confirmed' : 'sent'})`;
                this.appendActivity(task, {
                  kind: 'instructed_window',
                  summary: relayedNote,
                  detail: dir.relayInstruction.message,
                  windowId: relayTargetWin.id,
                  windowApp: relayTargetWin.app,
                  screenshotUrl: relayRes.screenshotUrl,
                });
              }
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              relayedNote = `Could not instruct ${relayTargetWin.app}: ${errMsg}`;
              this.appendActivity(task, {
                kind: 'error',
                summary: relayedNote,
                windowId: relayTargetWin.id,
                windowApp: relayTargetWin.app,
              });
            }
          }
        }
      }

      // Apply milestones & progress updates
      const finishIso = new Date().toISOString();
      if (dir?.addMilestones && dir.addMilestones.length > 0) {
        for (const title of dir.addMilestones) {
          if (!task.milestones.some((m) => m.title.toLowerCase() === title.toLowerCase())) {
            task.milestones.push({
              id: `ms_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
              title,
              done: false,
            });
          }
        }
      }

      const fallbackSignal = !dir
        ? analyzeTaskChatOutcome({
            task,
            text: execRes.markdown,
            windowStatus: resolvedWin?.status,
            source: 'task_chat',
          })
        : null;

      const completedTitles = new Set<string>(dir?.completedMilestones ?? []);
      if (completedTitles.size === 0 && execRes.markdown) {
        for (const inferred of matchCompletedMilestonesInText(execRes.markdown, task.milestones)) {
          completedTitles.add(inferred);
        }
      }
      for (const completedTitle of completedTitles) {
        const lower = completedTitle.toLowerCase();
        const match = task.milestones.find(
          (m) => !m.done && (m.title.toLowerCase() === lower || m.title.toLowerCase().includes(lower) || lower.includes(m.title.toLowerCase())),
        );
        if (match) {
          match.done = true;
          match.completedAt = finishIso;
          this.appendActivity(task, {
            kind: 'milestone_done',
            summary: `Completed milestone: ${match.title}`,
          });
        }
      }

      if (dir?.blocker !== undefined) {
        task.currentBlocker = dir.blocker ?? undefined;
      } else if (fallbackSignal?.hasBlocker && fallbackSignal.blockerText) {
        task.currentBlocker = fallbackSignal.blockerText;
      }
      if (dir?.nextPlannedAction) {
        task.nextPlannedAction = dir.nextPlannedAction;
      }
      if (dir?.decision) {
        task.lastDecision = dir.decision;
      }
      const summaryText =
        dir?.summary ||
        fallbackSignal?.summary ||
        extractConciseTaskSummary(execRes.markdown, 220) ||
        'Completed autonomous check.';
      task.lastSummary = summaryText;

      // Handle interactive question escalation to user
      let newQuestion: InteractivePrompt | undefined;
      const allMilestonesDone = task.milestones.length > 0 && task.milestones.every((m) => m.done);
      if (dir?.userQuestion && dir.userQuestion.options.length > 0) {
        newQuestion = {
          ...dir.userQuestion,
          id: `tq_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          taskId: task.id,
          askedAt: finishIso,
        };
        task.pendingQuestion = newQuestion;
        task.status = 'waiting_user';
        task.staleNote = undefined;
        task.schedule.nextCheckAt = undefined;
      } else if (dir?.status) {
        task.status = dir.status;
        if (dir.status === 'active' || dir.status === 'completed') {
          task.pendingQuestion = undefined;
          task.staleNote = undefined;
        }
      } else if (fallbackSignal?.verifiedDone) {
        task.status = 'completed';
        task.pendingQuestion = undefined;
        task.staleNote = undefined;
      } else if (task.currentBlocker) {
        task.status = 'blocked';
      } else if (allMilestonesDone) {
        task.status = 'completed';
        task.pendingQuestion = undefined;
        task.staleNote = undefined;
      } else if (task.status === 'blocked' && !task.currentBlocker) {
        task.status = 'active';
        task.staleNote = undefined;
      }

      // If all milestones are now verified done and no blocker/question/explicit pause exists, auto-complete!
      if (
        allMilestonesDone &&
        task.status === 'active' &&
        !task.currentBlocker &&
        !newQuestion
      ) {
        task.status = 'completed';
      }

      // Derive meaningful progress from milestones, directive hint, and real execution state
      const verifiedBoundWindowStatus = this.effectiveWindowStatusForTask(
        task,
        resolvedWin,
        verifiedActiveChatTitle ?? boundWindowOutput?.chatTitle ?? boundWindowOutput?.conversation?.chatTitle,
      );
      task.progress = computeTaskProgress({
        status: task.status,
        milestones: task.milestones,
        acceptanceCriteria: task.acceptanceCriteria,
        activity: task.activity,
        checkCount: task.schedule.checkCount,
        currentProgress: task.progress,
        explicitProgress: dir?.progress ?? fallbackSignal?.suggestedProgress,
        boundWindowStatus: verifiedBoundWindowStatus,
        hasObservedWork: Boolean(
          relayedNote ||
            (realitySnapshot && realitySnapshot.recentCommitsSinceLastUpdate.length > 0) ||
            (boundWindowOutput &&
              !boundWindowOutput.workspaceMismatch &&
              boundWindowOutput.status === 'idle' &&
              boundWindowOutput.source !== 'none'),
        ),
      });

      if (
        isReconcile &&
        task.status === 'waiting_user' &&
        realitySnapshot &&
        realitySnapshot.boundWindowExpected &&
        !realitySnapshot.boundWindowOpen
      ) {
        task.staleNote = `${task.windowApp || 'Bound window'} is closed · Still need this?`;
      }

      // Completion & terminal handling
      if (task.status === 'completed') {
        task.progress = 100;
        task.completedAt = finishIso;
        task.schedule.enabled = false;
        task.schedule.nextCheckAt = undefined;
        task.currentBlocker = undefined;
        task.pendingQuestion = undefined;
        task.staleNote = undefined;
        task.staleReason = undefined;
        task.staleAt = undefined;
        for (const m of task.milestones) {
          if (!m.done) {
            m.done = true;
            m.completedAt = finishIso;
          }
        }
      } else if (task.status === 'stale') {
        task.staleAt = finishIso;
        task.staleReason = task.staleReason ?? 'abandoned';
        task.staleNote = task.staleNote || summaryText;
        task.schedule.enabled = false;
        task.schedule.nextCheckAt = undefined;
        task.currentBlocker = undefined;
        task.pendingQuestion = undefined;
      } else if (task.status === 'paused' || task.status === 'failed' || task.status === 'waiting_user') {
        task.schedule.nextCheckAt = undefined;
      } else {
        // Check if maxChecks or one-shot reached
        if (
          task.schedule.mode === 'once' ||
          (task.schedule.maxChecks !== undefined && task.schedule.checkCount >= task.schedule.maxChecks)
        ) {
          task.schedule.enabled = false;
          task.schedule.nextCheckAt = undefined;
        } else {
          if (dir?.nextCheckInMinutes && task.schedule.mode === 'interval') {
            task.schedule.intervalMinutes = dir.nextCheckInMinutes;
          }
          task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date(), dir?.nextCheckInMinutes);
        }
      }

      // Append decision/check activity entry
      this.appendActivity(task, {
        kind:
          task.status === 'completed'
            ? 'completed'
            : newQuestion
              ? 'question_asked'
              : task.currentBlocker
                ? 'blocker'
                : 'decision',
        summary: summaryText,
        detail: execRes.markdown && execRes.markdown !== summaryText ? execRes.markdown.slice(0, 1200) : undefined,
        decision: dir?.decision,
        actionTaken: relayedNote || dir?.actionTaken,
        blocker: task.currentBlocker,
        windowId: resolvedWin?.id ?? task.windowId,
        windowApp: resolvedWin?.app ?? task.windowApp,
        screenshotUrl: execRes.screenshotUrl,
      });

      await this.store.logAudit({
        actor: 'scheduler',
        action: 'task_autonomous_check',
        target: `${task.shortId}: ${task.title}`,
        summary: `${summaryText} (status=${task.status}, progress=${task.progress}%)`,
        details: {
          taskId: task.id,
          triggerReason,
          decision: dir?.decision,
          actionTaken: relayedNote || dir?.actionTaken,
          blocker: task.currentBlocker,
        },
        outcome: task.status === 'failed' ? 'error' : 'ok',
        controlState: this.control.getState(),
      });

      // Notify user & post to General Chat on meaningful updates
      const shouldNotifyChat =
        triggerReason === 'manual' ||
        triggerReason === 'user_answered' ||
        task.status === 'completed' ||
        task.status === 'waiting_user' ||
        Boolean(task.currentBlocker) ||
        Boolean(relayedNote) ||
        Boolean(dir?.notifyUser);

      if (shouldNotifyChat) {
        const statusHeading =
          task.status === 'completed'
            ? `Task Completed — **${task.shortId}: ${task.title}**`
            : task.status === 'waiting_user'
              ? `Input Needed — **${task.shortId}: ${task.title}**`
              : task.currentBlocker
                ? `Blocker Spotted — **${task.shortId}: ${task.title}**`
                : `Task Update — **${task.shortId}: ${task.title}** (${task.progress}%)`;

        const bodyLines = [statusHeading, '', execRes.markdown || summaryText];
        if (relayedNote) bodyLines.push('', `> ${relayedNote}`);
        if (task.nextPlannedAction && task.status !== 'completed') {
          bodyLines.push('', `_Next planned step:_ ${task.nextPlannedAction}`);
        }

        const msg: ChatMessage = {
          id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          channel: `task:${task.id}`,
          role: 'steward',
          markdown: bodyLines.join('\n'),
          timestamp: new Date().toISOString(),
          screenshotUrl: execRes.screenshotUrl,
          attachments: execRes.attachments && execRes.attachments.length > 0 ? execRes.attachments : undefined,
          interactivePrompt: newQuestion,
          referencedTaskIds: [task.id],
          taskUpdates: [
            {
              taskId: task.id,
              shortId: task.shortId,
              title: task.title,
              action: task.status === 'completed' ? 'completed' : 'checked',
              status: task.status,
              progress: task.progress,
              nextCheckAt: task.schedule.nextCheckAt,
              windowApp: task.windowApp,
              summary: summaryText.slice(0, 140),
            },
          ],
        };
        this.callbacks.onChatMessage?.(msg);
      }

      if (task.status === 'completed') {
        this.callbacks.onNotify?.('task_completed', `${task.shortId} Completed`, `${task.title}: ${summaryText}`, {
          taskId: task.id,
          windowId: task.windowId,
        });
      } else if (newQuestion) {
        this.callbacks.onNotify?.('task_waiting', `${task.shortId} needs your decision`, newQuestion.question, {
          taskId: task.id,
          windowId: task.windowId,
        });
      } else if (task.currentBlocker) {
        this.callbacks.onNotify?.('task_blocked', `${task.shortId} hit a blocker`, task.currentBlocker, {
          taskId: task.id,
          windowId: task.windowId,
        });
      } else if (dir?.notifyUser) {
        this.callbacks.onNotify?.('task_progress', `${task.shortId} progress (${task.progress}%)`, summaryText, {
          taskId: task.id,
          windowId: task.windowId,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      task.lastSummary = `Check error: ${msg}`;
      task.schedule.nextCheckAt = computeTaskNextCheckAt(task.schedule, new Date(), 5);
      this.appendActivity(task, {
        kind: 'error',
        summary: `Autonomous check failed: ${msg}`,
      });
    } finally {
      task.isChecking = false;
      this.checkingTaskIds.delete(task.id);
      if (winKey && this.activeWindowLocks.get(winKey) === task.id) {
        this.activeWindowLocks.delete(winKey);
      }
      if (projKey && this.activeProjectLocks.get(projKey) === task.id) {
        this.activeProjectLocks.delete(projKey);
      }
      const handoffText = [task.lastSummary, task.nextPlannedAction ? `Next: ${task.nextPlannedAction}` : '']
        .filter(Boolean)
        .join(' · ');
      const stillOwnsBusyWindow = Boolean(
        task.windowId && this.windowBusyOwner.get(task.windowId)?.taskId === task.id,
      );
      const stillOwnsBusyProject = Boolean(
        projKey && this.projectBusyOwner.get(projKey)?.taskId === task.id,
      );
      const isTerminalOrPaused =
        task.status === 'completed' ||
        task.status === 'paused' ||
        task.status === 'stale' ||
        task.status === 'waiting_user' ||
        task.status === 'failed';
      if (isTerminalOrPaused || (!stillOwnsBusyWindow && !stillOwnsBusyProject)) {
        this.releaseTaskResourcesAndWakeWaiters(
          task,
          handoffText || 'Finished check cycle and released shared resource',
        );
      } else if (handoffText) {
        this.recordResourceHandoff(task, handoffText);
      }
      this.markTaskDirty(task.id);
      await this.save();

      if (
        this.pendingRecheckAfterCurrent.delete(task.id) &&
        (task.status === 'active' || task.status === 'blocked') &&
        task.schedule.enabled
      ) {
        const timer = setTimeout(() => {
          this.wakeupTimers.delete(timer);
          void this.runCheck(task.id, 'window_event');
        }, 250);
        this.wakeupTimers.add(timer);
      }
    }

    return this.cloneTask(task);
  }

  /**
   * Evaluates all tasks whose `schedule.nextCheckAt <= now` and runs due autonomous checks.
   * Tasks on different windows run concurrently; tasks sharing the same window are automatically coordinated.
   */
  public async tick(now = new Date()): Promise<AgentTask[]> {
    // Periodic deterministic stale-task sweep (auto-completes proven-done work, moves stale/abandoned out of active)
    if (now.getTime() - this.lastStaleSweepMs >= this.stalePolicy.sweepIntervalMs) {
      await this.sweepStaleTasks({ now }).catch(() => undefined);
    }

    // Safety net: clear stale waitingOnTaskId references if the owner is gone or no longer holding resources
    for (const t of this.tasks) {
      if (!t.waitingOnTaskId) continue;
      const owner = this.tasks.find((o) => o.id === t.waitingOnTaskId);
      if (
        !owner ||
        owner.status === 'completed' ||
        owner.status === 'paused' ||
        owner.status === 'stale' ||
        owner.status === 'waiting_user' ||
        owner.status === 'failed'
      ) {
        t.waitingOnTaskId = undefined;
        t.waitingOnTaskShortId = undefined;
        t.waitingOnReason = undefined;
        t.schedule.nextCheckAt = now.toISOString();
      }
    }

    const due = this.tasks.filter((t) => {
      if (this.checkingTaskIds.has(t.id)) return false;
      if (t.status !== 'active' && t.status !== 'blocked') return false;
      if (!t.schedule.enabled || !t.schedule.nextCheckAt) return false;
      return new Date(t.schedule.nextCheckAt).getTime() <= now.getTime();
    });

    if (due.length === 0) return [];

    // Sort by priority then nextCheckAt so higher-priority tasks acquire shared window locks first
    due.sort((a, b) => {
      const pa = PRIORITY_RANK[a.priority] ?? 1;
      const pb = PRIORITY_RANK[b.priority] ?? 1;
      if (pa !== pb) return pa - pb;
      return new Date(a.schedule.nextCheckAt!).getTime() - new Date(b.schedule.nextCheckAt!).getTime();
    });

    // Run independent windows in parallel, while same-window tasks coordinate via activeWindowLocks
    const seenWindows = new Set<string>();
    const batch: AgentTask[] = [];
    for (const t of due) {
      const key = this.windowKeyForTask(t);
      if (key && seenWindows.has(key)) {
        // Leave second same-window task for next tick / after lead task completes
        continue;
      }
      if (key) seenWindows.add(key);
      batch.push(t);
    }

    const results = await Promise.all(batch.map((t) => this.runCheck(t.id, 'scheduled')));
    return results.filter((t): t is AgentTask => t !== null);
  }

  public describeSchedule(schedule: TaskSchedule): string {
    if (!schedule.enabled) return 'paused';
    if (schedule.mode === 'interval') {
      const mins = schedule.intervalMinutes ?? 10;
      return mins >= 60 && mins % 60 === 0
        ? `every ${mins / 60}h`
        : `every ${mins}m`;
    }
    if (schedule.mode === 'cron' && schedule.cron) {
      return `cron (${schedule.cron})`;
    }
    if (schedule.mode === 'once' && schedule.runAt) {
      return `once at ${new Date(schedule.runAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    }
    return 'scheduled';
  }

  /**
   * Builds a concise markdown context block describing all tasks for StewardAgent's system prompt.
   */
  public buildSystemPromptSummary(highlightRefs: string[] = []): string {
    if (this.tasks.length === 0) {
      return '_No delegated tasks yet._';
    }
    const highlightSet = new Set(highlightRefs.map((r) => r.replace(/^#/, '').toUpperCase()));
    const active = this.tasks.filter(
      (t) => t.status !== 'completed' && t.status !== 'failed' && t.status !== 'stale',
    );
    const recentDone = this.tasks
      .filter((t) => t.status === 'completed' || t.status === 'failed' || t.status === 'stale')
      .slice(0, 6);
    const lines: string[] = [];

    for (const t of [...active, ...recentDone]) {
      const highlighted = highlightSet.has(t.shortId.toUpperCase()) || highlightSet.has(t.id.toUpperCase());
      const parts = [
        `- [${t.shortId}]${highlighted ? ' (REFERENCED)' : ''} **${t.title}**`,
        `status=${t.status}`,
        `progress=${t.progress}%`,
        `priority=${t.priority}`,
        `schedule=${this.describeSchedule(t.schedule)}`,
      ];
      if (t.schedule.nextCheckAt) parts.push(`nextCheck=${t.schedule.nextCheckAt}`);
      if (t.windowApp) {
        // Only display check-turn serialization tag when a task has NO distinct bound chatTitle
        // (distinct bound chats in an IDE run in parallel tabs, not sequentially queued!).
        const queueTag = !t.chatTitle && t.queuePosition ? ` [checkTurn #${t.queuePosition}]` : '';
        parts.push(
          `window=${t.windowApp}${t.windowId ? `(${t.windowId})` : ''}${queueTag}`,
        );
      }
      if (t.chatTitle) {
        parts.push(`chat="${t.chatTitle}"${t.chatPanel ? `[${t.chatPanel}]` : ''}`);
      } else if (t.queuePosition) {
        parts.push('chat=UNBOUND');
      }
      if (t.currentBlocker) parts.push(`BLOCKER="${t.currentBlocker}"`);
      if (t.pendingQuestion) parts.push(`WAITING_QUESTION="${t.pendingQuestion.question}"`);
      if (t.lastSummary) parts.push(`last="${t.lastSummary.slice(0, 120)}"`);
      lines.push(parts.join(' | '));

      if (highlighted) {
        lines.push(`  Objective: ${t.objective}`);
        lines.push(`  Instructions: ${t.instructions.slice(0, 500)}`);
        if (t.milestones.length > 0) {
          lines.push(`  Milestones: ${t.milestones.map((m) => `${m.done ? '[x]' : '[ ]'} ${m.title}`).join('; ')}`);
        }
        const recentActs = t.activity.slice(-4);
        if (recentActs.length > 0) {
          lines.push(`  Recent activity: ${recentActs.map((a) => `${a.kind}: ${a.summary}`).join(' -> ')}`);
        }
      }
    }
    return lines.join('\n');
  }

  public start(intervalMs = 15_000): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.deltaFlushTimer) {
      clearTimeout(this.deltaFlushTimer);
      this.deltaFlushTimer = null;
    }
    for (const timer of this.windowEventDebounce.values()) {
      clearTimeout(timer);
    }
    this.windowEventDebounce.clear();
    for (const timer of this.wakeupTimers) {
      clearTimeout(timer);
    }
    this.wakeupTimers.clear();
    this.pendingRecheckAfterCurrent.clear();
  }
}
