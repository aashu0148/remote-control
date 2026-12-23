import type { AgentTask, TaskDelta, WindowEntry } from './types';

const RECENT_COMPLETED_WINDOW_MS = 10 * 60_000;

/**
 * Fast structural equality check for two AgentTask snapshots so unchanged tasks
 * preserve object identity (`===`) and `React.memo` list items skip re-renders.
 */
export function tasksAreEquivalent(a: AgentTask, b: AgentTask): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.updatedAt !== b.updatedAt ||
    a.status !== b.status ||
    a.progress !== b.progress ||
    a.isChecking !== b.isChecking ||
    a.title !== b.title ||
    a.lastSummary !== b.lastSummary ||
    a.lastDecision !== b.lastDecision ||
    a.currentBlocker !== b.currentBlocker ||
    a.nextPlannedAction !== b.nextPlannedAction ||
    a.queuePosition !== b.queuePosition ||
    a.windowId !== b.windowId ||
    a.windowApp !== b.windowApp ||
    a.waitingOnTaskId !== b.waitingOnTaskId ||
    a.waitingOnTaskShortId !== b.waitingOnTaskShortId ||
    a.staleNote !== b.staleNote ||
    a.staleReason !== b.staleReason ||
    a.staleAt !== b.staleAt ||
    a.completedAt !== b.completedAt ||
    a.schedule.enabled !== b.schedule.enabled ||
    a.schedule.nextCheckAt !== b.schedule.nextCheckAt ||
    a.schedule.checkCount !== b.schedule.checkCount ||
    a.milestones.length !== b.milestones.length ||
    a.activity.length !== b.activity.length ||
    Boolean(a.pendingQuestion) !== Boolean(b.pendingQuestion) ||
    a.pendingQuestion?.id !== b.pendingQuestion?.id ||
    a.pendingQuestion?.answered !== b.pendingQuestion?.answered
  ) {
    return false;
  }

  for (let i = 0; i < a.milestones.length; i += 1) {
    const ma = a.milestones[i];
    const mb = b.milestones[i];
    if (ma.id !== mb.id || ma.title !== mb.title || ma.done !== mb.done) {
      return false;
    }
  }

  const lastA = a.activity[a.activity.length - 1];
  const lastB = b.activity[b.activity.length - 1];
  if (lastA?.id !== lastB?.id) {
    return false;
  }

  return true;
}

/**
 * Upserts a single updated task while keeping all untouched task object references identical.
 */
export function applyTaskUpdate(prev: AgentTask[], updated: AgentTask): AgentTask[] {
  const idx = prev.findIndex((t) => t.id === updated.id);
  if (idx === -1) {
    return [updated, ...prev];
  }
  if (tasksAreEquivalent(prev[idx], updated)) {
    return prev;
  }
  const next = prev.slice();
  next[idx] = updated;
  return next;
}

/**
 * Applies a batched `tasks_delta` payload (changed + deleted tasks) in one pass,
 * returning the exact same array reference if nothing actually changed.
 */
export function applyTasksDelta(prev: AgentTask[], delta: TaskDelta): AgentTask[] {
  const deletedSet = delta.deletedIds.length > 0 ? new Set(delta.deletedIds) : null;
  const updatedById = new Map<string, AgentTask>();
  for (const t of delta.updated) {
    if (!deletedSet?.has(t.id)) {
      updatedById.set(t.id, t);
    }
  }

  if (updatedById.size === 0 && (!deletedSet || deletedSet.size === 0)) {
    return prev;
  }

  let changed = false;
  const next: AgentTask[] = [];
  const seen = new Set<string>();

  for (const existing of prev) {
    if (deletedSet?.has(existing.id)) {
      changed = true;
      continue;
    }
    const replacement = updatedById.get(existing.id);
    if (replacement) {
      seen.add(existing.id);
      if (tasksAreEquivalent(existing, replacement)) {
        next.push(existing);
      } else {
        next.push(replacement);
        changed = true;
      }
    } else {
      next.push(existing);
    }
  }

  // Prepend newly created tasks
  const inserted: AgentTask[] = [];
  for (const t of delta.updated) {
    if (deletedSet?.has(t.id) || seen.has(t.id)) continue;
    inserted.push(t);
    changed = true;
  }

  if (!changed) return prev;
  return inserted.length > 0 ? [...inserted, ...next] : next;
}

/**
 * Reconciles a full tasks snapshot (initial load / WS reconnect) while preserving
 * object references for any task that has not changed since the previous render.
 */
export function reconcileTasksSnapshot(prev: AgentTask[], snapshot: AgentTask[]): AgentTask[] {
  if (prev.length === 0) return snapshot;
  const prevById = new Map(prev.map((t) => [t.id, t]));
  let anyChanged = prev.length !== snapshot.length;
  const next = snapshot.map((incoming, idx) => {
    const existing = prevById.get(incoming.id);
    if (existing && tasksAreEquivalent(existing, incoming)) {
      if (prev[idx]?.id !== existing.id) anyChanged = true;
      return existing;
    }
    anyChanged = true;
    return incoming;
  });
  return anyChanged ? next : prev;
}

function taskMatchesWindow(task: AgentTask, win: WindowEntry): boolean {
  if (task.windowId && task.windowId === win.id) return true;
  if (task.windowApp && task.projectPath && win.projectPath) {
    if (
      task.windowApp.toLowerCase() === win.app.toLowerCase() &&
      task.projectPath.replace(/\/+$/, '').toLowerCase() === win.projectPath.replace(/\/+$/, '').toLowerCase()
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the primary task associated with a window for WindowDetail and Glance.
 * Prioritizes active/checking/waiting tasks, and falls back to a task completed within
 * the last 10 minutes so live completion (100%) stays visible right after finishing.
 */
export function findManagedTaskForWindow(
  tasks: AgentTask[],
  win: WindowEntry,
  nowMs = Date.now(),
): AgentTask | null {
  let activeCandidate: AgentTask | null = null;
  let recentDoneCandidate: AgentTask | null = null;

  for (const t of tasks) {
    if (!taskMatchesWindow(t, win)) continue;
    if (t.status !== 'completed' && t.status !== 'failed' && t.status !== 'stale') {
      if (!activeCandidate || (t.isChecking && !activeCandidate.isChecking)) {
        activeCandidate = t;
      }
      continue;
    }
    if (t.status === 'completed') {
      const doneAtMs = new Date(t.completedAt ?? t.updatedAt).getTime();
      if (Number.isFinite(doneAtMs) && nowMs - doneAtMs <= RECENT_COMPLETED_WINDOW_MS) {
        if (!recentDoneCandidate || doneAtMs > new Date(recentDoneCandidate.completedAt ?? recentDoneCandidate.updatedAt).getTime()) {
          recentDoneCandidate = t;
        }
      }
    }
  }

  return activeCandidate ?? recentDoneCandidate;
}
