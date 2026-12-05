import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  CalendarClock,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Edit3,
  Layers,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { api, relativeTimeAgo, relativeTimeUntil } from '../api';
import type { AgentTask, TaskActivityEntry, TaskPriority, WindowEntry } from '../types';
import { BottomSheet, ConfirmSheet } from './BottomSheet';
import { InteractiveQuestionCard } from './InteractiveCards';

interface Props {
  task: AgentTask;
  allTasks: AgentTask[];
  windows: WindowEntry[];
  onBack: () => void;
  onDiscussInChat: (task: AgentTask) => void;
  onOpenWindow: (windowId: string) => void;
  onPreviewImage: (url: string, caption: string) => void;
  onTaskChanged: (task: AgentTask) => void;
  onTaskDeleted: (taskId: string) => void;
  onNotify: (title: string, body: string) => void;
}

function statusMeta(task: AgentTask) {
  if (task.isChecking) {
    return {
      label: 'Checking…',
      badge: 'bg-emerald-50 text-emerald-800 border-emerald-300 dark:bg-emerald-500/18 dark:text-emerald-300 dark:border-emerald-500/40',
    };
  }
  switch (task.status) {
    case 'active':
      return {
        label: 'Driving',
        badge: 'bg-emerald-50 text-emerald-800 border-emerald-300 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/35',
      };
    case 'waiting_user':
      return {
        label: 'Needs You',
        badge: 'bg-amber-100/90 text-amber-900 border-amber-300 dark:bg-amber-500/18 dark:text-amber-300 dark:border-amber-500/40',
      };
    case 'blocked':
      return {
        label: 'Blocked',
        badge: 'bg-rose-100/90 text-rose-800 border-rose-300 dark:bg-rose-500/18 dark:text-rose-300 dark:border-rose-500/40',
      };
    case 'paused':
      return {
        label: 'Paused',
        badge: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-white/[0.06] dark:text-slate-400 dark:border-white/[0.1]',
      };
    case 'completed':
      return {
        label: 'Completed',
        badge: 'bg-sky-50 text-sky-800 border-sky-300 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/35',
      };
    default:
      return {
        label: 'Failed',
        badge: 'bg-rose-100/90 text-rose-800 border-rose-300 dark:bg-rose-500/18 dark:text-rose-300 dark:border-rose-500/40',
      };
  }
}

function activityKindLabel(kind: TaskActivityEntry['kind']): { label: string; color: string } {
  switch (kind) {
    case 'instructed_window':
      return { label: 'Instructed Agent', color: 'text-emerald-700 dark:text-emerald-400' };
    case 'decision':
      return { label: 'Decision', color: 'text-sky-700 dark:text-sky-400' };
    case 'blocker':
      return { label: 'Blocker', color: 'text-rose-700 dark:text-rose-400' };
    case 'question_asked':
      return { label: 'Question Asked', color: 'text-amber-700 dark:text-amber-400' };
    case 'user_answered':
      return { label: 'Your Answer', color: 'text-emerald-700 dark:text-emerald-400' };
    case 'milestone_done':
      return { label: 'Milestone Done', color: 'text-emerald-700 dark:text-emerald-400' };
    case 'completed':
      return { label: 'Completed', color: 'text-sky-700 dark:text-sky-400' };
    case 'paused':
      return { label: 'Paused', color: 'text-slate-600 dark:text-slate-400' };
    case 'resumed':
      return { label: 'Resumed', color: 'text-emerald-700 dark:text-emerald-400' };
    case 'schedule_updated':
      return { label: 'Schedule Changed', color: 'text-indigo-700 dark:text-indigo-400' };
    case 'user_updated':
      return { label: 'Updated', color: 'text-indigo-700 dark:text-indigo-400' };
    case 'error':
      return { label: 'Error', color: 'text-rose-700 dark:text-rose-400' };
    default:
      return { label: 'Observation', color: 'text-slate-600 dark:text-slate-400' };
  }
}

function formatCadence(task: AgentTask): string {
  if (!task.schedule.enabled) return 'Paused';
  if (task.schedule.mode === 'interval') {
    const m = task.schedule.intervalMinutes ?? 10;
    return m >= 60 && m % 60 === 0 ? `Every ${m / 60}h` : `Every ${m}m`;
  }
  if (task.schedule.mode === 'cron' && task.schedule.cron) return `Cron (${task.schedule.cron})`;
  if (task.schedule.mode === 'once' && task.schedule.runAt) return `Once (${relativeTimeUntil(task.schedule.runAt)})`;
  return 'Scheduled';
}

export const TaskDetailView: React.FC<Props> = ({
  task,
  allTasks,
  windows,
  onBack,
  onDiscussInChat,
  onOpenWindow,
  onPreviewImage,
  onTaskChanged,
  onTaskDeleted,
  onNotify,
}) => {
  const [busy, setBusy] = useState(false);
  const [showEditSheet, setShowEditSheet] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [newMilestone, setNewMilestone] = useState('');

  // Edit form state
  const [editTitle, setEditTitle] = useState(task.title);
  const [editObjective, setEditObjective] = useState(task.objective);
  const [editInstructions, setEditInstructions] = useState(task.instructions);
  const [editCriteriaText, setEditCriteriaText] = useState(task.acceptanceCriteria.join('\n'));
  const [editPriority, setEditPriority] = useState<TaskPriority>(task.priority);
  const [editWindowId, setEditWindowId] = useState(task.windowId ?? '');
  const [editSchedMode, setEditSchedMode] = useState<'interval' | 'cron'>(
    task.schedule.mode === 'cron' ? 'cron' : 'interval',
  );
  const [editIntervalMin, setEditIntervalMin] = useState(task.schedule.intervalMinutes ?? 10);
  const [editCron, setEditCron] = useState(task.schedule.cron ?? '*/15 * * * *');

  const boundWindow = useMemo(
    () => (task.windowId ? windows.find((w) => w.id === task.windowId) ?? null : null),
    [windows, task.windowId],
  );

  const siblingWindowTasks = useMemo(() => {
    if (!task.windowId && !task.windowApp) return [];
    return allTasks.filter(
      (t) =>
        t.id !== task.id &&
        t.status !== 'completed' &&
        t.status !== 'failed' &&
        ((task.windowId && t.windowId === task.windowId) ||
          (!task.windowId && task.windowApp && t.windowApp === task.windowApp)),
    );
  }, [allTasks, task]);

  const meta = statusMeta(task);
  const reversedActivity = useMemo(() => [...task.activity].reverse(), [task.activity]);

  const openEdit = () => {
    setEditTitle(task.title);
    setEditObjective(task.objective);
    setEditInstructions(task.instructions);
    setEditCriteriaText(task.acceptanceCriteria.join('\n'));
    setEditPriority(task.priority);
    setEditWindowId(task.windowId ?? '');
    setEditSchedMode(task.schedule.mode === 'cron' ? 'cron' : 'interval');
    setEditIntervalMin(task.schedule.intervalMinutes ?? 10);
    setEditCron(task.schedule.cron ?? '*/15 * * * *');
    setShowEditSheet(true);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const updated = await api.updateTask(task.id, {
        title: editTitle.trim(),
        objective: editObjective.trim(),
        instructions: editInstructions.trim(),
        acceptanceCriteria: editCriteriaText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
        priority: editPriority,
        windowId: editWindowId || null,
        schedule: {
          enabled: task.status !== 'paused' && task.status !== 'completed',
          mode: editSchedMode,
          intervalMinutes: editSchedMode === 'interval' ? editIntervalMin : undefined,
          cron: editSchedMode === 'cron' ? editCron.trim() : undefined,
        },
      });
      onTaskChanged(updated);
      setShowEditSheet(false);
      onNotify('Task Updated', `Saved changes to #${updated.shortId}`);
    } catch (err) {
      onNotify('Update Failed', err instanceof Error ? err.message : 'Could not update task');
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePause = async () => {
    setBusy(true);
    try {
      const updated = task.status === 'paused' ? await api.resumeTask(task.id, false) : await api.pauseTask(task.id);
      onTaskChanged(updated);
      onNotify(
        updated.status === 'paused' ? 'Task Paused' : 'Task Resumed',
        `#${updated.shortId} ${updated.status === 'paused' ? 'checks paused' : 'back on schedule'}`,
      );
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Failed to update status');
    } finally {
      setBusy(false);
    }
  };

  const handleRunNow = async () => {
    setBusy(true);
    try {
      const res = await api.runTaskNow(task.id);
      onTaskChanged(res.task);
      onNotify('Check Started', `Steward is checking #${task.shortId} now`);
    } catch (err) {
      onNotify('Check Failed', err instanceof Error ? err.message : 'Could not run check');
    } finally {
      setBusy(false);
    }
  };

  const handleComplete = async () => {
    setBusy(true);
    try {
      const updated = await api.completeTask(task.id);
      onTaskChanged(updated);
      onNotify('Task Completed', `#${updated.shortId} marked complete`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not complete task');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    setBusy(true);
    try {
      await api.deleteTask(task.id);
      setShowDeleteConfirm(false);
      onTaskDeleted(task.id);
      onNotify('Task Deleted', `Removed #${task.shortId}`);
    } catch (err) {
      onNotify('Delete Failed', err instanceof Error ? err.message : 'Could not delete task');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleMilestone = async (milestoneId: string) => {
    const nextMilestones = task.milestones.map((m) => (m.id === milestoneId ? { ...m, done: !m.done } : m));
    try {
      const updated = await api.updateTask(task.id, { milestones: nextMilestones });
      onTaskChanged(updated);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not update milestone');
    }
  };

  const handleAddMilestone = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newMilestone.trim();
    if (!title) return;
    setNewMilestone('');
    try {
      const updated = await api.updateTask(task.id, {
        milestones: [...task.milestones, { title, done: false }],
      });
      onTaskChanged(updated);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not add milestone');
    }
  };

  const handleAnswerQuestion = async (payload: {
    selectedOptionIds: string[];
    customAnswer?: string;
    displayText: string;
  }) => {
    setBusy(true);
    try {
      const updated = await api.answerTaskQuestion(task.id, {
        selectedOptionIds: payload.selectedOptionIds,
        customAnswer: payload.customAnswer,
        runImmediately: true,
      });
      onTaskChanged(updated);
      onNotify('Decision Sent', `Steward is applying your choice on #${task.shortId}`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not submit answer');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#f4f6f9] dark:bg-[#06080c]">
      {/* Sticky Top Header */}
      <div className="shrink-0 px-3.5 py-2.5 bg-white/95 dark:bg-[#0b0f16]/95 border-b border-slate-200/90 dark:border-white/[0.08] flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to Tasks"
          className="w-11 h-11 -ml-1 rounded-xl active:bg-slate-100 dark:active:bg-white/[0.08] text-slate-700 dark:text-slate-200 flex items-center justify-center shrink-0"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-[11px] font-bold tabular-nums">
              #{task.shortId}
            </span>
            <span className={`px-2 py-0.5 rounded-full border text-[11px] font-semibold ${meta.badge}`}>
              {meta.label}
            </span>
          </div>
          <h2 className="text-[15px] font-bold text-slate-950 dark:text-white truncate mt-0.5">{task.title}</h2>
        </div>

        <button
          type="button"
          onClick={openEdit}
          aria-label="Edit task"
          className="w-11 h-11 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-700 dark:bg-white/[0.06] dark:active:bg-white/[0.12] dark:text-slate-200 flex items-center justify-center shrink-0"
        >
          <Edit3 className="w-4 h-4" />
        </button>
      </div>

      {/* Scrollable Content */}
      <div className="flex-1 min-h-0 scroll-y-touch px-4 py-4 space-y-4 pb-8">
        {/* Pending User Decision Card */}
        {task.pendingQuestion && !task.pendingQuestion.answered && (
          <div className="rounded-2xl bg-amber-50 border border-amber-300 dark:bg-amber-950/35 dark:border-amber-500/40 px-4 py-3">
            <div className="text-[12px] font-semibold uppercase tracking-wider text-amber-800 dark:text-amber-300">
              Decision Needed to Continue
            </div>
            <InteractiveQuestionCard
              prompt={task.pendingQuestion}
              disabled={busy}
              onSubmitAnswer={(p) => void handleAnswerQuestion(p)}
            />
          </div>
        )}

        {/* Active Blocker Banner */}
        {task.currentBlocker && (
          <div className="rounded-2xl bg-rose-50 border border-rose-300 dark:bg-rose-500/12 dark:border-rose-500/35 p-3.5 flex items-start gap-2.5">
            <AlertTriangle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold text-rose-900 dark:text-rose-200">Current Blocker</div>
              <div className="text-[13px] text-rose-800 dark:text-rose-200/90 mt-0.5 leading-snug">
                {task.currentBlocker}
              </div>
            </div>
          </div>
        )}

        {/* Progress + Quick Controls Card */}
        <section className="rounded-2xl bg-white border border-slate-200/90 dark:bg-[#0f131a] dark:border-white/[0.08] p-4 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Progress
              </div>
              <div className="text-[22px] font-bold text-slate-950 dark:text-white tabular-nums leading-tight">
                {task.progress}%
              </div>
            </div>
            <div className="text-right">
              <div className="text-[12px] text-slate-500 dark:text-slate-400">{formatCadence(task)}</div>
              <div className="text-[13px] font-semibold text-emerald-700 dark:text-emerald-300 tabular-nums">
                {task.isChecking
                  ? 'Checking now…'
                  : task.schedule.nextCheckAt
                    ? `Next check ${relativeTimeUntil(task.schedule.nextCheckAt)}`
                    : task.status === 'completed'
                      ? 'Finished'
                      : 'Not scheduled'}
              </div>
            </div>
          </div>

          <div className="h-2.5 w-full rounded-full bg-slate-100 dark:bg-white/[0.07] overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                task.status === 'completed'
                  ? 'bg-sky-500'
                  : task.status === 'blocked'
                    ? 'bg-rose-500'
                    : task.status === 'waiting_user'
                      ? 'bg-amber-500'
                      : 'bg-emerald-500'
              }`}
              style={{ width: `${Math.max(4, task.progress)}%` }}
            />
          </div>

          {task.nextPlannedAction && task.status !== 'completed' && (
            <div className="rounded-xl bg-slate-50 border border-slate-200/80 dark:bg-white/[0.03] dark:border-white/[0.06] px-3 py-2 text-[13px] text-slate-700 dark:text-slate-300">
              <span className="font-semibold text-slate-900 dark:text-white">Next planned step: </span>
              {task.nextPlannedAction}
            </div>
          )}

          {/* Primary Thumb Controls */}
          <div className="grid grid-cols-2 gap-2 pt-0.5">
            <button
              type="button"
              disabled={busy || task.isChecking || task.status === 'completed'}
              onClick={() => void handleRunNow()}
              className="h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[14px] flex items-center justify-center gap-1.5 disabled:opacity-45 transition active:scale-[0.98]"
            >
              {task.isChecking ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
              <span>Check Now</span>
            </button>

            <button
              type="button"
              onClick={() => onDiscussInChat(task)}
              className="h-11 rounded-xl bg-slate-100 border border-slate-200 active:bg-slate-200 text-slate-900 dark:bg-white/[0.07] dark:border-white/[0.08] dark:active:bg-white/[0.12] dark:text-white font-semibold text-[14px] flex items-center justify-center gap-1.5 transition active:scale-[0.98]"
            >
              <MessageSquare className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              <span>Discuss #{task.shortId}</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {task.status !== 'completed' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleTogglePause()}
                className="h-11 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-white/[0.05] dark:active:bg-white/[0.1] dark:text-slate-200 font-medium text-[13px] flex items-center justify-center gap-1.5 transition"
              >
                {task.status === 'paused' ? <Play className="w-4 h-4 text-emerald-600 dark:text-emerald-400" /> : <Pause className="w-4 h-4" />}
                <span>{task.status === 'paused' ? 'Resume' : 'Pause'}</span>
              </button>
            )}
            {task.status !== 'completed' ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleComplete()}
                className="h-11 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-white/[0.05] dark:active:bg-white/[0.1] dark:text-slate-200 font-medium text-[13px] flex items-center justify-center gap-1.5 transition"
              >
                <CheckCircle2 className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                <span>Mark Done</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleTogglePause()}
                className="col-span-2 h-11 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-white/[0.05] dark:active:bg-white/[0.1] dark:text-slate-200 font-medium text-[13px] flex items-center justify-center gap-1.5 transition"
              >
                <Play className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                <span>Reopen & Resume</span>
              </button>
            )}
          </div>
        </section>

        {/* Associated Coding Agent Window & Multi-Task Queue */}
        <section className="rounded-2xl bg-white border border-slate-200/90 dark:bg-[#0f131a] dark:border-white/[0.08] p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
              <Bot className="w-3.5 h-3.5" />
              <span>Associated Coding Window</span>
            </div>
            <button
              type="button"
              onClick={openEdit}
              className="min-h-[44px] px-2 -mr-2 text-[13px] font-semibold text-emerald-700 dark:text-emerald-400"
            >
              Change
            </button>
          </div>

          {boundWindow ? (
            <button
              type="button"
              onClick={() => onOpenWindow(boundWindow.id)}
              className="w-full min-h-[52px] rounded-xl bg-slate-50 border border-slate-200/90 active:bg-slate-100 dark:bg-white/[0.03] dark:border-white/[0.07] dark:active:bg-white/[0.07] px-3 py-2.5 text-left flex items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      boundWindow.status === 'working'
                        ? 'bg-emerald-500 animate-pulse'
                        : boundWindow.status === 'waiting_for_input'
                          ? 'bg-amber-500 animate-pulse'
                          : boundWindow.status === 'error'
                            ? 'bg-rose-500'
                            : 'bg-slate-400'
                    }`}
                  />
                  <span className="text-[14px] font-semibold text-slate-950 dark:text-white truncate">
                    {boundWindow.app}
                  </span>
                  {task.queuePosition && (
                    <span className="px-1.5 py-0.5 rounded-md bg-indigo-100 text-indigo-800 dark:bg-indigo-500/20 dark:text-indigo-300 text-[11px] font-semibold">
                      Queue #{task.queuePosition}
                    </span>
                  )}
                </div>
                <div className="text-[12px] text-slate-600 dark:text-slate-400 truncate mt-0.5">
                  {boundWindow.title} · {boundWindow.status}
                </div>
              </div>
              <span className="text-[12px] font-semibold text-emerald-700 dark:text-emerald-400 shrink-0">Inspect</span>
            </button>
          ) : (
            <div className="text-[13px] text-slate-600 dark:text-slate-400">
              {task.windowApp ? `${task.windowApp} (window currently closed/unmatched)` : 'Unassigned — runs across available windows'}
            </div>
          )}

          {siblingWindowTasks.length > 0 && (
            <div className="rounded-xl bg-indigo-50/70 border border-indigo-200/80 dark:bg-indigo-500/10 dark:border-indigo-500/25 px-3 py-2 text-[12px] text-indigo-900 dark:text-indigo-200 flex items-start gap-2">
              <Layers className="w-4 h-4 shrink-0 mt-0.5 text-indigo-600 dark:text-indigo-400" />
              <div>
                Coordinated in this window with{' '}
                <span className="font-semibold">
                  {siblingWindowTasks.map((s) => `#${s.shortId} (${s.title})`).join(', ')}
                </span>
              </div>
            </div>
          )}
        </section>

        {/* Objective & Living Instructions */}
        <section className="rounded-2xl bg-white border border-slate-200/90 dark:bg-[#0f131a] dark:border-white/[0.08] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Objective & Instructions
            </div>
            <button
              type="button"
              onClick={openEdit}
              className="min-h-[44px] px-2 -mr-2 text-[13px] font-semibold text-emerald-700 dark:text-emerald-400"
            >
              Edit
            </button>
          </div>
          <p className="text-[14px] text-slate-900 dark:text-slate-100 leading-relaxed whitespace-pre-wrap">
            {task.objective}
          </p>
          {task.instructions && task.instructions !== task.objective && (
            <div className="pt-2 border-t border-slate-200/80 dark:border-white/[0.07]">
              <div className="text-[12px] font-semibold text-slate-500 dark:text-slate-400 mb-1">Living Instructions</div>
              <p className="text-[13px] text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-wrap">
                {task.instructions}
              </p>
            </div>
          )}
          {task.acceptanceCriteria.length > 0 && (
            <div className="pt-2 border-t border-slate-200/80 dark:border-white/[0.07] space-y-1">
              <div className="text-[12px] font-semibold text-slate-500 dark:text-slate-400">Acceptance Criteria</div>
              {task.acceptanceCriteria.map((c, idx) => (
                <div key={idx} className="text-[13px] text-slate-700 dark:text-slate-300 flex items-start gap-2">
                  <Sparkles className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-1" />
                  <span>{c}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Milestones Checklist */}
        <section className="rounded-2xl bg-white border border-slate-200/90 dark:bg-[#0f131a] dark:border-white/[0.08] p-4 space-y-2.5">
          <div className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Milestones ({task.milestones.filter((m) => m.done).length}/{task.milestones.length})
          </div>
          {task.milestones.length > 0 ? (
            <div className="space-y-1.5">
              {task.milestones.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => void handleToggleMilestone(m.id)}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-slate-50 active:bg-slate-100 dark:bg-white/[0.03] dark:active:bg-white/[0.07] flex items-center gap-2.5 text-left transition"
                >
                  {m.done ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  ) : (
                    <Circle className="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0" />
                  )}
                  <span
                    className={`text-[14px] leading-snug ${
                      m.done
                        ? 'line-through text-slate-400 dark:text-slate-500'
                        : 'text-slate-900 dark:text-slate-100'
                    }`}
                  >
                    {m.title}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <div className="text-[13px] text-slate-500 dark:text-slate-400">
              No milestones yet — Steward will add them automatically or add one below.
            </div>
          )}

          <form onSubmit={(e) => void handleAddMilestone(e)} className="flex items-center gap-2 pt-1">
            <input
              type="text"
              value={newMilestone}
              onChange={(e) => setNewMilestone(e.target.value)}
              placeholder="Add milestone…"
              className="flex-1 h-11 rounded-xl bg-slate-100 border border-slate-200 px-3 text-[16px] text-slate-950 placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:bg-[#161b24] dark:border-white/[0.1] dark:text-white"
            />
            <button
              type="submit"
              disabled={!newMilestone.trim()}
              aria-label="Add milestone"
              className="w-11 h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950 disabled:opacity-35 flex items-center justify-center shrink-0"
            >
              <Plus className="w-5 h-5" />
            </button>
          </form>
        </section>

        {/* Agent Decisions, Actions & Blockers Timeline */}
        <section className="rounded-2xl bg-white border border-slate-200/90 dark:bg-[#0f131a] dark:border-white/[0.08] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
              <CalendarClock className="w-3.5 h-3.5" />
              <span>Decisions & Activity ({task.activity.length})</span>
            </div>
            <span className="text-[12px] text-slate-500 tabular-nums">
              {task.schedule.checkCount} {task.schedule.checkCount === 1 ? 'check' : 'checks'}
            </span>
          </div>

          <div className="space-y-3">
            {reversedActivity.map((act) => {
              const info = activityKindLabel(act.kind);
              return (
                <div
                  key={act.id}
                  className="pl-3 border-l-2 border-slate-200 dark:border-white/[0.1] space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className={`text-[12px] font-semibold ${info.color}`}>{info.label}</span>
                    <span className="text-[11px] text-slate-500 tabular-nums">{relativeTimeAgo(act.timestamp)}</span>
                  </div>
                  <div className="text-[13px] text-slate-900 dark:text-slate-100 leading-snug">{act.summary}</div>
                  {act.decision && act.decision !== act.summary && (
                    <div className="text-[12px] text-slate-600 dark:text-slate-400 leading-snug">
                      <span className="font-semibold">Decision:</span> {act.decision}
                    </div>
                  )}
                  {act.actionTaken && (
                    <div className="text-[12px] text-emerald-800 dark:text-emerald-300/90 leading-snug">
                      <span className="font-semibold">Action:</span> {act.actionTaken}
                    </div>
                  )}
                  {act.blocker && (
                    <div className="text-[12px] text-rose-700 dark:text-rose-300 leading-snug">
                      <span className="font-semibold">Blocker:</span> {act.blocker}
                    </div>
                  )}
                  {act.screenshotUrl && (
                    <button
                      type="button"
                      onClick={() => onPreviewImage(act.screenshotUrl!, `${task.shortId} Activity Screenshot`)}
                      className="mt-1.5 block w-full overflow-hidden rounded-lg border border-slate-200 dark:border-white/[0.1]"
                    >
                      <img src={act.screenshotUrl} alt="Task screenshot" loading="lazy" className="w-full block" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* Separated Destructive Action */}
        <div className="pt-2">
          <button
            type="button"
            onClick={() => setShowDeleteConfirm(true)}
            className="w-full h-12 rounded-2xl bg-rose-50 border border-rose-200 active:bg-rose-100 text-rose-700 dark:bg-rose-500/10 dark:border-rose-500/25 dark:active:bg-rose-500/20 dark:text-rose-300 font-semibold text-[14px] flex items-center justify-center gap-2 transition"
          >
            <Trash2 className="w-4 h-4" />
            <span>Delete Task #{task.shortId}</span>
          </button>
        </div>
      </div>

      {/* Edit Task BottomSheet */}
      <BottomSheet
        open={showEditSheet}
        onClose={() => setShowEditSheet(false)}
        title={`Edit #${task.shortId}`}
        subtitle="Update instructions, window assignment, or check cadence"
      >
        <form onSubmit={(e) => void handleSaveEdit(e)} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Title
            </label>
            <input
              type="text"
              required
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              className="w-full h-12 rounded-xl bg-slate-100 border border-slate-300 px-3.5 text-[16px] text-slate-950 dark:bg-[#161b24] dark:border-white/[0.12] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Objective
            </label>
            <textarea
              rows={2}
              value={editObjective}
              onChange={(e) => setEditObjective(e.target.value)}
              className="w-full rounded-xl bg-slate-100 border border-slate-300 px-3.5 py-2.5 text-[16px] text-slate-950 dark:bg-[#161b24] dark:border-white/[0.12] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Living Instructions
            </label>
            <textarea
              rows={3}
              value={editInstructions}
              onChange={(e) => setEditInstructions(e.target.value)}
              className="w-full rounded-xl bg-slate-100 border border-slate-300 px-3.5 py-2.5 text-[16px] text-slate-950 dark:bg-[#161b24] dark:border-white/[0.12] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Acceptance Criteria (one per line)
            </label>
            <textarea
              rows={2}
              value={editCriteriaText}
              onChange={(e) => setEditCriteriaText(e.target.value)}
              className="w-full rounded-xl bg-slate-100 border border-slate-300 px-3.5 py-2.5 text-[16px] text-slate-950 dark:bg-[#161b24] dark:border-white/[0.12] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Priority
            </label>
            <div className="grid grid-cols-3 gap-2">
              {(['high', 'normal', 'low'] as TaskPriority[]).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setEditPriority(p)}
                  className={`h-11 rounded-xl border text-[14px] font-semibold capitalize ${
                    editPriority === p
                      ? 'bg-emerald-50 border-emerald-500 text-emerald-800 dark:bg-emerald-500/20 dark:border-emerald-400 dark:text-emerald-200'
                      : 'bg-slate-100 border-slate-200 text-slate-700 dark:bg-white/[0.05] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  {p}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Associated Window
            </label>
            <div className="space-y-1.5 max-h-40 scroll-y-touch">
              <button
                type="button"
                onClick={() => setEditWindowId('')}
                className={`w-full min-h-[44px] px-3 py-2 rounded-xl border text-left text-[13px] flex items-center justify-between ${
                  editWindowId === ''
                    ? 'bg-emerald-50 border-emerald-500 text-emerald-900 dark:bg-emerald-500/18 dark:border-emerald-400 dark:text-white'
                    : 'bg-slate-50 border-slate-200 text-slate-700 dark:bg-white/[0.04] dark:border-white/[0.08] dark:text-slate-300'
                }`}
              >
                <span>Auto / Unassigned</span>
                {editWindowId === '' && <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />}
              </button>
              {windows.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => setEditWindowId(w.id)}
                  className={`w-full min-h-[44px] px-3 py-2 rounded-xl border text-left text-[13px] flex items-center justify-between gap-2 ${
                    editWindowId === w.id
                      ? 'bg-emerald-50 border-emerald-500 text-emerald-900 dark:bg-emerald-500/18 dark:border-emerald-400 dark:text-white'
                      : 'bg-slate-50 border-slate-200 text-slate-700 dark:bg-white/[0.04] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  <span className="truncate">
                    <strong>{w.app}</strong> · {w.title}
                  </span>
                  {editWindowId === w.id && <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Check Schedule
            </label>
            <div className="flex flex-wrap gap-2">
              {[5, 10, 15, 30, 60].map((mins) => (
                <button
                  key={mins}
                  type="button"
                  onClick={() => {
                    setEditSchedMode('interval');
                    setEditIntervalMin(mins);
                  }}
                  className={`h-11 px-3.5 rounded-xl border text-[13px] font-semibold ${
                    editSchedMode === 'interval' && editIntervalMin === mins
                      ? 'bg-emerald-50 border-emerald-500 text-emerald-800 dark:bg-emerald-500/20 dark:border-emerald-400 dark:text-emerald-200'
                      : 'bg-slate-100 border-slate-200 text-slate-700 dark:bg-white/[0.05] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  {mins === 60 ? '1h' : `${mins}m`}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setEditSchedMode('cron')}
                className={`h-11 px-3.5 rounded-xl border text-[13px] font-semibold ${
                  editSchedMode === 'cron'
                    ? 'bg-emerald-50 border-emerald-500 text-emerald-800 dark:bg-emerald-500/20 dark:border-emerald-400 dark:text-emerald-200'
                    : 'bg-slate-100 border-slate-200 text-slate-700 dark:bg-white/[0.05] dark:border-white/[0.08] dark:text-slate-300'
                }`}
              >
                Cron
              </button>
            </div>
            {editSchedMode === 'cron' && (
              <input
                type="text"
                value={editCron}
                onChange={(e) => setEditCron(e.target.value)}
                placeholder="*/15 * * * *"
                className="w-full h-12 rounded-xl bg-slate-100 border border-slate-300 px-3.5 text-[16px] font-mono text-slate-950 dark:bg-[#161b24] dark:border-white/[0.12] dark:text-white"
              />
            )}
          </div>

          <button
            type="submit"
            disabled={busy || !editTitle.trim()}
            className="w-full h-12 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[15px] disabled:opacity-45"
          >
            {busy ? 'Saving…' : 'Save Changes'}
          </button>
        </form>
      </BottomSheet>

      <ConfirmSheet
        open={showDeleteConfirm}
        onClose={() => setShowDeleteConfirm(false)}
        onConfirm={() => void handleDelete()}
        title={`Delete #${task.shortId}?`}
        description={`This permanently removes "${task.title}" along with its schedule and decision history.`}
        confirmLabel="Delete Task"
        destructive
        busy={busy}
      />
    </div>
  );
};
