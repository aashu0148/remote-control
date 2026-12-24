import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  ListChecks,
  Loader2,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { api, relativeTimeUntil } from '../api';
import { type TasksSegment, useAppRoute, useRouter } from '../router';
import type { AgentTask, PendingRecheckRequest, ScheduleItem, TaskPriority, WindowEntry } from '../types';
import { BottomSheet, ConfirmSheet } from './BottomSheet';
import { InteractiveQuestionCard } from './InteractiveCards';
import { TaskPromptActionsSheet, formatStalePromptAge } from './TaskPromptActionsSheet';

interface Props {
  tasks: AgentTask[];
  schedules: ScheduleItem[];
  windows: WindowEntry[];
  snapshotLoaded: boolean;
  onSelectTask: (task: AgentTask) => void;
  onDiscussTask: (task: AgentTask) => void;
  onTasksChanged: (tasks: AgentTask[]) => void;
  onTaskUpdated: (task: AgentTask) => void;
  onTaskDeleted?: (taskId: string) => void;
  onSchedulesChanged: (schedules: ScheduleItem[]) => void;
  onRecheckPending?: (req?: PendingRecheckRequest) => void;
  onNotify: (title: string, body: string) => void;
}

type TaskTab = TasksSegment;
type ReminderTimingMode = '15m' | '30m' | '60m' | 'daily18' | 'cron';

interface NeedsYouTaskCardProps {
  task: AgentTask;
  busy: boolean;
  onSelect: (task: AgentTask) => void;
  onOpenPromptActions: (task: AgentTask) => void;
  onAnswerInline: (
    task: AgentTask,
    payload: { selectedOptionIds: string[]; customAnswer?: string; displayText: string },
  ) => void;
}

const NeedsYouTaskCard = React.memo<NeedsYouTaskCardProps>(({
  task: t,
  busy,
  onSelect,
  onOpenPromptActions,
  onAnswerInline,
}) => {
  const staleAge = formatStalePromptAge(t.pendingQuestion?.askedAt ?? t.updatedAt);
  return (
    <div
      data-task-card={t.shortId}
      data-task-id={t.id}
      data-task-status={t.status}
      data-task-progress={t.progress}
      onClick={() => onSelect(t)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(t);
        }
      }}
      className="rounded-[18px] bg-amber-50/90 border border-amber-300/80 dark:bg-amber-500/[0.09] dark:border-amber-500/28 p-4 space-y-2.5 transition"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 flex-wrap text-[12px] min-w-0">
          <span className="font-semibold text-amber-800/85 dark:text-amber-300/90 tabular-nums">{t.shortId}</span>
          <span className="text-amber-700/50">·</span>
          <span className="font-semibold text-amber-700 dark:text-amber-400">
            {t.status === 'blocked' ? 'Blocked' : 'Waiting on You'}
          </span>
          {staleAge && (
            <span className="text-amber-800/75 dark:text-amber-300/75">· {staleAge}</span>
          )}
          <span className="text-slate-500 dark:text-[#9ba3b4] tabular-nums">
            · {t.progress}%{t.windowApp ? ` · ${t.windowApp}` : ''}
          </span>
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenPromptActions(t);
          }}
          aria-label={`Prompt actions for ${t.title}`}
          className="w-11 h-11 -mr-2 -my-2.5 rounded-xl flex items-center justify-center text-amber-800/75 active:bg-amber-200/60 dark:text-amber-300/80 dark:active:bg-amber-500/20 shrink-0 transition"
        >
          <MoreHorizontal className="w-4 h-4" />
        </button>
      </div>

      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-[15.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] leading-snug">
            {t.title}
          </div>
          {t.staleNote && (
            <div className="text-[12.5px] text-amber-800 dark:text-amber-300/90 mt-0.5 leading-snug">
              {t.staleNote}
            </div>
          )}
        </div>
        <ChevronRight className="w-4 h-4 text-slate-400 shrink-0 mt-1" />
      </div>

      {t.currentBlocker && (
        <div className="rounded-xl bg-rose-50 border border-rose-200 dark:bg-rose-500/12 dark:border-rose-500/30 px-3 py-2 flex items-start gap-2 text-[13px] text-rose-800 dark:text-rose-200">
          <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
          <span className="leading-snug">{t.currentBlocker}</span>
        </div>
      )}

      {t.pendingQuestion && !t.pendingQuestion.answered && (
        <div onClick={(e) => e.stopPropagation()} className="space-y-2.5 pt-0.5">
          {!t.pendingQuestion.multiSelect &&
          t.pendingQuestion.options.length > 0 &&
          t.pendingQuestion.options.length <= 2 ? (
            <>
              <div className="text-[14px] text-slate-800 dark:text-slate-200 leading-snug">
                {t.pendingQuestion.question}
              </div>
              <div className="grid grid-cols-2 gap-2">
                {t.pendingQuestion.options.map((opt, idx) => {
                  const primary = opt.recommended || idx === 0;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        onAnswerInline(t, {
                          selectedOptionIds: [opt.id],
                          displayText: opt.label,
                        })
                      }
                      className={`h-11 px-3 rounded-xl font-semibold text-[13.5px] truncate transition active:scale-[0.98] disabled:opacity-50 ${
                        primary
                          ? 'bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950'
                          : 'bg-white border border-slate-200/80 active:bg-slate-100 text-slate-900 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-[#f4f6fa]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </>
          ) : (
            <InteractiveQuestionCard
              prompt={t.pendingQuestion}
              disabled={busy}
              embedded
              onSubmitAnswer={(p) => onAnswerInline(t, p)}
            />
          )}
        </div>
      )}
    </div>
  );
});

const AutonomousTaskRow = React.memo<{
  task: AgentTask;
  onSelect: (task: AgentTask) => void;
}>(({ task: t, onSelect }) => {
  const isPaused = t.status === 'paused';
  const isWaitingOnSibling = Boolean(t.waitingOnTaskShortId);
  const doneMilestones = t.milestones.filter((m) => m.done).length;
  const statusSummary = t.isChecking
    ? `Checking now${t.windowApp ? ` · ${t.windowApp}` : ''}`
    : isWaitingOnSibling
      ? `Waiting on ${t.waitingOnTaskShortId}${t.waitingOnReason ? ` · ${t.waitingOnReason}` : ''} · Resumes automatically`
      : t.lastSummary || (isPaused ? 'Paused' : t.nextPlannedAction || 'Monitoring progress');

  return (
    <button
      type="button"
      data-task-card={t.shortId}
      data-task-id={t.id}
      data-task-status={t.status}
      data-task-progress={t.progress}
      onClick={() => onSelect(t)}
      className="w-full px-4 py-3.5 text-left space-y-2 active:bg-slate-100/80 dark:active:bg-[#1a1f2b] transition"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              t.isChecking
                ? 'bg-emerald-500 live-pulse-dot'
                : isWaitingOnSibling
                  ? 'bg-amber-500'
                  : isPaused
                    ? 'bg-slate-400 dark:bg-slate-500'
                    : 'bg-emerald-500'
            }`}
          />
          <span className="text-[12px] font-semibold text-slate-400 dark:text-[#687182] tabular-nums shrink-0">
            {t.shortId}
          </span>
          <span className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
            {t.title}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span
            className={`text-[13px] font-semibold tabular-nums ${
              t.isChecking
                ? 'text-emerald-700 dark:text-emerald-400'
                : t.progress > 0
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-slate-500 dark:text-[#9ba3b4]'
            }`}
          >
            {t.progress}%
          </span>
          <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365]" />
        </div>
      </div>

      <div
        className={`text-[13px] truncate ${
          isWaitingOnSibling
            ? 'text-amber-700 dark:text-amber-400 font-medium'
            : 'text-slate-600 dark:text-[#9ba3b4]'
        }`}
      >
        {statusSummary}
      </div>

      <div className="flex items-center gap-3">
        <div className="flex-1 h-1.5 rounded-full bg-slate-100 dark:bg-[#1e2330] overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-300 ${
              isPaused
                ? 'bg-slate-400 dark:bg-slate-500'
                : isWaitingOnSibling
                  ? 'bg-amber-500'
                  : 'bg-emerald-500'
            }`}
            style={{ width: `${Math.max(4, t.progress)}%` }}
          />
        </div>
        <span className="text-[12px] text-slate-400 dark:text-[#687182] tabular-nums shrink-0">
          {isPaused
            ? 'Paused'
            : isWaitingOnSibling
              ? `Waiting on ${t.waitingOnTaskShortId}`
              : t.milestones.length > 0
                ? `${doneMilestones}/${t.milestones.length} done`
                : t.schedule.nextCheckAt
                  ? `Next ${relativeTimeUntil(t.schedule.nextCheckAt)}`
                  : t.windowApp || t.shortId}
        </span>
      </div>
    </button>
  );
});

const StaleTaskCard = React.memo<{
  task: AgentTask;
  busy: boolean;
  onSelect: (task: AgentTask) => void;
  onComplete: (task: AgentTask) => void;
  onResume: (task: AgentTask) => void;
  onDelete: (task: AgentTask) => void;
}>(({ task: t, busy, onSelect, onComplete, onResume, onDelete }) => {
  const showLastSummary = Boolean(t.lastSummary && t.lastSummary !== t.staleNote);
  return (
    <div
      data-task-card={t.shortId}
      data-task-id={t.id}
      data-task-status={t.status}
      data-task-progress={t.progress}
      className="rounded-[18px] bg-white border border-amber-300/75 dark:bg-[#12151c] dark:border-amber-500/28 p-4 space-y-3 transition"
    >
      <button
        type="button"
        onClick={() => onSelect(t)}
        className="w-full text-left space-y-1.5 active:opacity-80 transition"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 flex-wrap text-[12px] min-w-0">
            <span className="font-semibold text-slate-400 dark:text-[#687182] tabular-nums">{t.shortId}</span>
            <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-amber-100/90 text-amber-800 dark:bg-amber-500/18 dark:text-amber-300 font-semibold text-[11.5px]">
              Stale
            </span>
            <span className="text-slate-500 dark:text-[#9ba3b4] tabular-nums">
              {t.progress}%{t.windowApp ? ` · ${t.windowApp}` : ''}
            </span>
          </div>
          <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
        </div>

        <div className="text-[15.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] leading-snug">
          {t.title}
        </div>

        <div className="text-[13px] font-medium text-amber-800 dark:text-amber-300/90 leading-snug">
          {t.staleNote || 'No recent activity — moved out of Active'}
        </div>

        {showLastSummary && (
          <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] line-clamp-2 leading-snug">
            Last state: {t.lastSummary}
          </div>
        )}
      </button>

      <div className="grid grid-cols-3 gap-2 pt-0.5">
        <button
          type="button"
          disabled={busy}
          data-stale-action="complete"
          onClick={() => onComplete(t)}
          className="h-11 px-2 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[13px] flex items-center justify-center gap-1 disabled:opacity-50 transition active:scale-[0.98]"
        >
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" /> : <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />}
          <span className="truncate">Complete</span>
        </button>

        <button
          type="button"
          disabled={busy}
          data-stale-action="resume"
          onClick={() => onResume(t)}
          className="h-11 px-2 rounded-xl bg-[#f5f6f8] border border-slate-200/80 active:bg-slate-200 text-slate-900 dark:bg-[#181c26] dark:border-white/[0.08] dark:active:bg-[#222836] dark:text-[#f4f6fa] font-semibold text-[13px] flex items-center justify-center gap-1 disabled:opacity-50 transition active:scale-[0.98]"
        >
          <Play className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span className="truncate">Resume</span>
        </button>

        <button
          type="button"
          disabled={busy}
          data-stale-action="delete"
          onClick={() => onDelete(t)}
          className="h-11 px-2 rounded-xl bg-rose-50 active:bg-rose-100 text-rose-700 dark:bg-rose-500/12 dark:active:bg-rose-500/20 dark:text-rose-300 font-semibold text-[13px] flex items-center justify-center gap-1 disabled:opacity-50 transition active:scale-[0.98]"
        >
          <Trash2 className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">Delete</span>
        </button>
      </div>
    </div>
  );
});

const DoneTaskRow = React.memo<{
  task: AgentTask;
  onSelect: (task: AgentTask) => void;
}>(({ task: t, onSelect }) => (
  <button
    type="button"
    data-task-card={t.shortId}
    data-task-id={t.id}
    data-task-status={t.status}
    data-task-progress={t.progress}
    onClick={() => onSelect(t)}
    className="w-full min-h-[60px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b] transition"
  >
    <CheckCircle2
      className={`w-5 h-5 shrink-0 ${
        t.status === 'failed'
          ? 'text-rose-500'
          : 'text-emerald-600 dark:text-emerald-400'
      }`}
    />
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="text-[12px] font-semibold text-slate-400 dark:text-[#687182] tabular-nums shrink-0">
          {t.shortId}
        </span>
        <span className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
          {t.title}
        </span>
      </div>
      <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] truncate">
        {t.status === 'failed'
          ? `Failed · ${t.schedule.checkCount} ${t.schedule.checkCount === 1 ? 'check' : 'checks'}`
          : t.lastSummary
            ? `${t.lastSummary} · 100%`
            : `Completed · 100%`}
      </div>
    </div>
    <span className="text-[12.5px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums shrink-0">
      {t.progress}%
    </span>
    <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
  </button>
));

export const TasksView: React.FC<Props> = React.memo(({
  tasks,
  schedules,
  windows,
  snapshotLoaded,
  onSelectTask,
  onTasksChanged,
  onTaskUpdated,
  onTaskDeleted,
  onSchedulesChanged,
  onRecheckPending,
  onNotify,
}) => {
  const router = useRouter();
  const route = useAppRoute();
  const segment: TaskTab = route.page.kind === 'tasks' ? route.page.segment : 'active';
  const showCreateSheet = route.sheet?.kind === 'new-task';
  const showReminderSheet = route.sheet?.kind === 'new-reminder';
  const scheduleSheetId = route.sheet?.kind === 'schedule-actions' ? route.sheet.scheduleId ?? null : null;
  const deleteScheduleId = route.sheet?.kind === 'delete-schedule' ? route.sheet.scheduleId ?? null : null;
  const deleteTaskId = route.sheet?.kind === 'delete-task' ? route.sheet.taskId ?? null : null;
  const promptTaskId = route.sheet?.kind === 'prompt-actions' ? route.sheet.promptTaskId ?? null : null;

  const activeScheduleSheet = useMemo(
    () => (scheduleSheetId ? schedules.find((s) => s.id === scheduleSheetId) ?? null : null),
    [scheduleSheetId, schedules],
  );
  const confirmDeleteSched = useMemo(
    () => (deleteScheduleId ? schedules.find((s) => s.id === deleteScheduleId) ?? null : null),
    [deleteScheduleId, schedules],
  );
  const confirmDeleteTask = useMemo(
    () => (deleteTaskId ? tasks.find((t) => t.id === deleteTaskId) ?? null : null),
    [deleteTaskId, tasks],
  );
  const promptActionTask = useMemo(
    () => (promptTaskId ? tasks.find((t) => t.id === promptTaskId) ?? null : null),
    [promptTaskId, tasks],
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [cleaningUp, setCleaningUp] = useState(false);

  // Clean up stale sheet deep links if target item no longer exists after snapshot loads
  useEffect(() => {
    if (!snapshotLoaded) return;
    if (
      (scheduleSheetId && !activeScheduleSheet) ||
      (deleteScheduleId && !confirmDeleteSched) ||
      (deleteTaskId && !confirmDeleteTask) ||
      (promptTaskId && !promptActionTask)
    ) {
      router.closeSheet({ replace: true });
    }
  }, [
    snapshotLoaded,
    scheduleSheetId,
    activeScheduleSheet,
    deleteScheduleId,
    confirmDeleteSched,
    deleteTaskId,
    confirmDeleteTask,
    promptTaskId,
    promptActionTask,
    router,
  ]);

  // Delegate form state
  const [title, setTitle] = useState('');
  const [objective, setObjective] = useState('');
  const [windowId, setWindowId] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('normal');
  const [intervalMin, setIntervalMin] = useState(10);
  const [schedMode, setSchedMode] = useState<'interval' | 'cron'>('interval');
  const [cronExpr, setCronExpr] = useState('*/15 * * * *');
  const [criteriaText, setCriteriaText] = useState('');
  const [runNowOnCreate, setRunNowOnCreate] = useState(true);
  const [creating, setCreating] = useState(false);

  // Reminder form state (unified from old System -> Timers)
  const [remLabel, setRemLabel] = useState('');
  const [remPrompt, setRemPrompt] = useState('');
  const [remTiming, setRemTiming] = useState<ReminderTimingMode>('30m');
  const [remCron, setRemCron] = useState('0 18 * * *');
  const [savingRem, setSavingRem] = useState(false);

  const sortedTasks = useMemo(() => {
    const rank = (t: AgentTask) => {
      if (t.status === 'waiting_user') return 0;
      if (t.status === 'blocked') return 1;
      if (t.isChecking) return 2;
      if (t.status === 'active') return 3;
      if (t.status === 'paused') return 4;
      return 5;
    };
    return [...tasks].sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
  }, [tasks]);

  const activeTasks = useMemo(
    () =>
      sortedTasks.filter(
        (t) => t.status !== 'completed' && t.status !== 'failed' && t.status !== 'stale',
      ),
    [sortedTasks],
  );
  const staleTasks = useMemo(
    () =>
      sortedTasks
        .filter((t) => t.status === 'stale')
        .sort(
          (a, b) =>
            new Date(b.staleAt ?? b.updatedAt).getTime() -
            new Date(a.staleAt ?? a.updatedAt).getTime(),
        ),
    [sortedTasks],
  );
  const needsYouTasks = useMemo(
    () => activeTasks.filter((t) => t.status === 'waiting_user' || t.status === 'blocked'),
    [activeTasks],
  );
  const recheckTaskIdsKey = useMemo(
    () => activeTasks.map((t) => t.id).join(','),
    [activeTasks],
  );

  useEffect(() => {
    if (!onRecheckPending || !recheckTaskIdsKey) return;
    onRecheckPending({ scope: 'tasks', taskIds: recheckTaskIdsKey.split(',') });
  }, [onRecheckPending, recheckTaskIdsKey]);
  const autonomousTasks = useMemo(
    () => activeTasks.filter((t) => t.status !== 'waiting_user' && t.status !== 'blocked'),
    [activeTasks],
  );
  const doneTasks = useMemo(
    () => sortedTasks.filter((t) => t.status === 'completed' || t.status === 'failed'),
    [sortedTasks],
  );

  const upcomingChecks = useMemo(() => {
    const entries: Array<{
      id: string;
      kind: 'task' | 'schedule';
      label: string;
      subtitle: string;
      nextAt: string;
      task?: AgentTask;
      schedule?: ScheduleItem;
    }> = [];

    for (const t of activeTasks) {
      if (t.schedule.enabled && t.schedule.nextCheckAt) {
        const cadence =
          t.schedule.mode === 'interval'
            ? `Every ${t.schedule.intervalMinutes ?? 10}m`
            : t.schedule.mode === 'cron' && t.schedule.cron
              ? `Cron ${t.schedule.cron}`
              : 'Scheduled';
        entries.push({
          id: `t_${t.id}`,
          kind: 'task',
          label: t.title,
          subtitle: `${cadence}${t.windowApp ? ` · ${t.windowApp}` : ''}`,
          nextAt: t.schedule.nextCheckAt,
          task: t,
        });
      }
    }
    for (const s of schedules) {
      const next = s.nextRunAt || s.runAt;
      if (s.enabled && next) {
        entries.push({
          id: `s_${s.id}`,
          kind: 'schedule',
          label: s.label,
          subtitle: s.prompt,
          nextAt: next,
          schedule: s,
        });
      }
    }
    entries.sort((a, b) => new Date(a.nextAt).getTime() - new Date(b.nextAt).getTime());
    return entries;
  }, [activeTasks, schedules]);

  const pausedSchedules = useMemo(() => schedules.filter((s) => !s.enabled), [schedules]);

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() && !objective.trim()) return;
    setCreating(true);
    try {
      const created = await api.createTask({
        title: title.trim() || objective.trim().slice(0, 80),
        objective: objective.trim() || title.trim(),
        instructions: objective.trim() || title.trim(),
        acceptanceCriteria: criteriaText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
        priority,
        windowId: windowId || undefined,
        schedule: {
          enabled: true,
          mode: schedMode,
          intervalMinutes: schedMode === 'interval' ? intervalMin : undefined,
          cron: schedMode === 'cron' ? cronExpr.trim() : undefined,
        },
        runImmediately: runNowOnCreate,
      });
      onTaskUpdated(created);
      router.closeSheet();
      setTitle('');
      setObjective('');
      setCriteriaText('');
      setWindowId('');
      onNotify('Task Delegated', `Steward took ownership of ${created.title}`);
    } catch (err) {
      onNotify('Delegation Failed', err instanceof Error ? err.message : 'Could not create task');
    } finally {
      setCreating(false);
    }
  };

  const handleCreateReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!remLabel.trim() || !remPrompt.trim()) return;
    setSavingRem(true);
    try {
      const isCron = remTiming === 'daily18' || remTiming === 'cron';
      const minutesOffset = remTiming === '15m' ? 15 : remTiming === '60m' ? 60 : 30;
      const cronValue = remTiming === 'daily18' ? '0 18 * * *' : remCron.trim();
      const created = await api.addSchedule({
        label: remLabel.trim(),
        prompt: remPrompt.trim(),
        kind: isCron ? 'cron' : 'once',
        cron: isCron ? cronValue : undefined,
        runAt: isCron ? undefined : new Date(Date.now() + minutesOffset * 60_000).toISOString(),
      });
      onSchedulesChanged([created, ...schedules]);
      setRemLabel('');
      setRemPrompt('');
      router.closeSheet();
      onNotify('Reminder Added', `Scheduled "${created.label}"`);
    } catch (err) {
      onNotify('Schedule Failed', err instanceof Error ? err.message : 'Could not add reminder');
    } finally {
      setSavingRem(false);
    }
  };

  const handleAnswerInline = useCallback(async (
    task: AgentTask,
    payload: { selectedOptionIds: string[]; customAnswer?: string; displayText: string },
  ) => {
    setBusyId(task.id);
    try {
      const updated = await api.answerTaskQuestion(task.id, {
        selectedOptionIds: payload.selectedOptionIds,
        customAnswer: payload.customAnswer,
        runImmediately: true,
      });
      onTaskUpdated(updated);
      onNotify('Decision Applied', `Resumed ${task.title}`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not submit answer');
    } finally {
      setBusyId(null);
    }
  }, [onTaskUpdated, onNotify]);

  const handleAnswerInlineVoid = useCallback(
    (
      task: AgentTask,
      payload: { selectedOptionIds: string[]; customAnswer?: string; displayText: string },
    ) => {
      void handleAnswerInline(task, payload);
    },
    [handleAnswerInline],
  );

  const handleOpenPromptActions = useCallback(
    (task: AgentTask) => {
      router.openSheet({ kind: 'prompt-actions', promptTaskId: task.id });
    },
    [router],
  );

  const handleToggleSchedule = async (sched: ScheduleItem) => {
    setBusyId(sched.id);
    try {
      const updated = await api.updateSchedule(sched.id, { enabled: !sched.enabled });
      onSchedulesChanged(schedules.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Failed to update schedule');
    } finally {
      setBusyId(null);
    }
  };

  const handleRunScheduleNow = async (sched: ScheduleItem) => {
    setBusyId(sched.id);
    try {
      const updated = await api.runScheduleNow(sched.id);
      onSchedulesChanged(schedules.map((s) => (s.id === updated.id ? updated : s)));
      onNotify('Schedule Ran', `Executed "${sched.label}"`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Failed to run schedule');
    } finally {
      setBusyId(null);
    }
  };

  const handleCompleteStaleTask = useCallback(async (task: AgentTask) => {
    setBusyId(task.id);
    try {
      const updated = await api.completeTask(task.id, 'Marked complete by user');
      onTaskUpdated(updated);
      onNotify('Task Completed', `Marked "${task.title}" complete`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not complete task');
    } finally {
      setBusyId(null);
    }
  }, [onTaskUpdated, onNotify]);

  const handleResumeStaleTask = useCallback(async (task: AgentTask) => {
    setBusyId(task.id);
    try {
      const updated = await api.resumeTask(task.id, false);
      onTaskUpdated(updated);
      onNotify('Task Resumed', `Moved "${task.title}" back to Active`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not resume task');
    } finally {
      setBusyId(null);
    }
  }, [onTaskUpdated, onNotify]);

  const handleCompleteStaleTaskVoid = useCallback(
    (task: AgentTask) => {
      void handleCompleteStaleTask(task);
    },
    [handleCompleteStaleTask],
  );

  const handleResumeStaleTaskVoid = useCallback(
    (task: AgentTask) => {
      void handleResumeStaleTask(task);
    },
    [handleResumeStaleTask],
  );

  const handleRequestDeleteTask = useCallback((task: AgentTask) => {
    router.openSheet({ kind: 'delete-task', taskId: task.id });
  }, [router]);

  const handleDeleteTaskConfirmed = async () => {
    if (!confirmDeleteTask) return;
    setBusyId(confirmDeleteTask.id);
    try {
      await api.deleteTask(confirmDeleteTask.id);
      if (onTaskDeleted) {
        onTaskDeleted(confirmDeleteTask.id);
      } else {
        onTasksChanged(tasks.filter((t) => t.id !== confirmDeleteTask.id));
      }
      router.closeSheet();
      onNotify('Task Deleted', `Removed "${confirmDeleteTask.title}"`);
    } catch (err) {
      onNotify('Delete Failed', err instanceof Error ? err.message : 'Could not delete task');
    } finally {
      setBusyId(null);
    }
  };

  const handleRunCleanup = async () => {
    if (cleaningUp) return;
    setCleaningUp(true);
    try {
      const res = await api.cleanupTasks({ force: true, refreshWindows: true });
      onTasksChanged(res.tasks);
      const parts: string[] = [];
      if (res.completed.length > 0) parts.push(`${res.completed.length} auto-completed`);
      if (res.markedStale.length > 0) parts.push(`${res.markedStale.length} moved to Stale`);
      onNotify(
        'Cleanup Complete',
        parts.length > 0 ? parts.join(' · ') : 'All active tasks look current.',
      );
    } catch (err) {
      onNotify('Cleanup Failed', err instanceof Error ? err.message : 'Could not check stale tasks');
    } finally {
      setCleaningUp(false);
    }
  };

  const handleDeleteScheduleConfirmed = async () => {
    if (!confirmDeleteSched) return;
    setBusyId(confirmDeleteSched.id);
    try {
      await api.deleteSchedule(confirmDeleteSched.id);
      onSchedulesChanged(schedules.filter((s) => s.id !== confirmDeleteSched.id));
      router.closeSheet();
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Failed to delete schedule');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Header + Clean 3-Way Segmented Control */}
      <div className="shrink-0 px-4 pt-1 pb-3 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[22px] font-bold tracking-tight text-slate-950 dark:text-[#f4f6fa]">Tasks</h2>
          <button
            type="button"
            onClick={() =>
              router.openSheet({ kind: segment === 'schedule' ? 'new-reminder' : 'new-task' })
            }
            className="h-11 px-4 rounded-full bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[13.5px] flex items-center gap-1.5 shrink-0 transition active:scale-95"
          >
            <Plus className="w-4 h-4" />
            <span>{segment === 'schedule' ? 'Reminder' : 'New'}</span>
          </button>
        </div>

        <div
          role="tablist"
          aria-label="Task views"
          className="grid grid-cols-4 gap-1 p-1 rounded-[14px] bg-[#e8ecf1] dark:bg-[#151922]"
        >
          {(
            [
              { id: 'active' as TaskTab, label: 'Active', count: activeTasks.length, tone: 'neutral' as const },
              { id: 'stale' as TaskTab, label: 'Stale', count: staleTasks.length, tone: 'amber' as const },
              { id: 'schedule' as TaskTab, label: 'Schedule', count: upcomingChecks.length, tone: 'neutral' as const },
              { id: 'done' as TaskTab, label: 'Done', count: doneTasks.length, tone: 'neutral' as const },
            ] as const
          ).map((item) => {
            const active = segment === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-tasks-tab={item.id}
                onClick={() => router.navigatePage({ kind: 'tasks', segment: item.id })}
                className={`min-h-[44px] px-1 rounded-[10px] text-[12.5px] font-semibold flex items-center justify-center gap-1 transition min-w-0 ${
                  active
                    ? 'bg-white text-slate-950 shadow-xs dark:bg-[#232938] dark:text-[#f4f6fa] dark:shadow-none'
                    : 'text-slate-600 dark:text-[#9ba3b4]'
                }`}
              >
                <span className="truncate">{item.label}</span>
                {item.count > 0 && (
                  <span
                    className={`text-[11.5px] tabular-nums shrink-0 ${
                      item.tone === 'amber' && !active
                        ? 'text-amber-700 dark:text-amber-400 font-bold'
                        : 'opacity-70'
                    }`}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable Tab Content */}
      <div className="flex-1 min-h-0 scroll-y-touch px-4 pb-6 space-y-5">
        {segment === 'active' && (
          <>
            {activeTasks.length === 0 ? (
              <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] px-5 py-10 text-center space-y-3">
                <div className="w-12 h-12 rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] text-emerald-600 dark:text-emerald-400 mx-auto flex items-center justify-center">
                  <ListChecks className="w-6 h-6" />
                </div>
                <div className="text-[16px] font-semibold text-slate-950 dark:text-white">
                  Delegate work to Steward
                </div>
                <p className="text-[13.5px] text-slate-500 dark:text-[#9ba3b4] leading-relaxed max-w-[260px] mx-auto">
                  Hand off an objective and Steward will monitor your coding windows, guide progress, and check in until it is done.
                </p>
                <button
                  type="button"
                  onClick={() => router.openSheet({ kind: 'new-task' })}
                  className="h-11 px-5 rounded-full bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950 font-semibold text-[14px] inline-flex items-center gap-1.5"
                >
                  <Plus className="w-4 h-4" />
                  <span>New Objective</span>
                </button>
              </div>
            ) : (
              <>
                {/* Tasks Needing Your Input */}
                {needsYouTasks.length > 0 && (
                  <section className="space-y-2.5">
                    <div className="px-1 text-[13px] font-semibold text-amber-700 dark:text-amber-400">
                      Needs Your Choice · {needsYouTasks.length}
                    </div>
                    {needsYouTasks.map((t) => (
                      <NeedsYouTaskCard
                        key={t.id}
                        task={t}
                        busy={busyId === t.id}
                        onSelect={onSelectTask}
                        onOpenPromptActions={handleOpenPromptActions}
                        onAnswerInline={handleAnswerInlineVoid}
                      />
                    ))}
                  </section>
                )}

                {/* Running Autonomously / Paused — Clean Hairline Grouped Rows */}
                {autonomousTasks.length > 0 && (
                  <section className="space-y-2">
                    <div className="px-1 text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
                      Running Autonomously
                    </div>
                    <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
                      {autonomousTasks.map((t) => (
                        <AutonomousTaskRow key={t.id} task={t} onSelect={onSelectTask} />
                      ))}
                    </div>
                  </section>
                )}
              </>
            )}

            {staleTasks.length > 0 && (
              <button
                type="button"
                data-stale-banner
                onClick={() => router.navigatePage({ kind: 'tasks', segment: 'stale' })}
                className="w-full min-h-[52px] rounded-[18px] bg-amber-50/85 border border-amber-300/75 dark:bg-amber-500/[0.08] dark:border-amber-500/25 px-4 py-3 flex items-center justify-between gap-3 text-left active:scale-[0.99] transition"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Archive className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0" />
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-semibold text-amber-950 dark:text-amber-200 truncate">
                      {staleTasks.length} stale {staleTasks.length === 1 ? 'task' : 'tasks'} moved out of Active
                    </div>
                    <div className="text-[12px] text-amber-800/80 dark:text-amber-300/80 truncate">
                      Tap to complete, resume, or delete
                    </div>
                  </div>
                </div>
                <ChevronRight className="w-4 h-4 text-amber-700/70 dark:text-amber-400/70 shrink-0" />
              </button>
            )}
          </>
        )}

        {/* Stale / Abandoned Tasks Tab */}
        {segment === 'stale' && (
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-2 px-1">
              <div className="text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
                Stale &amp; Abandoned{staleTasks.length > 0 ? ` · ${staleTasks.length}` : ''}
              </div>
              <button
                type="button"
                disabled={cleaningUp}
                onClick={() => void handleRunCleanup()}
                className="min-h-[44px] -my-2 px-3 rounded-xl text-[12.5px] font-semibold text-emerald-700 dark:text-emerald-400 active:bg-slate-200/70 dark:active:bg-white/[0.06] inline-flex items-center gap-1.5 disabled:opacity-50 transition"
              >
                {cleaningUp ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                <span>Check Now</span>
              </button>
            </div>

            {staleTasks.length === 0 ? (
              <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-6 text-center space-y-1.5">
                <div className="text-[15px] font-semibold text-slate-900 dark:text-white">
                  No stale tasks
                </div>
                <p className="text-[13px] text-slate-500 dark:text-[#9ba3b4] leading-relaxed">
                  Old tasks with paused schedules, closed windows, or stalled progress move here automatically unless verified complete.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {staleTasks.map((t) => (
                  <StaleTaskCard
                    key={t.id}
                    task={t}
                    busy={busyId === t.id}
                    onSelect={onSelectTask}
                    onComplete={handleCompleteStaleTaskVoid}
                    onResume={handleResumeStaleTaskVoid}
                    onDelete={handleRequestDeleteTask}
                  />
                ))}
              </div>
            )}
          </section>
        )}

        {/* Unified Schedule Tab */}
        {segment === 'schedule' && (
          <section className="space-y-4">
            <div className="space-y-2">
              <div className="px-1 text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
                Upcoming Checks &amp; Reminders
              </div>

              {upcomingChecks.length === 0 ? (
                <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-6 text-center space-y-2">
                  <div className="text-[15px] font-semibold text-slate-900 dark:text-white">
                    Nothing scheduled
                  </div>
                  <p className="text-[13px] text-slate-500 dark:text-[#9ba3b4]">
                    Add a reminder or delegate a task to schedule automatic check-ins.
                  </p>
                </div>
              ) : (
                <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
                  {upcomingChecks.map((u) => (
                    <div
                      key={u.id}
                      onClick={() => u.task && onSelectTask(u.task)}
                      className={`px-4 py-3.5 flex items-center justify-between gap-3 ${
                        u.task ? 'cursor-pointer active:bg-slate-100/80 dark:active:bg-[#1a1f2b]' : ''
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
                          {u.label}
                        </div>
                        <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] truncate mt-0.5">
                          {u.subtitle}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="text-[12.5px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums flex items-center gap-1">
                          <Clock className="w-3.5 h-3.5" />
                          <span>{relativeTimeUntil(u.nextAt)}</span>
                        </span>
                        {u.schedule && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              router.openSheet({ kind: 'schedule-actions', scheduleId: u.schedule!.id });
                            }}
                            aria-label={`Actions for ${u.label}`}
                            className="w-11 h-11 -mr-2 rounded-xl text-slate-400 active:bg-slate-200/70 dark:text-[#687182] dark:active:bg-white/[0.06] flex items-center justify-center"
                          >
                            <MoreHorizontal className="w-5 h-5" />
                          </button>
                        )}
                        {u.task && <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365]" />}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {pausedSchedules.length > 0 && (
              <div className="space-y-2">
                <div className="px-1 text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
                  Paused Reminders
                </div>
                <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
                  {pausedSchedules.map((s) => (
                    <div key={s.id} className="px-4 py-3 flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="text-[14.5px] font-medium text-slate-700 dark:text-slate-300 truncate">
                          {s.label}
                        </div>
                        <div className="text-[12px] text-slate-400 dark:text-[#687182]">
                          Paused · {s.cron || 'One-time'}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleToggleSchedule(s)}
                          aria-label="Resume reminder"
                          className="w-11 h-11 rounded-xl bg-emerald-50 text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-400 flex items-center justify-center"
                        >
                          <Play className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => router.openSheet({ kind: 'delete-schedule', scheduleId: s.id })}
                          aria-label="Delete reminder"
                          className="w-11 h-11 rounded-xl bg-rose-50 text-rose-600 dark:bg-rose-500/12 dark:text-rose-400 flex items-center justify-center"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        {/* Done Tab */}
        {segment === 'done' && (
          <section className="space-y-2">
            {doneTasks.length === 0 ? (
              <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-6 text-center text-[14px] text-slate-500 dark:text-[#9ba3b4]">
                No completed tasks yet.
              </div>
            ) : (
              <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
                {doneTasks.map((t) => (
                  <DoneTaskRow key={t.id} task={t} onSelect={onSelectTask} />
                ))}
              </div>
            )}
          </section>
        )}
      </div>

      {/* Delegate New Objective Sheet */}
      <BottomSheet
        open={showCreateSheet}
        onClose={() => router.closeSheet()}
        title="New Objective"
        subtitle="Steward will monitor, guide your coding window, and check in until complete"
      >
        <form onSubmit={(e) => void handleCreateTask(e)} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">Title</label>
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Refactor passkey login flow"
              className="w-full h-12 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">
              Objective &amp; Instructions
            </label>
            <textarea
              rows={3}
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              placeholder="What does done look like? How should Steward guide the window?"
              className="w-full rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 py-2.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">
              Target Window
            </label>
            <div className="rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] divide-y divide-slate-200/70 dark:divide-white/[0.06] max-h-40 scroll-y-touch overflow-hidden">
              <button
                type="button"
                onClick={() => setWindowId('')}
                className="w-full min-h-[44px] px-3.5 py-2 text-left text-[13.5px] flex items-center justify-between text-slate-900 dark:text-slate-100"
              >
                <span>Auto-select best window</span>
                {windowId === '' && <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />}
              </button>
              {windows.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => setWindowId(w.id)}
                  className="w-full min-h-[44px] px-3.5 py-2 text-left text-[13.5px] flex items-center justify-between gap-2 text-slate-900 dark:text-slate-100"
                >
                  <span className="truncate">
                    <strong>{w.app}</strong> · {w.projectName || w.title}
                  </span>
                  {windowId === w.id && <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">Check Cadence</label>
            <div className="flex flex-wrap gap-2">
              {[5, 10, 15, 30, 60].map((mins) => (
                <button
                  key={mins}
                  type="button"
                  onClick={() => {
                    setSchedMode('interval');
                    setIntervalMin(mins);
                  }}
                  className={`h-11 px-3.5 rounded-xl border text-[13px] font-semibold ${
                    schedMode === 'interval' && intervalMin === mins
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                      : 'bg-[#f5f6f8] border-slate-200/80 text-slate-700 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  {mins === 60 ? '1h' : `${mins}m`}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setSchedMode('cron')}
                className={`h-11 px-3.5 rounded-xl border text-[13px] font-semibold ${
                  schedMode === 'cron'
                    ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                    : 'bg-[#f5f6f8] border-slate-200/80 text-slate-700 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-slate-300'
                }`}
              >
                Cron
              </button>
            </div>
            {schedMode === 'cron' && (
              <input
                type="text"
                value={cronExpr}
                onChange={(e) => setCronExpr(e.target.value)}
                placeholder="*/15 * * * *"
                className="w-full h-11 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] font-mono text-slate-950 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
              />
            )}
          </div>

          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">Priority</label>
            <div className="grid grid-cols-3 gap-2">
              {(['high', 'normal', 'low'] as TaskPriority[]).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setPriority(p)}
                  className={`h-11 rounded-xl border text-[13.5px] font-semibold capitalize ${
                    priority === p
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                      : 'bg-[#f5f6f8] border-slate-200/80 text-slate-700 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  {p}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">
              Acceptance Criteria <span className="text-slate-400 font-normal">(Optional, one per line)</span>
            </label>
            <textarea
              rows={2}
              value={criteriaText}
              onChange={(e) => setCriteriaText(e.target.value)}
              placeholder="All unit tests passing&#10;No TypeScript errors"
              className="w-full rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 py-2.5 text-[16px] text-slate-950 placeholder:text-slate-400 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
            />
          </div>

          <button
            type="button"
            onClick={() => setRunNowOnCreate((v) => !v)}
            className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-[#f5f6f8] dark:bg-[#181c26] flex items-center justify-between text-[13.5px] font-medium text-slate-800 dark:text-slate-200"
          >
            <span>Start checking immediately</span>
            <span
              className={`w-11 h-6 rounded-full p-0.5 flex transition-colors ${
                runNowOnCreate ? 'bg-emerald-500 justify-end' : 'bg-slate-300 dark:bg-white/15 justify-start'
              }`}
            >
              <span className="w-5 h-5 rounded-full bg-white shadow-xs" />
            </span>
          </button>

          <button
            type="submit"
            disabled={creating || (!title.trim() && !objective.trim())}
            className="w-full h-12 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[15px] disabled:opacity-50 transition"
          >
            {creating ? 'Delegating…' : 'Delegate to Steward'}
          </button>
        </form>
      </BottomSheet>

      {/* New Reminder Sheet */}
      <BottomSheet
        open={showReminderSheet}
        onClose={() => router.closeSheet()}
        title="New Reminder"
        subtitle="Schedule a one-time or recurring check"
      >
        <form onSubmit={(e) => void handleCreateReminder(e)} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">Label</label>
            <input
              type="text"
              required
              value={remLabel}
              onChange={(e) => setRemLabel(e.target.value)}
              placeholder="e.g. Evening Standup Summary"
              className="w-full h-12 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">What should Steward do?</label>
            <input
              type="text"
              required
              value={remPrompt}
              onChange={(e) => setRemPrompt(e.target.value)}
              placeholder="Summarize today's commits and open blockers"
              className="w-full h-12 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
            />
          </div>

          <div className="space-y-2">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">When</label>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { id: '15m', label: 'In 15m' },
                  { id: '30m', label: 'In 30m' },
                  { id: '60m', label: 'In 1 hr' },
                  { id: 'daily18', label: 'Daily 6 PM' },
                  { id: 'cron', label: 'Custom Cron' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setRemTiming(opt.id)}
                  className={`h-11 px-3.5 rounded-xl text-[13px] font-medium border transition ${
                    remTiming === opt.id
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                      : 'bg-[#f5f6f8] border-slate-200/80 text-slate-700 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {remTiming === 'cron' && (
            <input
              type="text"
              value={remCron}
              onChange={(e) => setRemCron(e.target.value)}
              placeholder="0 18 * * *"
              className="w-full h-12 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] font-mono text-slate-950 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
              required
            />
          )}

          <button
            type="submit"
            disabled={savingRem}
            className="w-full h-12 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[15px] disabled:opacity-50"
          >
            {savingRem ? 'Saving…' : 'Add Reminder'}
          </button>
        </form>
      </BottomSheet>

      {/* Reminder Actions Sheet */}
      <BottomSheet
        open={Boolean(activeScheduleSheet)}
        onClose={() => router.closeSheet()}
        title={activeScheduleSheet?.label ?? 'Reminder'}
        subtitle={activeScheduleSheet?.prompt}
      >
        {activeScheduleSheet && (
          <div className="space-y-3">
            <div className="rounded-[18px] bg-[#f5f6f8] dark:bg-[#181c26] divide-y divide-slate-200/70 dark:divide-white/[0.06] overflow-hidden">
              <button
                type="button"
                disabled={busyId === activeScheduleSheet.id}
                onClick={() => {
                  const target = activeScheduleSheet;
                  router.closeSheet();
                  void handleRunScheduleNow(target);
                }}
                className="w-full min-h-[52px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-200/70 dark:active:bg-[#222836]"
              >
                <RefreshCw className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa]">Run Now</span>
              </button>
              <button
                type="button"
                disabled={busyId === activeScheduleSheet.id}
                onClick={() => {
                  const target = activeScheduleSheet;
                  router.closeSheet();
                  void handleToggleSchedule(target);
                }}
                className="w-full min-h-[52px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-200/70 dark:active:bg-[#222836]"
              >
                {activeScheduleSheet.enabled ? (
                  <Pause className="w-5 h-5 text-slate-600 dark:text-slate-300 shrink-0" />
                ) : (
                  <Play className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                )}
                <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa]">
                  {activeScheduleSheet.enabled ? 'Pause Reminder' : 'Resume Reminder'}
                </span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                router.openSheet({ kind: 'delete-schedule', scheduleId: activeScheduleSheet.id }, { replace: true });
              }}
              className="w-full h-12 rounded-2xl bg-rose-50 active:bg-rose-100 text-rose-700 dark:bg-rose-500/12 dark:active:bg-rose-500/20 dark:text-rose-300 font-semibold text-[15px]"
            >
              Delete Reminder…
            </button>
          </div>
        )}
      </BottomSheet>

      <ConfirmSheet
        open={Boolean(confirmDeleteTask)}
        onClose={() => router.closeSheet()}
        onConfirm={() => void handleDeleteTaskConfirmed()}
        title={confirmDeleteTask ? `Delete "${confirmDeleteTask.title}"?` : 'Delete Task?'}
        description="This permanently removes the task and its activity log."
        confirmLabel="Delete Task"
        destructive
        busy={Boolean(busyId)}
      />

      <ConfirmSheet
        open={Boolean(confirmDeleteSched)}
        onClose={() => router.closeSheet()}
        onConfirm={() => void handleDeleteScheduleConfirmed()}
        title="Delete Reminder?"
        description={confirmDeleteSched ? `Remove "${confirmDeleteSched.label}" from your schedule.` : ''}
        confirmLabel="Delete Reminder"
        destructive
        busy={Boolean(busyId)}
      />

      <TaskPromptActionsSheet
        task={promptActionTask}
        onClose={() => router.closeSheet()}
        onTaskUpdated={onTaskUpdated}
        onNotify={onNotify}
      />
    </div>
  );
});
TasksView.displayName = 'TasksView';
