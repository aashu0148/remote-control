import React, { useEffect, useMemo, useState } from 'react';
import {
  AppWindow,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Globe,
  Monitor,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import { api, relativeTime } from '../api';
import { useAppRoute, useRouter } from '../router';
import { findManagedTaskForWindow } from '../taskSync';
import type {
  AgentTask,
  ConfirmationRequest,
  ControlStatus,
  PendingRecheckRequest,
  WindowEntry,
} from '../types';
import { BottomSheet } from './BottomSheet';
import { TaskPromptActionsSheet, formatStalePromptAge } from './TaskPromptActionsSheet';

interface Props {
  windows: WindowEntry[];
  confirmations: ConfirmationRequest[];
  tasks: AgentTask[];
  snapshotLoaded: boolean;
  control: ControlStatus | null;
  onSelectWindow: (win: WindowEntry) => void;
  onOpenLiveView: (win: WindowEntry | null) => void;
  onSelectTask: (task: AgentTask) => void;
  onTaskUpdated: (task: AgentTask) => void;
  onRefresh: () => void;
  refreshing: boolean;
  onResolveConfirmation: (id: string, approve: boolean) => void;
  onRecheckPending?: (req?: PendingRecheckRequest) => void;
  onPreviewImage: (url: string, caption: string) => void;
  onNotify: (title: string, body: string) => void;
}

const APP_PRESETS = ['Antigravity', 'Cursor', 'Claude', 'Terminal', 'Google Chrome', 'VS Code'];

function statusDotClass(status: WindowEntry['status']): string {
  switch (status) {
    case 'waiting_for_input':
      return 'bg-amber-500 animate-pulse';
    case 'error':
      return 'bg-rose-500';
    case 'working':
      return 'bg-emerald-500 animate-pulse';
    case 'unknown':
      return 'bg-slate-300 dark:bg-slate-600';
    default:
      return 'bg-slate-400 dark:bg-slate-500';
  }
}

function windowIcon(win: WindowEntry) {
  if (win.agentKind === 'terminal') {
    return <Terminal className="w-[18px] h-[18px] text-slate-700 dark:text-slate-300" />;
  }
  const lower = win.app.toLowerCase();
  if (lower.includes('chrome') || lower.includes('safari') || lower.includes('arc') || lower.includes('firefox')) {
    return <Globe className="w-[18px] h-[18px] text-slate-700 dark:text-slate-300" />;
  }
  if (win.isAgentApp) {
    return <Bot className="w-[18px] h-[18px] text-slate-800 dark:text-slate-200" />;
  }
  return <AppWindow className="w-[18px] h-[18px] text-slate-600 dark:text-slate-400" />;
}

function sortPriority(w: WindowEntry): number {
  if (w.status === 'error') return 0;
  if (w.status === 'waiting_for_input' || w.needsAttention) return 1;
  if (w.status === 'working') return 2;
  if (w.isAgentApp) return 3;
  if (w.focused) return 4;
  return 5;
}

const GlanceWindowRow = React.memo<{
  win: WindowEntry;
  boundTask: AgentTask | null;
  onSelectWindow: (win: WindowEntry) => void;
}>(({ win, boundTask, onSelectWindow }) => {
  const isError = win.status === 'error';
  const isWaiting = win.status === 'waiting_for_input' || win.needsAttention;
  const subtitleContext = win.projectName || (win.title && win.title !== win.app ? win.title : null);

  let statusLine = win.oneLineStatus || '';
  if (!statusLine && boundTask) {
    statusLine = `${boundTask.shortId} · ${boundTask.title} · ${boundTask.progress}%`;
  } else if (!statusLine) {
    statusLine =
      win.status === 'working'
        ? 'Working'
        : win.status === 'waiting_for_input'
          ? 'Waiting for your reply'
          : win.status === 'error'
            ? 'Needs attention'
            : win.status === 'unknown'
              ? 'On another Space'
              : 'Idle';
  }

  return (
    <button
      type="button"
      onClick={() => onSelectWindow(win)}
      className="w-full min-h-[64px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b] transition"
    >
      <div className="relative w-10 h-10 rounded-xl bg-[#f5f6f8] dark:bg-[#181c26] flex items-center justify-center shrink-0">
        {windowIcon(win)}
        <span
          className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full ring-2 ring-white dark:ring-[#12151c] ${statusDotClass(win.status)}`}
        />
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <div className="min-w-0 truncate text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">
            {win.app}
            {subtitleContext && (
              <span className="font-normal text-slate-500 dark:text-[#687182]"> · {subtitleContext}</span>
            )}
          </div>
          <span className="text-[12px] text-slate-400 dark:text-[#687182] tabular-nums shrink-0">
            {relativeTime(win.lastChangedAt)}
          </span>
        </div>
        <div
          className={`text-[13px] mt-0.5 truncate leading-snug ${
            isError
              ? 'text-rose-600 dark:text-rose-400 font-medium'
              : isWaiting
                ? 'text-amber-700 dark:text-amber-400 font-medium'
                : 'text-slate-600 dark:text-[#9ba3b4]'
          }`}
        >
          {statusLine}
        </div>
        {boundTask && (
          <div
            data-glance-task={boundTask.shortId}
            data-glance-task-status={boundTask.status}
            data-glance-task-progress={boundTask.progress}
            className="mt-1 flex items-center gap-1.5 text-[12px] tabular-nums min-w-0"
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                boundTask.isChecking
                  ? 'bg-emerald-500 live-pulse-dot'
                  : boundTask.status === 'completed'
                    ? 'bg-emerald-500'
                    : boundTask.status === 'waiting_user' || boundTask.status === 'blocked'
                      ? 'bg-amber-500'
                      : 'bg-emerald-500'
              }`}
            />
            <span className="font-semibold text-emerald-700 dark:text-emerald-400 shrink-0">
              {boundTask.shortId} · {boundTask.status === 'completed' ? 'Done' : boundTask.isChecking ? 'Checking…' : `${boundTask.progress}%`}
            </span>
            <span className="text-slate-500 dark:text-[#9ba3b4] truncate">
              {boundTask.lastSummary || boundTask.title}
            </span>
          </div>
        )}
      </div>

      <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
    </button>
  );
});

export const GlanceView: React.FC<Props> = React.memo(({
  windows,
  confirmations,
  tasks,
  snapshotLoaded,
  control,
  onSelectWindow,
  onOpenLiveView,
  onSelectTask,
  onTaskUpdated,
  onRefresh,
  refreshing,
  onResolveConfirmation,
  onRecheckPending,
  onNotify,
}) => {
  const router = useRouter();
  const route = useAppRoute();
  const showBackground = route.page.kind === 'now' ? route.page.showBackground : false;
  const showOpenSheet = route.sheet?.kind === 'open-app';
  const promptTaskId = route.sheet?.kind === 'prompt-actions' ? route.sheet.promptTaskId ?? null : null;
  const promptActionTask = useMemo(
    () => (promptTaskId ? tasks.find((t) => t.id === promptTaskId) ?? null : null),
    [promptTaskId, tasks],
  );
  const [appName, setAppName] = useState('Antigravity');
  const [folderPath, setFolderPath] = useState('');
  const [openError, setOpenError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [peekThumbUrl, setPeekThumbUrl] = useState<string | null>(null);

  // Clean up stale prompt-actions deep link if the task no longer exists after snapshot loads
  useEffect(() => {
    if (snapshotLoaded && promptTaskId && !promptActionTask) {
      router.closeSheet({ replace: true });
    }
  }, [snapshotLoaded, promptTaskId, promptActionTask, router]);

  const pendingConfirmations = useMemo(
    () => confirmations.filter((c) => c.status === 'pending'),
    [confirmations],
  );

  const activeTasks = useMemo(
    () =>
      tasks.filter(
        (t) => t.status !== 'completed' && t.status !== 'failed' && t.status !== 'stale',
      ),
    [tasks],
  );

  const attentionTasks = useMemo(
    () => activeTasks.filter((t) => t.status === 'waiting_user' || t.status === 'blocked'),
    [activeTasks],
  );

  const taskByWindowId = useMemo(() => {
    const map = new Map<string, AgentTask>();
    for (const w of windows) {
      const match = findManagedTaskForWindow(tasks, w);
      if (match) map.set(w.id, match);
    }
    return map;
  }, [tasks, windows]);

  const sortedWindows = useMemo(() => {
    return [...windows].sort((a, b) => {
      const pa = sortPriority(a);
      const pb = sortPriority(b);
      if (pa !== pb) return pa - pb;
      if (a.focused !== b.focused) return a.focused ? -1 : 1;
      return a.app.localeCompare(b.app) || a.id.localeCompare(b.id);
    });
  }, [windows]);

  const { primaryWindows, backgroundWindows } = useMemo(() => {
    const primary: WindowEntry[] = [];
    const background: WindowEntry[] = [];
    for (const w of sortedWindows) {
      const isUrgent = w.needsAttention || w.status === 'waiting_for_input' || w.status === 'error';
      if (isUrgent || w.status === 'working' || w.isAgentApp || w.focused) {
        primary.push(w);
      } else {
        background.push(w);
      }
    }
    if (primary.length === 0 && background.length > 0) {
      return { primaryWindows: background, backgroundWindows: [] };
    }
    return { primaryWindows: primary, backgroundWindows: background };
  }, [sortedWindows]);

  const focusedWindow = useMemo(
    () => windows.find((w) => w.focused) ?? primaryWindows[0] ?? windows[0] ?? null,
    [windows, primaryWindows],
  );

  const isPaused = Boolean(control && control.state !== 'active');

  // Lightweight live preview thumbnail for the currently focused Mac window
  useEffect(() => {
    if (!focusedWindow || isPaused || focusedWindow.onCurrentSpace === false || focusedWindow.minimized) {
      setPeekThumbUrl(null);
      return;
    }
    let cancelled = false;
    void api
      .screenshotWindow(focusedWindow.id)
      .then((shot) => {
        if (!cancelled && shot?.url) setPeekThumbUrl(shot.url);
      })
      .catch(() => {
        if (!cancelled) setPeekThumbUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [focusedWindow?.id, isPaused]);

  const workingCount = useMemo(
    () => windows.filter((w) => w.status === 'working').length,
    [windows],
  );

  const totalNeedsYou = pendingConfirmations.length + attentionTasks.length;

  const pendingRecheckKey = useMemo(() => {
    const confIds = pendingConfirmations.map((c) => c.id).join(',');
    const taskIds = attentionTasks.map((t) => t.id).join(',');
    const winIds = windows
      .filter((w) => w.needsAttention || w.status === 'waiting_for_input' || w.status === 'error')
      .map((w) => w.id)
      .join(',');
    return `${confIds}|${taskIds}|${winIds}`;
  }, [pendingConfirmations, attentionTasks, windows]);

  useEffect(() => {
    if (!onRecheckPending || pendingRecheckKey === '||') return;
    onRecheckPending({ scope: 'all' });
  }, [onRecheckPending, pendingRecheckKey]);

  const handleQuickAnswerTask = async (task: AgentTask, optId: string, label: string) => {
    setBusyTaskId(task.id);
    try {
      const updated = await api.answerTaskQuestion(task.id, {
        selectedOptionIds: [optId],
        runImmediately: true,
      });
      onTaskUpdated(updated);
      onNotify('Decision Applied', `Selected "${label}" for ${task.shortId}`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not send decision');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleOpenApp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!appName.trim()) return;
    setOpening(true);
    setOpenError(null);
    try {
      await api.openApp(appName.trim(), folderPath.trim() || undefined);
      router.closeSheet();
      setFolderPath('');
      onNotify('App Launched', `Opened ${appName.trim()} on your Mac`);
      onRefresh();
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : 'Failed to open app');
    } finally {
      setOpening(false);
    }
  };

  const renderWindowRow = (win: WindowEntry) => (
    <GlanceWindowRow
      key={win.id}
      win={win}
      boundTask={taskByWindowId.get(win.id) ?? null}
      onSelectWindow={onSelectWindow}
    />
  );

  return (
    <div className="flex-1 min-h-0 scroll-y-touch px-4 pt-2 pb-6 space-y-5">
      {/* Unified Needs You Inbox */}
      {totalNeedsYou > 0 ? (
        <section aria-label="Needs your attention" className="space-y-2">
          <div className="px-1 flex items-center justify-between">
            <span className="text-[13px] font-semibold text-amber-700 dark:text-amber-400">
              Needs You · {totalNeedsYou}
            </span>
          </div>

          <div className="rounded-[18px] bg-amber-50/90 border border-amber-300/80 dark:bg-amber-500/[0.09] dark:border-amber-500/28 divide-y divide-amber-200/80 dark:divide-amber-500/20 overflow-hidden">
            {pendingConfirmations.map((c) => (
              <div key={c.id} className="p-4 space-y-3">
                <div className="space-y-1">
                  <div className="text-[12px] font-semibold text-amber-700 dark:text-amber-400">
                    Approval Required
                  </div>
                  <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa] leading-snug">
                    {c.title}
                  </div>
                  {c.commandOrTarget && (
                    <div className="mt-1.5 rounded-xl bg-white/80 dark:bg-black/30 px-3 py-2 text-[12.5px] font-mono text-slate-800 dark:text-slate-200 break-all">
                      {c.commandOrTarget}
                    </div>
                  )}
                  {c.riskReasons.length > 0 && (
                    <div className="text-[12px] text-amber-800/90 dark:text-amber-300/85 pt-0.5 leading-snug">
                      {c.riskReasons.join(' · ')}
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => onResolveConfirmation(c.id, false)}
                    className="h-11 rounded-xl bg-white border border-slate-200/90 active:bg-slate-100 text-slate-800 dark:bg-[#181c26] dark:border-white/[0.08] dark:active:bg-[#222836] dark:text-slate-100 font-semibold text-[14px] flex items-center justify-center gap-1.5 transition active:scale-[0.98]"
                  >
                    <X className="w-4 h-4" />
                    <span>Deny</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onResolveConfirmation(c.id, true)}
                    className="h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[14px] flex items-center justify-center gap-1.5 transition active:scale-[0.98]"
                  >
                    <Check className="w-4 h-4" />
                    <span>Approve</span>
                  </button>
                </div>
              </div>
            ))}

            {attentionTasks.map((t) => {
              const q = t.pendingQuestion && !t.pendingQuestion.answered ? t.pendingQuestion : null;
              const quickOpts = q && !q.multiSelect && q.options.length <= 2 ? q.options : null;
              const staleAge = formatStalePromptAge(q?.askedAt ?? t.updatedAt);

              return (
                <div key={t.id} className="p-4 space-y-2.5">
                  <div className="flex items-start justify-between gap-1">
                    <button
                      type="button"
                      onClick={() => onSelectTask(t)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex items-center gap-1.5 flex-wrap text-[12px] font-semibold text-amber-700 dark:text-amber-400">
                        <span>
                          {t.status === 'blocked' ? 'Blocked' : 'Decision'}
                          {t.windowApp ? ` · ${t.windowApp}` : ''}
                        </span>
                        {staleAge && (
                          <span className="font-medium text-amber-800/75 dark:text-amber-300/75">
                            · {staleAge}
                          </span>
                        )}
                      </div>
                      <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa] leading-snug mt-0.5">
                        {q ? q.question : t.title}
                      </div>
                      {t.staleNote && (
                        <div className="text-[12.5px] text-amber-800 dark:text-amber-300/90 mt-0.5 leading-snug">
                          {t.staleNote}
                        </div>
                      )}
                      {!q && t.currentBlocker && (
                        <div className="text-[13px] text-slate-700 dark:text-[#9ba3b4] mt-0.5 line-clamp-2">
                          {t.currentBlocker}
                        </div>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => router.openSheet({ kind: 'prompt-actions', promptTaskId: t.id })}
                      aria-label={`Prompt actions for ${t.title}`}
                      className="w-11 h-11 -mr-2 -mt-2 rounded-xl flex items-center justify-center text-amber-800/75 active:bg-amber-200/60 dark:text-amber-300/80 dark:active:bg-amber-500/20 shrink-0 transition"
                    >
                      <MoreHorizontal className="w-4 h-4" />
                    </button>
                  </div>

                  {!quickOpts && (
                    <button
                      type="button"
                      onClick={() => onSelectTask(t)}
                      className="min-h-[44px] w-full rounded-xl bg-white border border-amber-200/90 active:bg-amber-100/50 text-amber-900 dark:bg-[#181c26] dark:border-amber-500/25 dark:text-amber-200 font-semibold text-[13.5px] flex items-center justify-center gap-1 transition"
                    >
                      <span>Open Thread to Reply</span>
                      <ChevronRight className="w-4 h-4" />
                    </button>
                  )}

                  {quickOpts && (
                    <div className="grid grid-cols-2 gap-2 pt-0.5">
                      {quickOpts.map((opt, idx) => (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={busyTaskId === t.id}
                          onClick={() => void handleQuickAnswerTask(t, opt.id, opt.label)}
                          className={`min-h-[44px] px-3 py-2 rounded-xl font-semibold text-[13.5px] leading-snug transition active:scale-[0.98] disabled:opacity-50 ${
                            idx === 0 || opt.recommended
                              ? 'bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950'
                              : 'bg-white border border-slate-200/90 active:bg-slate-100 text-slate-800 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-slate-100'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      ) : windows.length > 0 ? (
        <div className="rounded-2xl bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] px-4 py-3 flex items-center gap-2.5 text-[13.5px] text-slate-600 dark:text-[#9ba3b4]">
          <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <span>
            {workingCount > 0
              ? `All quiet · ${workingCount} ${workingCount === 1 ? 'agent' : 'agents'} working`
              : activeTasks.length > 0
                ? `All quiet · ${activeTasks.length} ${activeTasks.length === 1 ? 'task' : 'tasks'} running`
                : 'All quiet on your Mac'}
          </span>
        </div>
      ) : null}

      {/* On Your Mac — Instant Live Screen Peek */}
      {focusedWindow && (
        <section aria-label="On your Mac" className="space-y-2">
          <div className="px-1 flex items-center justify-between">
            <span className="text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">On Your Mac</span>
            <button
              type="button"
              onClick={() => onOpenLiveView(focusedWindow)}
              className="min-h-[44px] -my-2 px-1 text-[13px] font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-0.5 active:opacity-70"
            >
              <span>Live View</span>
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => onSelectWindow(focusedWindow)}
            className="w-full rounded-[18px] bg-white border border-slate-200/70 active:bg-slate-50 dark:bg-[#12151c] dark:border-white/[0.07] dark:active:bg-[#181c26] p-3 flex items-center gap-3 text-left transition active:scale-[0.985]"
          >
            <div className="w-[92px] h-[60px] rounded-xl bg-slate-900 border border-slate-200/60 dark:border-white/[0.09] overflow-hidden shrink-0 flex items-center justify-center">
              {peekThumbUrl ? (
                <img
                  src={peekThumbUrl}
                  alt={`${focusedWindow.app} preview`}
                  className="w-full h-full object-cover object-top"
                />
              ) : (
                <Monitor className="w-5 h-5 text-slate-500" />
              )}
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                <span className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
                  {focusedWindow.app}
                </span>
                <span className="text-[12px] text-slate-400 dark:text-[#687182] shrink-0">· Focused</span>
              </div>
              <div className="text-[13px] text-slate-600 dark:text-[#9ba3b4] truncate mt-0.5">
                {focusedWindow.projectName || focusedWindow.title || 'Desktop window'}
              </div>
              <div className="text-[12px] text-slate-400 dark:text-[#687182] mt-1">
                Tap to inspect or reply
              </div>
            </div>

            <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
          </button>
        </section>
      )}

      {/* Active Windows Grouped Surface */}
      <section aria-label="Windows" className="space-y-2">
        <div className="px-1 flex items-center justify-between gap-2">
          <span className="text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
            Active Windows{primaryWindows.length > 0 ? ` · ${primaryWindows.length}` : ''}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              aria-label="Refresh windows"
              className="w-11 h-11 -my-2 rounded-xl flex items-center justify-center text-slate-500 active:bg-slate-200/70 dark:text-[#9ba3b4] dark:active:bg-white/[0.06] disabled:opacity-50"
            >
              <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin text-emerald-500' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => router.openSheet({ kind: 'open-app' })}
              className="min-h-[44px] -my-2 pl-2 pr-1 text-[13px] font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-1 active:opacity-70"
            >
              <Plus className="w-4 h-4" />
              <span>Open</span>
            </button>
          </div>
        </div>

        {windows.length === 0 ? (
          <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] px-5 py-10 text-center space-y-3">
            <div className="w-12 h-12 rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] text-slate-400 mx-auto flex items-center justify-center">
              <AppWindow className="w-6 h-6" />
            </div>
            <div className="text-[15px] font-semibold text-slate-900 dark:text-white">
              No open windows detected
            </div>
            <p className="text-[13px] text-slate-500 dark:text-[#9ba3b4] max-w-[250px] mx-auto leading-relaxed">
              Tap Refresh to scan your Mac or launch an app to start working.
            </p>
            <button
              type="button"
              onClick={() => router.openSheet({ kind: 'open-app' })}
              className="h-11 px-5 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 text-[14px] font-semibold"
            >
              Open an App
            </button>
          </div>
        ) : (
          <>
            <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
              {primaryWindows.map(renderWindowRow)}
            </div>

            {backgroundWindows.length > 0 && (
              <div className="pt-1 space-y-2">
                <button
                  type="button"
                  onClick={() =>
                    router.updatePageMinor((page) =>
                      page.kind === 'now' ? { ...page, showBackground: !page.showBackground } : page,
                    )
                  }
                  className="w-full min-h-[44px] px-2 flex items-center justify-between text-[13px] text-slate-500 dark:text-[#687182] active:opacity-70"
                >
                  <span className="truncate">
                    {backgroundWindows.length} background {backgroundWindows.length === 1 ? 'app' : 'apps'} (
                    {backgroundWindows
                      .slice(0, 3)
                      .map((w) => w.app)
                      .join(', ')}
                    {backgroundWindows.length > 3 ? '…' : ''})
                  </span>
                  <span className="flex items-center gap-0.5 font-medium shrink-0 ml-2">
                    <span>{showBackground ? 'Hide' : 'Show'}</span>
                    {showBackground ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                  </span>
                </button>

                {showBackground && (
                  <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
                    {backgroundWindows.map(renderWindowRow)}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </section>

      {/* Open App Bottom Sheet */}
      <BottomSheet
        open={showOpenSheet}
        onClose={() => {
          router.closeSheet();
          setOpenError(null);
        }}
        title="Open App or Project"
        subtitle="Launch an application on your Mac"
      >
        <form onSubmit={handleOpenApp} className="space-y-4">
          <div>
            <div className="text-[13px] font-medium text-slate-600 dark:text-[#9ba3b4] mb-2">Quick Pick</div>
            <div className="flex flex-wrap gap-2">
              {APP_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setAppName(preset)}
                  className={`min-h-[44px] px-3.5 rounded-xl text-[13.5px] font-medium border transition ${
                    appName === preset
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                      : 'bg-[#f5f6f8] border-slate-200/80 text-slate-700 active:bg-slate-200 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-[13px] font-medium text-slate-700 dark:text-slate-300 mb-1.5">App Name</label>
            <input
              type="text"
              value={appName}
              onChange={(e) => setAppName(e.target.value)}
              placeholder="Antigravity, Cursor, Terminal…"
              className="w-full h-12 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500"
              required
            />
          </div>

          <div>
            <label className="block text-[13px] font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Project Folder <span className="text-slate-400 font-normal">(Optional)</span>
            </label>
            <input
              type="text"
              value={folderPath}
              onChange={(e) => setFolderPath(e.target.value)}
              placeholder="~/code/my-project"
              autoCapitalize="none"
              autoCorrect="off"
              className="w-full h-12 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500"
            />
          </div>

          {openError && (
            <div className="rounded-xl bg-rose-50 border border-rose-200 text-rose-800 dark:bg-rose-500/12 dark:border-rose-500/30 dark:text-rose-200 px-3.5 py-2.5 text-[13px]">
              {openError}
            </div>
          )}

          <button
            type="submit"
            disabled={opening || !appName.trim()}
            className="w-full h-12 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-[0.98] font-semibold text-[15px] disabled:opacity-50 transition"
          >
            {opening ? 'Opening…' : 'Open on Mac'}
          </button>
        </form>
      </BottomSheet>

      <TaskPromptActionsSheet
        task={promptActionTask}
        onClose={() => router.closeSheet()}
        onTaskUpdated={onTaskUpdated}
        onNotify={onNotify}
      />
    </div>
  );
});
GlanceView.displayName = 'GlanceView';
