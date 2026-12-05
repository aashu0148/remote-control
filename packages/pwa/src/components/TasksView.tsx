import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Layers,
  ListChecks,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { api, relativeTimeUntil } from '../api';
import type { AgentTask, ScheduleItem, TaskPriority, WindowEntry } from '../types';
import { BottomSheet, ConfirmSheet } from './BottomSheet';
import { InteractiveQuestionCard } from './InteractiveCards';

interface Props {
  tasks: AgentTask[];
  schedules: ScheduleItem[];
  windows: WindowEntry[];
  onSelectTask: (task: AgentTask) => void;
  onDiscussTask: (task: AgentTask) => void;
  onTasksChanged: (tasks: AgentTask[]) => void;
  onTaskUpdated: (task: AgentTask) => void;
  onSchedulesChanged: (schedules: ScheduleItem[]) => void;
  onNotify: (title: string, body: string) => void;
}

type TaskFilter = 'active' | 'attention' | 'scheduled' | 'done' | 'all';

function taskBadge(task: AgentTask) {
  if (task.isChecking) {
    return {
      label: 'Checking…',
      cls: 'bg-emerald-50 text-emerald-800 border-emerald-300 dark:bg-emerald-500/18 dark:text-emerald-300 dark:border-emerald-500/40',
      dot: 'bg-emerald-500 animate-pulse',
    };
  }
  switch (task.status) {
    case 'waiting_user':
      return {
        label: 'Needs You',
        cls: 'bg-amber-100/90 text-amber-900 border-amber-300 dark:bg-amber-500/18 dark:text-amber-300 dark:border-amber-500/40',
        dot: 'bg-amber-500 animate-pulse',
      };
    case 'blocked':
      return {
        label: 'Blocked',
        cls: 'bg-rose-100/90 text-rose-800 border-rose-300 dark:bg-rose-500/18 dark:text-rose-300 dark:border-rose-500/40',
        dot: 'bg-rose-500',
      };
    case 'active':
      return {
        label: 'Driving',
        cls: 'bg-emerald-50 text-emerald-800 border-emerald-300 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/35',
        dot: 'bg-emerald-500',
      };
    case 'paused':
      return {
        label: 'Paused',
        cls: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-white/[0.05] dark:text-slate-400 dark:border-white/[0.09]',
        dot: 'bg-slate-400',
      };
    case 'completed':
      return {
        label: 'Done',
        cls: 'bg-sky-50 text-sky-800 border-sky-300 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/35',
        dot: 'bg-sky-500',
      };
    default:
      return {
        label: 'Failed',
        cls: 'bg-rose-100/90 text-rose-800 border-rose-300 dark:bg-rose-500/18 dark:text-rose-300 dark:border-rose-500/40',
        dot: 'bg-rose-500',
      };
  }
}

export const TasksView: React.FC<Props> = ({
  tasks,
  schedules,
  windows,
  onSelectTask,
  onDiscussTask,
  onTasksChanged,
  onTaskUpdated,
  onSchedulesChanged,
  onNotify,
}) => {
  const [filter, setFilter] = useState<TaskFilter>('active');
  const [showCreateSheet, setShowCreateSheet] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteSched, setConfirmDeleteSched] = useState<ScheduleItem | null>(null);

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

  const counts = useMemo(() => {
    const active = tasks.filter((t) => t.status !== 'completed' && t.status !== 'failed').length;
    const attention = tasks.filter((t) => t.status === 'waiting_user' || t.status === 'blocked').length;
    const done = tasks.filter((t) => t.status === 'completed' || t.status === 'failed').length;
    const scheduledCount =
      tasks.filter((t) => t.schedule.enabled && Boolean(t.schedule.nextCheckAt)).length +
      schedules.filter((s) => s.enabled).length;
    return { active, attention, done, scheduledCount, all: tasks.length };
  }, [tasks, schedules]);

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

  const visibleTasks = useMemo(() => {
    switch (filter) {
      case 'active':
        return sortedTasks.filter((t) => t.status !== 'completed' && t.status !== 'failed');
      case 'attention':
        return sortedTasks.filter((t) => t.status === 'waiting_user' || t.status === 'blocked');
      case 'done':
        return sortedTasks.filter((t) => t.status === 'completed' || t.status === 'failed');
      case 'scheduled':
        return sortedTasks.filter((t) => t.schedule.enabled && t.status !== 'completed' && t.status !== 'failed');
      default:
        return sortedTasks;
    }
  }, [sortedTasks, filter]);

  const upcomingChecks = useMemo(() => {
    const entries: Array<{
      id: string;
      kind: 'task' | 'schedule';
      label: string;
      shortId?: string;
      windowApp?: string;
      nextAt: string;
      task?: AgentTask;
      schedule?: ScheduleItem;
    }> = [];

    for (const t of tasks) {
      if (t.schedule.enabled && t.schedule.nextCheckAt && t.status !== 'completed' && t.status !== 'failed') {
        entries.push({
          id: `t_${t.id}`,
          kind: 'task',
          label: t.title,
          shortId: t.shortId,
          windowApp: t.windowApp,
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
          nextAt: next,
          schedule: s,
        });
      }
    }
    entries.sort((a, b) => new Date(a.nextAt).getTime() - new Date(b.nextAt).getTime());
    return entries;
  }, [tasks, schedules]);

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
      onTasksChanged([created, ...tasks]);
      setShowCreateSheet(false);
      setTitle('');
      setObjective('');
      setCriteriaText('');
      setWindowId('');
      onNotify('Task Delegated', `Steward took ownership of #${created.shortId}: ${created.title}`);
    } catch (err) {
      onNotify('Delegation Failed', err instanceof Error ? err.message : 'Could not create task');
    } finally {
      setCreating(false);
    }
  };

  const handleQuickTogglePause = async (e: React.MouseEvent, task: AgentTask) => {
    e.stopPropagation();
    setBusyId(task.id);
    try {
      const updated = task.status === 'paused' ? await api.resumeTask(task.id) : await api.pauseTask(task.id);
      onTaskUpdated(updated);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Failed to update task');
    } finally {
      setBusyId(null);
    }
  };

  const handleQuickRunNow = async (e: React.MouseEvent, task: AgentTask) => {
    e.stopPropagation();
    setBusyId(task.id);
    try {
      const res = await api.runTaskNow(task.id);
      onTaskUpdated(res.task);
      onNotify('Check Started', `Inspecting #${task.shortId} now`);
    } catch (err) {
      onNotify('Check Failed', err instanceof Error ? err.message : 'Could not start check');
    } finally {
      setBusyId(null);
    }
  };

  const handleAnswerInline = async (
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
      onNotify('Decision Applied', `Resumed #${task.shortId} with your choice`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not submit answer');
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleSchedule = async (sched: ScheduleItem) => {
    setBusyId(sched.id);
    try {
      const updated = await api.updateSchedule(sched.id, { enabled: !sched.enabled });
      onSchedulesChanged(schedules.map((s) => (s.id === updated.id ? updated : s)));
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Failed to toggle schedule');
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

  const handleDeleteScheduleConfirmed = async () => {
    if (!confirmDeleteSched) return;
    setBusyId(confirmDeleteSched.id);
    try {
      await api.deleteSchedule(confirmDeleteSched.id);
      onSchedulesChanged(schedules.filter((s) => s.id !== confirmDeleteSched.id));
      setConfirmDeleteSched(null);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Failed to delete schedule');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex-1 min-h-0 scroll-y-touch px-4 pt-3.5 pb-6 space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[20px] font-bold tracking-tight text-slate-950 dark:text-white">Tasks</h2>
          <p className="text-[13px] text-slate-600 dark:text-slate-400">
            {counts.attention > 0 ? (
              <span className="text-amber-700 dark:text-amber-300 font-medium">
                {counts.attention} need your attention
              </span>
            ) : (
              <span>
                {counts.active} owned {counts.active === 1 ? 'objective' : 'objectives'}
              </span>
            )}
          </p>
        </div>

        <button
          type="button"
          onClick={() => setShowCreateSheet(true)}
          className="h-11 px-3.5 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[14px] flex items-center gap-1.5 shrink-0 transition active:scale-[0.98]"
        >
          <Plus className="w-4 h-4" />
          <span>Delegate</span>
        </button>
      </div>

      {/* Filter Pills */}
      <div className="flex items-center gap-2 overflow-x-auto no-scrollbar -mx-4 px-4">
        {(
          [
            { id: 'active' as TaskFilter, label: 'Active', count: counts.active },
            { id: 'attention' as TaskFilter, label: 'Needs You', count: counts.attention },
            { id: 'scheduled' as TaskFilter, label: 'Upcoming', count: counts.scheduledCount },
            { id: 'done' as TaskFilter, label: 'Done', count: counts.done },
            { id: 'all' as TaskFilter, label: 'All', count: counts.all },
          ] as const
        ).map((chip) => {
          const active = filter === chip.id;
          const warn = chip.id === 'attention' && chip.count > 0;
          return (
            <button
              key={chip.id}
              type="button"
              onClick={() => setFilter(chip.id)}
              className={`min-h-[44px] px-3.5 rounded-full text-[13px] font-medium shrink-0 border flex items-center gap-1.5 transition ${
                active
                  ? warn
                    ? 'bg-amber-100 border-amber-400 text-amber-900 dark:bg-amber-500/20 dark:border-amber-500/50 dark:text-amber-200'
                    : 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/20 dark:border-emerald-500/45 dark:text-emerald-200'
                  : 'bg-white border-slate-200/90 text-slate-600 active:bg-slate-100 dark:bg-[#0f131a] dark:border-white/[0.08] dark:text-slate-400 dark:active:bg-[#161b24]'
              }`}
            >
              <span>{chip.label}</span>
              <span className="text-[12px] opacity-75 tabular-nums">{chip.count}</span>
            </button>
          );
        })}
      </div>

      {/* Upcoming Scheduled Checks Timeline (shown in Upcoming tab, or compact preview when active checks exist) */}
      {filter === 'scheduled' && (
        <section className="space-y-2.5">
          <div className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
            <CalendarClock className="w-3.5 h-3.5" />
            <span>Scheduled Checks & Timers ({upcomingChecks.length})</span>
          </div>

          {upcomingChecks.length === 0 && schedules.length === 0 ? (
            <div className="rounded-2xl bg-white border border-slate-200/90 dark:bg-[#0f131a] dark:border-white/[0.08] p-5 text-center text-[13px] text-slate-600 dark:text-slate-400">
              No upcoming scheduled checks. Delegate an objective or ask Steward in Chat to schedule recurring checks.
            </div>
          ) : (
            <div className="space-y-2">
              {upcomingChecks.map((u) => (
                <div
                  key={u.id}
                  onClick={() => u.task && onSelectTask(u.task)}
                  className="rounded-2xl bg-white border border-slate-200/90 dark:bg-[#0f131a] dark:border-white/[0.08] p-3.5 flex items-center justify-between gap-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {u.shortId ? (
                        <span className="px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-[11px] font-bold tabular-nums">
                          #{u.shortId}
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-600 dark:bg-white/[0.07] dark:text-slate-300 text-[11px] font-semibold">
                          Timer
                        </span>
                      )}
                      <span className="text-[14px] font-semibold text-slate-950 dark:text-white truncate">
                        {u.label}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-[12px] text-slate-600 dark:text-slate-400 mt-1">
                      <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300 font-medium tabular-nums">
                        <Clock className="w-3.5 h-3.5" />
                        {relativeTimeUntil(u.nextAt)}
                      </span>
                      {u.windowApp && (
                        <span className="inline-flex items-center gap-1 truncate">
                          <Bot className="w-3.5 h-3.5" />
                          {u.windowApp}
                        </span>
                      )}
                    </div>
                  </div>
                  {u.task && (
                    <button
                      type="button"
                      disabled={busyId === u.task.id || u.task.isChecking}
                      onClick={(e) => void handleQuickRunNow(e, u.task!)}
                      className="h-11 px-3 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-white/[0.06] dark:active:bg-white/[0.12] dark:text-slate-200 text-[13px] font-semibold shrink-0"
                    >
                      Run
                    </button>
                  )}
                  {u.schedule && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={busyId === u.schedule.id}
                        onClick={() => void handleRunScheduleNow(u.schedule!)}
                        aria-label="Run schedule now"
                        className="w-11 h-11 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-700 dark:bg-white/[0.06] dark:text-slate-200 flex items-center justify-center"
                      >
                        <RefreshCw className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        disabled={busyId === u.schedule.id}
                        onClick={() => void handleToggleSchedule(u.schedule!)}
                        aria-label="Pause schedule"
                        className="w-11 h-11 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-700 dark:bg-white/[0.06] dark:text-slate-200 flex items-center justify-center"
                      >
                        <Pause className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteSched(u.schedule!)}
                        aria-label="Delete schedule"
                        className="w-11 h-11 rounded-xl bg-rose-50 active:bg-rose-100 text-rose-600 dark:bg-rose-500/12 dark:text-rose-400 flex items-center justify-center"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                </div>
              ))}

              {/* Paused standalone schedules */}
              {schedules
                .filter((s) => !s.enabled)
                .map((s) => (
                  <div
                    key={s.id}
                    className="rounded-2xl bg-slate-50 border border-slate-200/80 dark:bg-[#0c1017] dark:border-white/[0.06] p-3.5 flex items-center justify-between gap-2 opacity-80"
                  >
                    <div className="min-w-0">
                      <div className="text-[14px] font-medium text-slate-700 dark:text-slate-300 truncate">{s.label}</div>
                      <div className="text-[12px] text-slate-500 mt-0.5">Paused · {s.cron || 'One-shot'}</div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleToggleSchedule(s)}
                        aria-label="Resume schedule"
                        className="w-11 h-11 rounded-xl bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300 flex items-center justify-center"
                      >
                        <Play className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteSched(s)}
                        aria-label="Delete schedule"
                        className="w-11 h-11 rounded-xl bg-rose-50 text-rose-600 dark:bg-rose-500/12 dark:text-rose-400 flex items-center justify-center"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
            </div>
          )}
        </section>
      )}

      {/* Task Cards List */}
      {filter !== 'scheduled' && (
        <>
          {visibleTasks.length === 0 ? (
            <div className="rounded-2xl bg-white border border-slate-200/90 dark:bg-[#0f131a] dark:border-white/[0.08] p-6 text-center space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-700 dark:bg-emerald-500/12 dark:border-emerald-500/30 dark:text-emerald-400 mx-auto flex items-center justify-center">
                <ListChecks className="w-6 h-6" />
              </div>
              <div className="space-y-1">
                <div className="text-[16px] font-bold text-slate-950 dark:text-white">
                  {filter === 'attention'
                    ? 'Nothing blocked right now'
                    : filter === 'done'
                      ? 'No completed tasks yet'
                      : 'Delegate work to Steward'}
                </div>
                <p className="text-[13px] text-slate-600 dark:text-slate-400 leading-relaxed">
                  {filter === 'attention'
                    ? 'Steward is driving active objectives autonomously without blockers.'
                    : 'Hand off an objective like "Keep working on this game design until complete." Steward will check progress, instruct coding windows, and iterate until done.'}
                </p>
              </div>
              {filter !== 'attention' && filter !== 'done' && (
                <button
                  type="button"
                  onClick={() => setShowCreateSheet(true)}
                  className="h-11 px-5 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950 font-semibold text-[14px] inline-flex items-center gap-1.5"
                >
                  <Sparkles className="w-4 h-4" />
                  <span>Delegate Objective</span>
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {visibleTasks.map((t) => {
                const badge = taskBadge(t);
                const doneMs = t.milestones.filter((m) => m.done).length;
                return (
                  <div
                    key={t.id}
                    onClick={() => onSelectTask(t)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectTask(t);
                      }
                    }}
                    className="rounded-2xl bg-white border border-slate-200/90 shadow-xs active:bg-slate-50/80 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:active:bg-[#141a24] p-4 space-y-3 transition"
                  >
                    {/* Top Row: ID, Title, Status */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-[11px] font-bold tabular-nums">
                            #{t.shortId}
                          </span>
                          <span className={`px-2 py-0.5 rounded-full border text-[11px] font-semibold inline-flex items-center gap-1 ${badge.cls}`}>
                            <span className={`w-1.5 h-1.5 rounded-full ${badge.dot}`} />
                            {badge.label}
                          </span>
                          {t.priority === 'high' && (
                            <span className="px-1.5 py-0.5 rounded-md bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300 text-[11px] font-semibold">
                              High
                            </span>
                          )}
                        </div>
                        <div className="text-[15px] font-bold text-slate-950 dark:text-white mt-1.5 leading-snug">
                          {t.title}
                        </div>
                      </div>
                      <ChevronRight className="w-5 h-5 text-slate-400 shrink-0 mt-1" />
                    </div>

                    {/* Progress Bar */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-[12px] text-slate-600 dark:text-slate-400">
                        <span className="tabular-nums font-semibold text-slate-800 dark:text-slate-200">
                          {t.progress}% complete
                          {t.milestones.length > 0 ? ` · ${doneMs}/${t.milestones.length} milestones` : ''}
                        </span>
                        {t.schedule.nextCheckAt && t.status !== 'completed' && (
                          <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300 font-medium tabular-nums">
                            <Clock className="w-3.5 h-3.5" />
                            {relativeTimeUntil(t.schedule.nextCheckAt)}
                          </span>
                        )}
                      </div>
                      <div className="h-2 w-full rounded-full bg-slate-100 dark:bg-white/[0.07] overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${
                            t.status === 'completed'
                              ? 'bg-sky-500'
                              : t.status === 'blocked'
                                ? 'bg-rose-500'
                                : t.status === 'waiting_user'
                                  ? 'bg-amber-500'
                                  : 'bg-emerald-500'
                          }`}
                          style={{ width: `${Math.max(4, t.progress)}%` }}
                        />
                      </div>
                    </div>

                    {/* Associated Coding Window & Same-Window Queue Pill */}
                    {t.windowApp && (
                      <div className="flex items-center gap-1.5 flex-wrap text-[12px]">
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-100 text-slate-700 dark:bg-white/[0.06] dark:text-slate-300 font-medium max-w-full truncate">
                          <Bot className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                          <span className="truncate">
                            {t.windowApp}
                            {t.windowTitle ? ` · ${t.windowTitle}` : ''}
                          </span>
                        </span>
                        {t.queuePosition && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-indigo-50 text-indigo-800 border border-indigo-200 dark:bg-indigo-500/15 dark:text-indigo-300 dark:border-indigo-500/30 font-semibold">
                            <Layers className="w-3 h-3" />
                            Queue #{t.queuePosition}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Blocker or Latest Summary */}
                    {t.currentBlocker ? (
                      <div className="rounded-xl bg-rose-50 border border-rose-200 dark:bg-rose-500/12 dark:border-rose-500/30 px-3 py-2 flex items-start gap-2 text-[12px] text-rose-800 dark:text-rose-200">
                        <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                        <span className="leading-snug line-clamp-2">{t.currentBlocker}</span>
                      </div>
                    ) : t.lastSummary ? (
                      <p className="text-[13px] text-slate-600 dark:text-slate-400 leading-snug line-clamp-2">
                        {t.lastSummary}
                      </p>
                    ) : null}

                    {/* Inline Selectable Question if Waiting on User */}
                    {t.pendingQuestion && !t.pendingQuestion.answered && (
                      <div onClick={(e) => e.stopPropagation()}>
                        <InteractiveQuestionCard
                          prompt={t.pendingQuestion}
                          disabled={busyId === t.id}
                          onSubmitAnswer={(p) => void handleAnswerInline(t, p)}
                        />
                      </div>
                    )}

                    {/* Quick Action Bar */}
                    {t.status !== 'completed' && (
                      <div
                        className="pt-1 flex items-center gap-2"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          disabled={busyId === t.id || t.isChecking}
                          onClick={(e) => void handleQuickRunNow(e, t)}
                          className="flex-1 h-11 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-white/[0.06] dark:active:bg-white/[0.12] dark:text-slate-200 text-[13px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-45"
                        >
                          {t.isChecking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                          <span>Check</span>
                        </button>
                        <button
                          type="button"
                          disabled={busyId === t.id}
                          onClick={(e) => void handleQuickTogglePause(e, t)}
                          className="h-11 px-3.5 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-white/[0.06] dark:active:bg-white/[0.12] dark:text-slate-200 text-[13px] font-semibold flex items-center justify-center gap-1.5"
                        >
                          {t.status === 'paused' ? <Play className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> : <Pause className="w-3.5 h-3.5" />}
                          <span>{t.status === 'paused' ? 'Resume' : 'Pause'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onDiscussTask(t)}
                          aria-label={`Discuss #${t.shortId} in Chat`}
                          className="w-11 h-11 rounded-xl bg-emerald-50 border border-emerald-200 active:bg-emerald-100 text-emerald-700 dark:bg-emerald-500/12 dark:border-emerald-500/25 dark:text-emerald-300 flex items-center justify-center shrink-0"
                        >
                          <MessageSquare className="w-4 h-4" />
                        </button>
                      </div>
                    )}

                    {t.status === 'completed' && (
                      <div className="flex items-center gap-1.5 text-[12px] text-sky-700 dark:text-sky-300 font-medium">
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Completed</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* Delegate New Objective BottomSheet */}
      <BottomSheet
        open={showCreateSheet}
        onClose={() => setShowCreateSheet(false)}
        title="Delegate Objective"
        subtitle="Steward will monitor, instruct coding agents, and iterate until complete"
      >
        <form onSubmit={(e) => void handleCreateTask(e)} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Task Title
            </label>
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Complete game design & core loop"
              className="w-full h-12 rounded-xl bg-slate-100 border border-slate-300 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-500 dark:bg-[#161b24] dark:border-white/[0.12] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Objective & Instructions
            </label>
            <textarea
              rows={3}
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              placeholder="What does done look like? How should Steward guide the coding agent?"
              className="w-full rounded-xl bg-slate-100 border border-slate-300 px-3.5 py-2.5 text-[16px] text-slate-950 placeholder:text-slate-500 dark:bg-[#161b24] dark:border-white/[0.12] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Target Coding Agent Window
            </label>
            <div className="space-y-1.5 max-h-36 scroll-y-touch">
              <button
                type="button"
                onClick={() => setWindowId('')}
                className={`w-full min-h-[44px] px-3 py-2 rounded-xl border text-left text-[13px] flex items-center justify-between ${
                  windowId === ''
                    ? 'bg-emerald-50 border-emerald-500 text-emerald-900 dark:bg-emerald-500/18 dark:border-emerald-400 dark:text-white'
                    : 'bg-slate-50 border-slate-200 text-slate-700 dark:bg-white/[0.04] dark:border-white/[0.08] dark:text-slate-300'
                }`}
              >
                <span>Auto-select best window</span>
                {windowId === '' && <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />}
              </button>
              {windows.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => setWindowId(w.id)}
                  className={`w-full min-h-[44px] px-3 py-2 rounded-xl border text-left text-[13px] flex items-center justify-between gap-2 ${
                    windowId === w.id
                      ? 'bg-emerald-50 border-emerald-500 text-emerald-900 dark:bg-emerald-500/18 dark:border-emerald-400 dark:text-white'
                      : 'bg-slate-50 border-slate-200 text-slate-700 dark:bg-white/[0.04] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  <span className="truncate">
                    <strong>{w.app}</strong> · {w.title}
                  </span>
                  {windowId === w.id && <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-[12px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Check Cadence
            </label>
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
                      ? 'bg-emerald-50 border-emerald-500 text-emerald-800 dark:bg-emerald-500/20 dark:border-emerald-400 dark:text-emerald-200'
                      : 'bg-slate-100 border-slate-200 text-slate-700 dark:bg-white/[0.05] dark:border-white/[0.08] dark:text-slate-300'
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
                    ? 'bg-emerald-50 border-emerald-500 text-emerald-800 dark:bg-emerald-500/20 dark:border-emerald-400 dark:text-emerald-200'
                    : 'bg-slate-100 border-slate-200 text-slate-700 dark:bg-white/[0.05] dark:border-white/[0.08] dark:text-slate-300'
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
                className="w-full h-12 rounded-xl bg-slate-100 border border-slate-300 px-3.5 text-[16px] font-mono text-slate-950 dark:bg-[#161b24] dark:border-white/[0.12] dark:text-white"
              />
            )}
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
                  onClick={() => setPriority(p)}
                  className={`h-11 rounded-xl border text-[14px] font-semibold capitalize ${
                    priority === p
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
              Acceptance Criteria (optional, one per line)
            </label>
            <textarea
              rows={2}
              value={criteriaText}
              onChange={(e) => setCriteriaText(e.target.value)}
              placeholder="All tests passing&#10;Design doc finalized"
              className="w-full rounded-xl bg-slate-100 border border-slate-300 px-3.5 py-2.5 text-[16px] text-slate-950 placeholder:text-slate-500 dark:bg-[#161b24] dark:border-white/[0.12] dark:text-white"
            />
          </div>

          <button
            type="button"
            onClick={() => setRunNowOnCreate((v) => !v)}
            className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 dark:bg-white/[0.04] dark:border-white/[0.08] flex items-center justify-between text-[14px] text-slate-800 dark:text-slate-200"
          >
            <span>Run initial check immediately</span>
            <span
              className={`w-5 h-5 rounded-md flex items-center justify-center ${
                runNowOnCreate
                  ? 'bg-emerald-600 text-white dark:bg-emerald-500 dark:text-slate-950'
                  : 'border border-slate-300 dark:border-white/20'
              }`}
            >
              {runNowOnCreate && <Check className="w-3.5 h-3.5 stroke-[2.5]" />}
            </span>
          </button>

          <button
            type="submit"
            disabled={creating || (!title.trim() && !objective.trim())}
            className="w-full h-12 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[15px] disabled:opacity-45"
          >
            {creating ? 'Delegating…' : 'Take Ownership & Start'}
          </button>
        </form>
      </BottomSheet>

      <ConfirmSheet
        open={Boolean(confirmDeleteSched)}
        onClose={() => setConfirmDeleteSched(null)}
        onConfirm={() => void handleDeleteScheduleConfirmed()}
        title="Delete Scheduled Check?"
        description={confirmDeleteSched ? `Remove "${confirmDeleteSched.label}" from your schedule?` : ''}
        confirmLabel="Delete"
        destructive
        busy={busyId === confirmDeleteSched?.id}
      />
    </div>
  );
};
