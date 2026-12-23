import crypto from 'node:crypto';
import type {
  InteractiveOption,
  InteractivePrompt,
  ProactiveAlert,
  SuggestedAction,
  TaskPriority,
  TaskStatus,
} from './types.js';

export interface TaskActionDirective {
  action: 'create' | 'update' | 'pause' | 'resume' | 'complete' | 'delete' | 'run_now' | 'log_note';
  taskRef?: string; // taskId, shortId (e.g. T1 or #T1), or title match
  title?: string;
  objective?: string;
  instructions?: string;
  acceptanceCriteria?: string[];
  milestones?: string[];
  completedMilestones?: string[];
  addMilestones?: string[];
  priority?: TaskPriority;
  progress?: number;
  status?: TaskStatus;
  windowId?: string;
  windowApp?: string;
  chatTitle?: string;
  chatPanel?: string;
  projectPath?: string;
  scheduleMode?: 'interval' | 'cron' | 'once';
  intervalMinutes?: number;
  cron?: string;
  runAt?: string;
  scheduleEnabled?: boolean;
  blocker?: string | null;
  nextPlannedAction?: string;
  note?: string;
  runImmediately?: boolean;
}

export interface MediaAttachDirective {
  path: string;
  caption?: string;
}

export interface TaskCheckResultDirective {
  decision: string;
  actionTaken: string;
  summary: string;
  progress?: number;
  status?: TaskStatus;
  completedMilestones?: string[];
  addMilestones?: string[];
  blocker?: string | null;
  nextPlannedAction?: string;
  nextCheckInMinutes?: number;
  relayInstruction?: {
    windowId?: string;
    windowApp?: string;
    chatTitle?: string;
    chatPanel?: string;
    message: string;
    mediaPaths?: string[];
  };
  userQuestion?: Omit<InteractivePrompt, 'id'>;
  notifyUser?: boolean;
}

export interface ParsedAgentDirectives {
  cleanMarkdown: string;
  interactivePrompt?: InteractivePrompt;
  suggestedActions: SuggestedAction[];
  proactiveAlerts: ProactiveAlert[];
  taskActions: TaskActionDirective[];
  mediaAttachments: MediaAttachDirective[];
  taskCheckResult?: TaskCheckResultDirective;
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Attempt forgiving extraction of the first JSON object or array
    const objStart = trimmed.indexOf('{');
    const arrStart = trimmed.indexOf('[');
    const start =
      objStart === -1 ? arrStart : arrStart === -1 ? objStart : Math.min(objStart, arrStart);
    if (start === -1) return null;
    const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'));
    if (end <= start) return null;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
}

function normalizeInteractivePrompt(raw: unknown): InteractivePrompt | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const question = typeof obj.question === 'string' ? obj.question.trim() : '';
  const rawOptions = Array.isArray(obj.options) ? obj.options : [];
  if (!question || rawOptions.length === 0) return undefined;

  const options: InteractiveOption[] = [];
  rawOptions.forEach((opt, idx) => {
    if (typeof opt === 'string' && opt.trim()) {
      options.push({ id: `opt_${idx + 1}`, label: opt.trim() });
    } else if (opt && typeof opt === 'object') {
      const o = opt as Record<string, unknown>;
      const label = typeof o.label === 'string' ? o.label.trim() : '';
      if (!label) return;
      options.push({
        id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : `opt_${idx + 1}`,
        label,
        description: typeof o.description === 'string' && o.description.trim() ? o.description.trim() : undefined,
        recommended: Boolean(o.recommended),
        value: typeof o.value === 'string' && o.value.trim() ? o.value.trim() : undefined,
      });
    }
  });

  if (options.length === 0) return undefined;

  return {
    id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : makeId('q'),
    question,
    context: typeof obj.context === 'string' && obj.context.trim() ? obj.context.trim() : undefined,
    multiSelect: Boolean(obj.multiSelect),
    allowCustom: obj.allowCustom === undefined ? true : Boolean(obj.allowCustom),
    submitLabel: typeof obj.submitLabel === 'string' && obj.submitLabel.trim() ? obj.submitLabel.trim() : undefined,
    taskId: typeof obj.taskId === 'string' && obj.taskId.trim() ? obj.taskId.trim() : undefined,
    options: options.slice(0, 8),
  };
}

function normalizeSuggestedActions(raw: unknown): SuggestedAction[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).actions)
      ? ((raw as Record<string, unknown>).actions as unknown[])
      : [];
  const out: SuggestedAction[] = [];
  arr.forEach((item, idx) => {
    if (typeof item === 'string' && item.trim()) {
      out.push({
        id: `sug_${idx + 1}_${crypto.randomBytes(2).toString('hex')}`,
        label: item.trim().slice(0, 64),
        prompt: item.trim(),
        kind: 'prompt',
      });
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const label = typeof o.label === 'string' ? o.label.trim() : '';
      if (!label) return;
      const kindRaw = typeof o.kind === 'string' ? o.kind : 'prompt';
      const kind: SuggestedAction['kind'] =
        kindRaw === 'delegate' || kindRaw === 'view_task' || kindRaw === 'run_task' || kindRaw === 'focus_window'
          ? kindRaw
          : 'prompt';
      out.push({
        id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : `sug_${idx + 1}_${crypto.randomBytes(2).toString('hex')}`,
        label: label.slice(0, 64),
        prompt: typeof o.prompt === 'string' && o.prompt.trim() ? o.prompt.trim() : label,
        kind,
        taskId: typeof o.taskId === 'string' && o.taskId.trim() ? o.taskId.trim() : undefined,
        windowId: typeof o.windowId === 'string' && o.windowId.trim() ? o.windowId.trim() : undefined,
      });
    }
  });
  return out.slice(0, 5);
}

function normalizeProactiveAlerts(raw: unknown): ProactiveAlert[] {
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).alerts)
      ? ((raw as Record<string, unknown>).alerts as unknown[])
      : raw && typeof raw === 'object'
        ? [raw]
        : [];
  const out: ProactiveAlert[] = [];
  arr.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const o = item as Record<string, unknown>;
    const title = typeof o.title === 'string' ? o.title.trim() : '';
    const detail = typeof o.detail === 'string' ? o.detail.trim() : '';
    if (!title || !detail) return;
    const sev = o.severity === 'blocker' || o.severity === 'warning' ? o.severity : 'info';
    out.push({
      id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : `al_${idx + 1}_${crypto.randomBytes(2).toString('hex')}`,
      severity: sev,
      title,
      detail,
      taskId: typeof o.taskId === 'string' && o.taskId.trim() ? o.taskId.trim() : undefined,
      windowId: typeof o.windowId === 'string' && o.windowId.trim() ? o.windowId.trim() : undefined,
      suggestedPrompt: typeof o.suggestedPrompt === 'string' && o.suggestedPrompt.trim() ? o.suggestedPrompt.trim() : undefined,
      suggestedLabel: typeof o.suggestedLabel === 'string' && o.suggestedLabel.trim() ? o.suggestedLabel.trim() : undefined,
    });
  });
  return out.slice(0, 4);
}

function normalizeTaskActions(raw: unknown): TaskActionDirective[] {
  const arr = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const validActions = new Set(['create', 'update', 'pause', 'resume', 'complete', 'delete', 'run_now', 'log_note']);
  const out: TaskActionDirective[] = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const action = typeof o.action === 'string' ? o.action.trim().toLowerCase() : '';
    if (!validActions.has(action)) continue;
    const priority: TaskPriority | undefined =
      o.priority === 'low' || o.priority === 'normal' || o.priority === 'high' ? o.priority : undefined;
    const scheduleMode: TaskActionDirective['scheduleMode'] =
      o.scheduleMode === 'interval' || o.scheduleMode === 'cron' || o.scheduleMode === 'once'
        ? o.scheduleMode
        : undefined;

    const validStatuses = new Set(['active', 'waiting_user', 'blocked', 'paused', 'stale', 'completed', 'failed']);
    const status: TaskStatus | undefined =
      typeof o.status === 'string' && validStatuses.has(o.status) ? (o.status as TaskStatus) : undefined;
    const noteText =
      typeof o.note === 'string' && o.note.trim()
        ? o.note.trim()
        : typeof o.summary === 'string' && o.summary.trim()
          ? o.summary.trim()
          : undefined;

    out.push({
      action: action as TaskActionDirective['action'],
      taskRef:
        typeof o.taskRef === 'string'
          ? o.taskRef.trim()
          : typeof o.taskId === 'string'
            ? o.taskId.trim()
            : typeof o.shortId === 'string'
              ? o.shortId.trim()
              : undefined,
      title: typeof o.title === 'string' ? o.title.trim() : undefined,
      objective: typeof o.objective === 'string' ? o.objective.trim() : undefined,
      instructions: typeof o.instructions === 'string' ? o.instructions.trim() : undefined,
      acceptanceCriteria: Array.isArray(o.acceptanceCriteria)
        ? o.acceptanceCriteria.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
        : undefined,
      milestones: Array.isArray(o.milestones)
        ? o.milestones.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
        : undefined,
      completedMilestones: Array.isArray(o.completedMilestones)
        ? o.completedMilestones.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
        : undefined,
      addMilestones: Array.isArray(o.addMilestones)
        ? o.addMilestones.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
        : undefined,
      priority,
      progress: typeof o.progress === 'number' && Number.isFinite(o.progress) ? Math.max(0, Math.min(100, Math.round(o.progress))) : undefined,
      status,
      windowId: typeof o.windowId === 'string' && o.windowId.trim() ? o.windowId.trim() : undefined,
      windowApp: typeof o.windowApp === 'string' && o.windowApp.trim() ? o.windowApp.trim() : undefined,
      chatTitle:
        typeof o.chatTitle === 'string' && o.chatTitle.trim()
          ? o.chatTitle.trim()
          : typeof o.chat === 'string' && o.chat.trim()
            ? o.chat.trim()
            : undefined,
      chatPanel:
        typeof o.chatPanel === 'string' && o.chatPanel.trim()
          ? o.chatPanel.trim().toLowerCase()
          : typeof o.panel === 'string' && o.panel.trim()
            ? o.panel.trim().toLowerCase()
            : undefined,
      projectPath: typeof o.projectPath === 'string' && o.projectPath.trim() ? o.projectPath.trim() : undefined,
      scheduleMode,
      intervalMinutes:
        typeof o.intervalMinutes === 'number' && Number.isFinite(o.intervalMinutes)
          ? Math.max(1, Math.min(1440, Math.round(o.intervalMinutes)))
          : undefined,
      cron: typeof o.cron === 'string' && o.cron.trim() ? o.cron.trim() : undefined,
      runAt: typeof o.runAt === 'string' && o.runAt.trim() ? o.runAt.trim() : undefined,
      scheduleEnabled: typeof o.scheduleEnabled === 'boolean' ? o.scheduleEnabled : undefined,
      blocker: o.blocker === null ? null : typeof o.blocker === 'string' ? o.blocker.trim() : undefined,
      nextPlannedAction: typeof o.nextPlannedAction === 'string' ? o.nextPlannedAction.trim() : undefined,
      note: noteText,
      runImmediately: typeof o.runImmediately === 'boolean' ? o.runImmediately : undefined,
    });
  }
  return out;
}

function normalizeTaskCheckResult(raw: unknown): TaskCheckResultDirective | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const decision = typeof o.decision === 'string' && o.decision.trim() ? o.decision.trim() : '';
  const actionTaken = typeof o.actionTaken === 'string' && o.actionTaken.trim() ? o.actionTaken.trim() : '';
  const summary = typeof o.summary === 'string' && o.summary.trim() ? o.summary.trim() : decision;
  if (!decision && !actionTaken && !summary && typeof o.status !== 'string' && typeof o.progress !== 'number') {
    return undefined;
  }
  const validStatuses = new Set(['active', 'waiting_user', 'blocked', 'paused', 'stale', 'completed', 'failed']);
  const status = typeof o.status === 'string' && validStatuses.has(o.status) ? (o.status as TaskStatus) : undefined;

  let relayInstruction: TaskCheckResultDirective['relayInstruction'];
  if (o.relayInstruction && typeof o.relayInstruction === 'object') {
    const ri = o.relayInstruction as Record<string, unknown>;
    const mediaPaths = Array.isArray(ri.mediaPaths)
      ? ri.mediaPaths.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : undefined;
    if ((typeof ri.message === 'string' && ri.message.trim()) || (mediaPaths && mediaPaths.length > 0)) {
      relayInstruction = {
        windowId: typeof ri.windowId === 'string' && ri.windowId.trim() ? ri.windowId.trim() : undefined,
        windowApp: typeof ri.windowApp === 'string' && ri.windowApp.trim() ? ri.windowApp.trim() : undefined,
        chatTitle:
          typeof ri.chatTitle === 'string' && ri.chatTitle.trim()
            ? ri.chatTitle.trim()
            : typeof ri.chat === 'string' && ri.chat.trim()
              ? ri.chat.trim()
              : undefined,
        chatPanel:
          typeof ri.chatPanel === 'string' && ri.chatPanel.trim()
            ? ri.chatPanel.trim().toLowerCase()
            : typeof ri.panel === 'string' && ri.panel.trim()
              ? ri.panel.trim().toLowerCase()
              : undefined,
        message: typeof ri.message === 'string' ? ri.message.trim() : '',
        mediaPaths: mediaPaths && mediaPaths.length > 0 ? mediaPaths : undefined,
      };
    }
  }

  const parsedQ = o.userQuestion ? normalizeInteractivePrompt(o.userQuestion) : undefined;

  return {
    decision,
    actionTaken,
    summary,
    progress: typeof o.progress === 'number' && Number.isFinite(o.progress) ? Math.max(0, Math.min(100, Math.round(o.progress))) : undefined,
    status,
    completedMilestones: Array.isArray(o.completedMilestones)
      ? o.completedMilestones.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : undefined,
    addMilestones: Array.isArray(o.addMilestones)
      ? o.addMilestones.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : undefined,
    blocker: o.blocker === null ? null : typeof o.blocker === 'string' ? o.blocker.trim() : undefined,
    nextPlannedAction: typeof o.nextPlannedAction === 'string' && o.nextPlannedAction.trim() ? o.nextPlannedAction.trim() : undefined,
    nextCheckInMinutes:
      typeof o.nextCheckInMinutes === 'number' && Number.isFinite(o.nextCheckInMinutes)
        ? Math.max(1, Math.min(1440, Math.round(o.nextCheckInMinutes)))
        : undefined,
    relayInstruction,
    userQuestion: parsedQ,
    notifyUser: typeof o.notifyUser === 'boolean' ? o.notifyUser : undefined,
  };
}

function normalizeMediaAttachments(raw: unknown): MediaAttachDirective[] {
  const arr = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : typeof raw === 'string' ? [raw] : [];
  const out: MediaAttachDirective[] = [];
  for (const item of arr) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ path: item.trim() });
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      const filePath =
        typeof o.path === 'string'
          ? o.path.trim()
          : typeof o.filePath === 'string'
            ? o.filePath.trim()
            : '';
      if (!filePath) continue;
      out.push({
        path: filePath,
        caption: typeof o.caption === 'string' && o.caption.trim() ? o.caption.trim().slice(0, 240) : undefined,
      });
    }
  }
  return out.slice(0, 8);
}

/**
 * Strips all complete and in-progress `[STEWARD_*]` structured blocks from streaming markdown
 * so users never see raw JSON directives while Claude is streaming a response.
 */
export function sanitizeStreamingDirectives(markdown: string): string {
  return markdown
    .replace(/\[ATTACH_SCREENSHOT(?::[A-Za-z0-9_-]+)?\]/g, '')
    .replace(/\[ATTACH_MEDIA:[^\]]+\]/g, '')
    .replace(
      /\[STEWARD_(?:QUESTION|SUGGESTIONS|ALERTS|TASK_ACTION|TASK_CHECK_RESULT|ATTACH_MEDIA)\][\s\S]*?\[\/STEWARD_(?:QUESTION|SUGGESTIONS|ALERTS|TASK_ACTION|TASK_CHECK_RESULT|ATTACH_MEDIA)\]/g,
      '',
    )
    .replace(/\[STEWARD_(?:QUESTION|SUGGESTIONS|ALERTS|TASK_ACTION|TASK_CHECK_RESULT|ATTACH_MEDIA)\][\s\S]*$/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

/**
 * Extracts and strips structured proactive directives emitted by Steward:
 * - `[STEWARD_QUESTION]{...}[/STEWARD_QUESTION]`
 * - `[STEWARD_SUGGESTIONS][...][/STEWARD_SUGGESTIONS]`
 * - `[STEWARD_ALERTS][...][/STEWARD_ALERTS]`
 * - `[STEWARD_TASK_ACTION]{...}[/STEWARD_TASK_ACTION]`
 * - `[STEWARD_TASK_CHECK_RESULT]{...}[/STEWARD_TASK_CHECK_RESULT]`
 * - `[STEWARD_ATTACH_MEDIA]{...}[/STEWARD_ATTACH_MEDIA]` or `[ATTACH_MEDIA:/abs/path]`
 */
export function parseAgentDirectives(markdown: string): ParsedAgentDirectives {
  let interactivePrompt: InteractivePrompt | undefined;
  const suggestedActions: SuggestedAction[] = [];
  const proactiveAlerts: ProactiveAlert[] = [];
  const taskActions: TaskActionDirective[] = [];
  const mediaAttachments: MediaAttachDirective[] = [];
  let taskCheckResult: TaskCheckResultDirective | undefined;

  let clean = markdown;

  clean = clean.replace(/\[STEWARD_QUESTION\]([\s\S]*?)\[\/STEWARD_QUESTION\]/g, (_m, body: string) => {
    const parsed = normalizeInteractivePrompt(tryParseJson(body));
    if (parsed) interactivePrompt = parsed;
    return '';
  });

  clean = clean.replace(/\[STEWARD_SUGGESTIONS\]([\s\S]*?)\[\/STEWARD_SUGGESTIONS\]/g, (_m, body: string) => {
    suggestedActions.push(...normalizeSuggestedActions(tryParseJson(body)));
    return '';
  });

  clean = clean.replace(/\[STEWARD_ALERTS\]([\s\S]*?)\[\/STEWARD_ALERTS\]/g, (_m, body: string) => {
    proactiveAlerts.push(...normalizeProactiveAlerts(tryParseJson(body)));
    return '';
  });

  clean = clean.replace(/\[STEWARD_TASK_ACTION\]([\s\S]*?)\[\/STEWARD_TASK_ACTION\]/g, (_m, body: string) => {
    taskActions.push(...normalizeTaskActions(tryParseJson(body)));
    return '';
  });

  clean = clean.replace(/\[STEWARD_TASK_CHECK_RESULT\]([\s\S]*?)\[\/STEWARD_TASK_CHECK_RESULT\]/g, (_m, body: string) => {
    const parsed = normalizeTaskCheckResult(tryParseJson(body));
    if (parsed) taskCheckResult = parsed;
    return '';
  });

  clean = clean.replace(/\[STEWARD_ATTACH_MEDIA\]([\s\S]*?)\[\/STEWARD_ATTACH_MEDIA\]/g, (_m, body: string) => {
    mediaAttachments.push(...normalizeMediaAttachments(tryParseJson(body)));
    return '';
  });

  clean = clean.replace(/\[ATTACH_MEDIA:([^\]]+)\]/g, (_m, rawPath: string) => {
    const trimmed = rawPath.trim();
    if (trimmed) mediaAttachments.push({ path: trimmed });
    return '';
  });

  clean = clean.replace(/\n{3,}/g, '\n\n').trim();

  return {
    cleanMarkdown: clean,
    interactivePrompt,
    suggestedActions: suggestedActions.slice(0, 5),
    proactiveAlerts: proactiveAlerts.slice(0, 4),
    taskActions,
    mediaAttachments: mediaAttachments.slice(0, 8),
    taskCheckResult,
  };
}
