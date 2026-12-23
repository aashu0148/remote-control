import type {
  AgentTask,
  TaskActivityEntry,
  TaskMilestone,
  TaskStatus,
  WindowStatus,
} from './types.js';

export interface DeriveTaskProgressInput {
  status: TaskStatus;
  milestones: TaskMilestone[];
  acceptanceCriteria: string[];
  activity: TaskActivityEntry[];
  checkCount: number;
  currentProgress: number;
  explicitProgress?: number;
  allowDecrease?: boolean;
  boundWindowStatus?: WindowStatus;
  hasObservedWork?: boolean;
}

export interface TaskChatSignal {
  summary: string;
  verifiedDone: boolean;
  hasPositiveDone: boolean;
  hasIncompleteSignal: boolean;
  hasBlocker: boolean;
  blockerText?: string;
  suggestedProgress?: number;
  matchedMilestones: string[];
  relayedWork: boolean;
}

const COMPLETION_POSITIVE_PATTERNS: RegExp[] = [
  /\b(?:all\s+(?:acceptance\s+)?criteria|all\s+milestones|all\s+tasks?|all\s+items?)\s+(?:are\s+)?(?:met|complete|completed|done|verified|satisfied|passing)\b/i,
  /\b(?:task|objective|redesign|implementation|refactor|fix|work|changes?)\s+(?:is|are|has\s+been|have\s+been)\s+(?:now\s+)?(?:complete|completed|done|finished|verified|implemented|shipped)\b/i,
  /\b(?:finished|completed)\s+(?:the\s+)?(?:work|task|redesign|implementation|refactor|fix|changes|all\s+steps)\b/i,
  /\b(?:marked?\s+(?:as\s+)?complete|ready\s+for\s+review|everything\s+(?:is\s+)?(?:done|complete|completed|passing|green)|all\s+\d+\s+tests?\s+(?:pass|passed|passing)|all\s+tests?\s+(?:pass|passed|passing|are\s+green))\b/i,
  /\b(?:build\s+(?:and\s+tests?\s+)?(?:passed|succeeded|green)|typecheck\s+(?:and\s+tests?\s+)?(?:passed|clean|green))\b/i,
];

const INCOMPLETE_OR_PENDING_PATTERNS: RegExp[] = [
  /\b(?:not\s+(?:yet\s+)?(?:done|complete|completed|finished)|still\s+(?:in\s+progress|working|running|pending|failing|broken)|remains?\s+to\s+be|next\s+step|todo|remaining\s+(?:work|items|tasks|issues)|waiting\s+(?:for|on)\s+(?:your|user|input|approval|decision)|blocked\s+(?:by|on))\b/i,
  /\b(?:failed|failing|compilation\s+error|type\s*error|syntax\s*error|test(?:s)?\s+failed|\d+\s+failed)\b/i,
  /\b(?:i\s+(?:just\s+)?(?:told|asked|instructed|relayed|sent|handed)\s+(?:it|them|the\s+agent|antigravity|cursor|claude|codex|vscode))\b/i,
];

const BLOCKER_PATTERNS: RegExp[] = [
  /\b(?:blocked\s+(?:by|on)\s+[^\n.]+|cannot\s+proceed\s+[^\n.]+|hit\s+a\s+blocker[^\n.]*|needs?\s+your\s+(?:decision|approval|input|credentials?))\b/i,
];

const PROGRESS_WORK_PATTERNS: RegExp[] = [
  /\b(?:edited|updated|created|modified|implemented|refactored|added|fixed|built|wrote|committed|verified|tested|passed)\b/i,
];

/**
 * Normalizes a task's milestone list, optionally seeding milestones from acceptance criteria
 * when no explicit milestones were provided so progress always reflects real deliverables.
 */
export function seedMilestonesFromCriteria(
  milestones: TaskMilestone[],
  acceptanceCriteria: string[],
  makeId: (index: number) => string,
): TaskMilestone[] {
  if (milestones.length > 0) return milestones;
  const cleaned = acceptanceCriteria.map((c) => c.trim()).filter(Boolean);
  if (cleaned.length === 0) return [];
  return cleaned.map((title, idx) => ({
    id: makeId(idx),
    title,
    done: false,
  }));
}

/**
 * Extracts a concise single-line summary from markdown/agent text for `task.lastSummary`.
 */
export function extractConciseTaskSummary(markdown: string, maxLen = 180): string {
  const cleaned = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[-*•]\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim();

  const lines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^---+$/.test(l));

  const firstMeaningful =
    lines.find((l) => l.length >= 12 && !/^(?:summary|update|status|result):?$/i.test(l)) ??
    lines[0] ??
    '';

  const singleLine = firstMeaningful.replace(/\s+/g, ' ').trim();
  if (!singleLine) return '';
  return singleLine.length > maxLen ? `${singleLine.slice(0, maxLen - 1).trimEnd()}…` : singleLine;
}

/**
 * Checks whether a milestone title is explicitly described as completed in freeform text
 * (e.g. markdown checkboxes `- [x] Milestone title` or `"Milestone title" done/completed`).
 */
export function matchCompletedMilestonesInText(
  text: string,
  milestones: TaskMilestone[],
): string[] {
  if (!text.trim() || milestones.length === 0) return [];
  const matched: string[] = [];
  const lower = text.toLowerCase();

  for (const m of milestones) {
    if (m.done) continue;
    const titleLower = m.title.trim().toLowerCase();
    if (titleLower.length < 3) continue;
    const escaped = titleLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const checkedBoxRe = new RegExp(`\\[x\\]\\s*[^\\n]*${escaped}`, 'i');
    const donePhraseRe = new RegExp(
      `(?:${escaped}[^\\n.]{0,40}\\b(?:done|completed|complete|verified|passing|passed|finished)\\b|(?:completed|finished|verified|implemented)[^\\n.]{0,30}${escaped})`,
      'i',
    );
    if (checkedBoxRe.test(text) || donePhraseRe.test(lower)) {
      matched.push(m.title);
    }
  }
  return matched;
}

/**
 * Derives a real, meaningful 0–100 progress percentage from milestones, acceptance criteria,
 * explicit progress hints, and real lifecycle execution state.
 * Guarantees completed tasks are always 100%, milestone completions are never overwritten by 0%,
 * and active/in-progress work never stays stuck at 0%.
 */
export function computeTaskProgress(input: DeriveTaskProgressInput): number {
  const {
    status,
    milestones,
    activity,
    checkCount,
    currentProgress,
    explicitProgress,
    allowDecrease = false,
    boundWindowStatus,
    hasObservedWork = false,
  } = input;

  if (status === 'completed') {
    return 100;
  }

  const safeCurrent = Number.isFinite(currentProgress)
    ? Math.max(0, Math.min(100, Math.round(currentProgress)))
    : 0;
  const safeExplicit =
    explicitProgress !== undefined && Number.isFinite(explicitProgress)
      ? Math.max(0, Math.min(100, Math.round(explicitProgress)))
      : undefined;

  const hasMilestones = milestones.length > 0;
  const doneCount = hasMilestones ? milestones.filter((m) => m.done).length : 0;
  const milestonePct = hasMilestones ? Math.round((doneCount / milestones.length) * 100) : 0;

  // Compute an evidence-based lifecycle floor when work has clearly started or progressed
  let lifecycleFloor = 0;
  const hasReview = activity.some((a) => a.kind === 'review_result' || a.kind === 'milestone_done');
  const hasInstructed = activity.some((a) => a.kind === 'instructed_window');
  const hasDecisionOrCheck =
    checkCount > 0 || activity.some((a) => a.kind === 'decision' || a.kind === 'observation');

  if (hasReview || hasObservedWork) {
    lifecycleFloor = Math.max(lifecycleFloor, 40);
  }
  if (hasInstructed || boundWindowStatus === 'working') {
    lifecycleFloor = Math.max(lifecycleFloor, 20);
  }
  if (hasDecisionOrCheck) {
    lifecycleFloor = Math.max(lifecycleFloor, 10);
  }

  let derived: number;
  if (hasMilestones) {
    if (doneCount === milestones.length) {
      return 100;
    }
    if (safeExplicit !== undefined) {
      if (safeExplicit === 0 && (doneCount > 0 || lifecycleFloor > 0)) {
        // Guard against LLM template default `progress: 0` wiping real progress
        derived = Math.max(milestonePct, lifecycleFloor);
      } else if (allowDecrease) {
        derived = safeExplicit;
      } else {
        // Respect explicit progress while never dropping below completed milestone ratio
        derived = Math.max(safeExplicit, milestonePct);
      }
    } else {
      // No explicit progress given: use milestone ratio, or a modest in-progress floor (< next milestone)
      const firstStepCap = Math.max(10, Math.min(25, Math.floor(100 / (milestones.length + 1))));
      derived = doneCount > 0 ? milestonePct : Math.min(firstStepCap, lifecycleFloor);
    }
    // Never claim 100% while incomplete milestones remain (unless status === 'completed', handled above)
    derived = Math.min(99, derived);
  } else {
    if (safeExplicit !== undefined) {
      if (safeExplicit === 0 && (safeCurrent > 0 || lifecycleFloor > 0) && !allowDecrease) {
        derived = Math.max(safeCurrent, lifecycleFloor);
      } else {
        derived = safeExplicit;
      }
    } else {
      derived = Math.max(safeCurrent, lifecycleFloor);
    }
    // Keep non-completed tasks under 100 unless explicitly patched
    if (!allowDecrease && derived >= 100) {
      derived = 95;
    }
  }

  if (!allowDecrease && derived < safeCurrent) {
    derived = safeCurrent;
  }

  return Math.max(0, Math.min(100, Math.round(derived)));
}

/**
 * Inspects a Steward chat turn or a settled coding-agent reply for a task to extract
 * a fresh summary, milestone completions, progress hints, and verified completion signals
 * when structured directives were omitted.
 */
export function analyzeTaskChatOutcome(params: {
  task: Pick<AgentTask, 'title' | 'objective' | 'milestones' | 'acceptanceCriteria' | 'progress'>;
  text: string;
  steps?: string[];
  hasPendingQuestion?: boolean;
  windowStatus?: WindowStatus;
  source: 'task_chat' | 'window_reply';
}): TaskChatSignal {
  const { task, text, steps = [], hasPendingQuestion = false, windowStatus, source } = params;
  const trimmed = text.trim();
  const summary = extractConciseTaskSummary(trimmed);
  const matchedMilestones = matchCompletedMilestonesInText(trimmed, task.milestones);

  const relayedWork = steps.some((s) =>
    /^(?:relay-message|hand-task|ide-action:send-message|script:relay-message|script:hand-task|script:ide-action)/.test(
      s,
    ),
  );

  // Extract explicit percentage mentioned in text like "Progress: 75%" or "(80% complete)"
  let explicitPct: number | undefined;
  const pctMatch = trimmed.match(/\b(?:progress\s*[:=]\s*|at\s+)?(\d{1,3})%\s*(?:complete|done|progress)?/i);
  if (pctMatch) {
    const val = Number.parseInt(pctMatch[1], 10);
    if (Number.isFinite(val) && val > 0 && val <= 100) {
      explicitPct = val;
    }
  }

  const blockerMatch = BLOCKER_PATTERNS.map((re) => trimmed.match(re)).find(Boolean);
  const hasBlocker =
    windowStatus === 'error' ||
    Boolean(blockerMatch && !/\bno\s+blockers?\b/i.test(trimmed));
  const blockerText = hasBlocker
    ? (blockerMatch?.[0]?.trim().slice(0, 180) ?? (windowStatus === 'error' ? summary : undefined))
    : undefined;

  const hasPositiveDone = COMPLETION_POSITIVE_PATTERNS.some((re) => re.test(trimmed));
  const hasIncompleteSignal = INCOMPLETE_OR_PENDING_PATTERNS.some((re) => re.test(trimmed));
  const hasWorkSignal = PROGRESS_WORK_PATTERNS.some((re) => re.test(trimmed));

  const remainingUndoneAfterMatch =
    task.milestones.length > 0
      ? task.milestones.filter(
          (m) => !m.done && !matchedMilestones.some((t) => t.toLowerCase() === m.title.toLowerCase()),
        ).length
      : 0;
  const allMilestonesSatisfied =
    task.milestones.length > 0 &&
    matchedMilestones.length > 0 &&
    remainingUndoneAfterMatch === 0;

  // Conservative completion verification:
  // Only mark verifiedDone directly from chat when we have positive completion evidence,
  // no incomplete/failure/relay-only signals, no blocker, and no pending user question.
  const verifiedDone =
    !hasPendingQuestion &&
    !hasBlocker &&
    !hasIncompleteSignal &&
    !relayedWork &&
    (source === 'task_chat'
      ? hasPositiveDone || allMilestonesSatisfied
      : allMilestonesSatisfied);

  let suggestedProgress = explicitPct;
  if (verifiedDone) {
    suggestedProgress = 100;
  } else if (suggestedProgress === undefined) {
    if (task.milestones.length > 0 && matchedMilestones.length > 0) {
      const doneTotal =
        task.milestones.filter((m) => m.done).length + matchedMilestones.length;
      suggestedProgress = Math.min(99, Math.round((doneTotal / task.milestones.length) * 100));
    } else if (relayedWork) {
      suggestedProgress = Math.max(task.progress, 25);
    } else if (source === 'window_reply' && windowStatus === 'idle' && (hasPositiveDone || hasWorkSignal)) {
      // Coding agent finished a turn and posted real work; advance progress visibly while verification runs
      suggestedProgress = Math.max(task.progress, hasPositiveDone ? 80 : 50);
    } else if (source === 'task_chat' && hasWorkSignal) {
      suggestedProgress = Math.max(task.progress, 35);
    }
  }

  return {
    summary,
    verifiedDone,
    hasPositiveDone,
    hasIncompleteSignal,
    hasBlocker,
    blockerText,
    suggestedProgress,
    matchedMilestones,
    relayedWork,
  };
}
