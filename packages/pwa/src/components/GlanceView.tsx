import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  AppWindow,
  Bot,
  Camera,
  Check,
  ChevronRight,
  Folder,
  FolderPlus,
  GitBranch,
  Globe,
  Layers,
  ListChecks,
  Loader2,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import { api, relativeTime } from '../api';
import type { AgentTask, ConfirmationRequest, WindowEntry } from '../types';
import { BottomSheet } from './BottomSheet';

interface Props {
  windows: WindowEntry[];
  confirmations: ConfirmationRequest[];
  tasks: AgentTask[];
  onSelectWindow: (win: WindowEntry) => void;
  onOpenTasks: () => void;
  onSelectTask: (task: AgentTask) => void;
  onRefresh: () => void;
  refreshing: boolean;
  onResolveConfirmation: (id: string, approve: boolean) => void;
  onPreviewImage: (url: string, caption: string) => void;
  onNotify: (title: string, body: string) => void;
}

type FilterKey = 'all' | 'attention' | 'agents' | 'other';

const APP_PRESETS = ['Antigravity', 'Cursor', 'Claude', 'Terminal', 'Google Chrome', 'VS Code'];

function statusMeta(status: WindowEntry['status']) {
  switch (status) {
    case 'waiting_for_input':
      return {
        dot: 'bg-amber-500 dark:bg-amber-400 animate-pulse',
        badge: 'bg-amber-100/90 text-amber-900 border-amber-300 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/35',
        rail: 'bg-amber-500 dark:bg-amber-400',
        label: 'Waiting',
      };
    case 'error':
      return {
        dot: 'bg-rose-500',
        badge: 'bg-rose-100/90 text-rose-800 border-rose-300 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/35',
        rail: 'bg-rose-500',
        label: 'Error',
      };
    case 'working':
      return {
        dot: 'bg-emerald-500 dark:bg-emerald-400 animate-pulse',
        badge: 'bg-emerald-50 text-emerald-800 border-emerald-300 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/35',
        rail: 'bg-emerald-500 dark:bg-emerald-400',
        label: 'Working',
      };
    default:
      return {
        dot: 'bg-slate-400 dark:bg-slate-500',
        badge: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-white/[0.05] dark:text-slate-400 dark:border-white/[0.09]',
        rail: 'bg-transparent',
        label: 'Idle',
      };
  }
}

function windowIcon(win: WindowEntry) {
  if (win.agentKind === 'terminal') {
    return <Terminal className="w-5 h-5 text-sky-600 dark:text-sky-400" />;
  }
  if (win.app.toLowerCase().includes('chrome') || win.app.toLowerCase().includes('safari') || win.app.toLowerCase().includes('arc')) {
    return <Globe className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />;
  }
  if (win.isAgentApp) {
    return <Bot className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />;
  }
  return <AppWindow className="w-5 h-5 text-slate-500 dark:text-slate-400" />;
}

function sortPriority(w: WindowEntry): number {
  if (w.status === 'error') return 0;
  if (w.status === 'waiting_for_input' || w.needsAttention) return 1;
  if (w.status === 'working') return 2;
  if (w.isAgentApp) return 3;
  return 4;
}

export const GlanceView: React.FC<Props> = ({
  windows,
  confirmations,
  tasks,
  onSelectWindow,
  onOpenTasks,
  onSelectTask,
  onRefresh,
  refreshing,
  onResolveConfirmation,
  onPreviewImage,
  onNotify,
}) => {
  const [filter, setFilter] = useState<FilterKey>('all');
  const [showOpenSheet, setShowOpenSheet] = useState(false);
  const [appName, setAppName] = useState('Antigravity');
  const [folderPath, setFolderPath] = useState('');
  const [openError, setOpenError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [capturingShot, setCapturingShot] = useState(false);

  const pendingConfirmations = confirmations.filter((c) => c.status === 'pending');
  const activeTasks = useMemo(
    () => tasks.filter((t) => t.status !== 'completed' && t.status !== 'failed'),
    [tasks],
  );
  const attentionTasks = useMemo(
    () => activeTasks.filter((t) => t.status === 'waiting_user' || t.status === 'blocked'),
    [activeTasks],
  );
  const tasksByWindowId = useMemo(() => {
    const map = new Map<string, AgentTask[]>();
    for (const t of activeTasks) {
      if (!t.windowId) continue;
      const list = map.get(t.windowId) ?? [];
      list.push(t);
      map.set(t.windowId, list);
    }
    return map;
  }, [activeTasks]);

  const sortedWindows = useMemo(() => {
    return [...windows].sort((a, b) => {
      const pa = sortPriority(a);
      const pb = sortPriority(b);
      if (pa !== pb) return pa - pb;
      if (a.focused !== b.focused) return a.focused ? -1 : 1;
      return a.app.localeCompare(b.app) || a.id.localeCompare(b.id);
    });
  }, [windows]);

  const counts = useMemo(() => {
    const attention = sortedWindows.filter(
      (w) => w.needsAttention || w.status === 'waiting_for_input' || w.status === 'error',
    ).length;
    const agents = sortedWindows.filter((w) => w.isAgentApp).length;
    const other = sortedWindows.length - agents;
    return { all: sortedWindows.length, attention, agents, other };
  }, [sortedWindows]);

  const visibleWindows = useMemo(() => {
    switch (filter) {
      case 'attention':
        return sortedWindows.filter(
          (w) => w.needsAttention || w.status === 'waiting_for_input' || w.status === 'error',
        );
      case 'agents':
        return sortedWindows.filter((w) => w.isAgentApp);
      case 'other':
        return sortedWindows.filter((w) => !w.isAgentApp);
      default:
        return sortedWindows;
    }
  }, [sortedWindows, filter]);

  const handleFullScreenshot = async () => {
    if (capturingShot) return;
    setCapturingShot(true);
    try {
      const shot = await api.screenshotWindow('fullscreen');
      if (shot?.url) {
        onPreviewImage(shot.url, 'Full Desktop Screenshot');
      }
    } catch (err) {
      onNotify('Screenshot failed', err instanceof Error ? err.message : 'Could not capture desktop');
    } finally {
      setCapturingShot(false);
    }
  };

  const handleOpenApp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!appName.trim()) return;
    setOpening(true);
    setOpenError(null);
    try {
      await api.openApp(appName.trim(), folderPath.trim() || undefined);
      setShowOpenSheet(false);
      setFolderPath('');
      onNotify('App launched', `Opened ${appName.trim()} on host`);
      onRefresh();
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : 'Failed to open app');
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 scroll-y-touch px-4 pt-3.5 pb-6 space-y-4">
      {/* Pending Approvals */}
      {pendingConfirmations.length > 0 && (
        <section className="space-y-2.5" aria-label="Pending approvals">
          <div className="text-[12px] font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-400">
            Action Required · {pendingConfirmations.length}
          </div>
          {pendingConfirmations.map((c) => (
            <div
              key={c.id}
              className="rounded-2xl bg-amber-50 border border-amber-300 shadow-xs dark:bg-amber-950/35 dark:border-amber-500/40 dark:shadow-none p-4 space-y-3"
            >
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-xl bg-amber-100 border border-amber-300 dark:bg-amber-500/15 dark:border-amber-500/30 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[15px] font-semibold text-amber-950 dark:text-amber-100 leading-snug">{c.title}</div>
                  <div className="mt-1.5 rounded-xl bg-white/90 border border-amber-200 text-slate-900 dark:bg-black/40 dark:border-white/[0.08] dark:text-slate-200 px-3 py-2 text-[13px] font-mono break-all">
                    {c.commandOrTarget}
                  </div>
                  {c.riskReasons.length > 0 && (
                    <div className="text-[12px] text-amber-800 dark:text-amber-300/90 mt-1.5 leading-snug">
                      {c.riskReasons.join(' · ')}
                    </div>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => onResolveConfirmation(c.id, false)}
                  className="h-11 rounded-xl bg-white border border-slate-300 active:bg-slate-100 text-slate-800 dark:bg-white/[0.08] dark:border-transparent dark:active:bg-white/[0.14] dark:text-slate-100 font-semibold text-[14px] flex items-center justify-center gap-1.5 transition"
                >
                  <X className="w-4 h-4" /> Deny
                </button>
                <button
                  type="button"
                  onClick={() => onResolveConfirmation(c.id, true)}
                  className="h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[14px] flex items-center justify-center gap-1.5 transition"
                >
                  <Check className="w-4 h-4" /> Approve
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Autonomous Objectives Strip */}
      {activeTasks.length > 0 && (
        <button
          type="button"
          onClick={() => (attentionTasks[0] ? onSelectTask(attentionTasks[0]) : onOpenTasks())}
          className={`w-full min-h-[56px] rounded-2xl border px-3.5 py-2.5 text-left flex items-center justify-between gap-3 transition active:scale-[0.985] ${
            attentionTasks.length > 0
              ? 'bg-amber-50/90 border-amber-300 dark:bg-amber-950/30 dark:border-amber-500/40'
              : 'bg-emerald-50/70 border-emerald-200/90 dark:bg-emerald-500/10 dark:border-emerald-500/25'
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                attentionTasks.length > 0
                  ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300'
                  : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
              }`}
            >
              <ListChecks className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-slate-950 dark:text-white truncate">
                {attentionTasks.length > 0
                  ? `${attentionTasks.length} task ${attentionTasks.length === 1 ? 'needs' : 'need'} your input`
                  : `${activeTasks.length} autonomous ${activeTasks.length === 1 ? 'task' : 'tasks'} driving`}
              </div>
              <div className="text-[12px] text-slate-600 dark:text-slate-400 truncate">
                {(attentionTasks[0] ?? activeTasks[0]).shortId}: {(attentionTasks[0] ?? activeTasks[0]).title} ·{' '}
                {(attentionTasks[0] ?? activeTasks[0]).progress}%
              </div>
            </div>
          </div>
          <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
        </button>
      )}

      {/* Header & Primary Actions */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[20px] font-bold tracking-tight text-slate-950 dark:text-white">Glance</h2>
          <p className="text-[13px] text-slate-600 dark:text-slate-400">
            {counts.attention > 0 ? (
              <span className="text-amber-700 dark:text-amber-300 font-medium">{counts.attention} waiting on you</span>
            ) : (
              <span>{counts.all} open {counts.all === 1 ? 'window' : 'windows'}</span>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void handleFullScreenshot()}
            disabled={capturingShot}
            aria-label="Full desktop screenshot"
            className="w-11 h-11 rounded-xl bg-white border border-slate-200/90 active:bg-slate-100 text-slate-700 shadow-xs dark:bg-[#121721] dark:border-white/[0.08] dark:active:bg-[#1c2331] dark:text-slate-200 dark:shadow-none flex items-center justify-center transition disabled:opacity-50"
          >
            {capturingShot ? <Loader2 className="w-5 h-5 animate-spin text-emerald-600 dark:text-emerald-400" /> : <Camera className="w-5 h-5" />}
          </button>

          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label="Refresh windows"
            className="w-11 h-11 rounded-xl bg-white border border-slate-200/90 active:bg-slate-100 text-slate-700 shadow-xs dark:bg-[#121721] dark:border-white/[0.08] dark:active:bg-[#1c2331] dark:text-slate-200 dark:shadow-none flex items-center justify-center transition disabled:opacity-50"
          >
            <RefreshCw className={`w-5 h-5 ${refreshing ? 'animate-spin text-emerald-600 dark:text-emerald-400' : ''}`} />
          </button>

          <button
            type="button"
            onClick={() => setShowOpenSheet(true)}
            className="h-11 px-3.5 rounded-xl bg-emerald-50 border border-emerald-400/80 active:bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:border-emerald-500/35 dark:active:bg-emerald-500/25 dark:text-emerald-300 text-[14px] font-semibold flex items-center gap-1.5 transition"
          >
            <FolderPlus className="w-4 h-4" />
            <span>Open</span>
          </button>
        </div>
      </div>

      {/* Mobile Filter Pills */}
      {windows.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar -mx-4 px-4">
          {(
            [
              { id: 'all' as FilterKey, label: 'All', count: counts.all },
              { id: 'attention' as FilterKey, label: 'Needs You', count: counts.attention },
              { id: 'agents' as FilterKey, label: 'Agents', count: counts.agents },
              { id: 'other' as FilterKey, label: 'Other', count: counts.other },
            ] as const
          ).map((chip) => {
            const active = filter === chip.id;
            const highlightAttention = chip.id === 'attention' && chip.count > 0;
            return (
              <button
                key={chip.id}
                type="button"
                onClick={() => setFilter(chip.id)}
                className={`min-h-[44px] px-3.5 rounded-full text-[13px] font-medium shrink-0 border flex items-center gap-1.5 transition active:scale-95 ${
                  active
                    ? highlightAttention
                      ? 'bg-amber-100 border-amber-400 text-amber-900 dark:bg-amber-500/20 dark:border-amber-500/50 dark:text-amber-200'
                      : 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/20 dark:border-emerald-500/45 dark:text-emerald-200'
                    : 'bg-white border-slate-200/90 text-slate-600 active:bg-slate-100 dark:bg-[#0f131a] dark:border-white/[0.08] dark:text-slate-400 dark:active:bg-[#161b24]'
                }`}
              >
                <span>{chip.label}</span>
                <span
                  className={`text-[12px] tabular-nums ${
                    active ? 'opacity-90' : highlightAttention ? 'text-amber-700 dark:text-amber-400 font-semibold' : 'text-slate-500'
                  }`}
                >
                  {chip.count}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Window List */}
      {visibleWindows.length === 0 ? (
        <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.07] dark:shadow-none px-5 py-10 text-center space-y-3">
          <div className="w-12 h-12 rounded-2xl bg-slate-100 border border-slate-200/90 text-slate-500 dark:bg-white/[0.04] dark:border-white/[0.07] dark:text-slate-400 mx-auto flex items-center justify-center">
            <AppWindow className="w-6 h-6" />
          </div>
          <div className="text-[15px] font-medium text-slate-900 dark:text-slate-200">
            {windows.length === 0 ? 'No open windows detected' : 'No windows match this filter'}
          </div>
          <p className="text-[13px] text-slate-600 dark:text-slate-400 max-w-[260px] mx-auto leading-relaxed">
            {windows.length === 0
              ? 'Tap Refresh to scan your desktop or Open to launch an app.'
              : 'Switch back to All to see every running window on your machine.'}
          </p>
          {filter !== 'all' ? (
            <button
              type="button"
              onClick={() => setFilter('all')}
              className="h-11 px-5 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-900 dark:bg-white/[0.08] dark:active:bg-white/[0.14] dark:text-white text-[14px] font-medium"
            >
              Show All Windows
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setShowOpenSheet(true)}
              className="h-11 px-5 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 text-[14px] font-semibold"
            >
              Open an App
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-2.5">
          {visibleWindows.map((win) => {
            const st = statusMeta(win.status);
            const urgent = win.needsAttention || win.status === 'waiting_for_input' || win.status === 'error';
            const boundTasks = tasksByWindowId.get(win.id) ?? [];
            return (
              <button
                key={win.id}
                type="button"
                onClick={() => onSelectWindow(win)}
                className={`relative w-full text-left rounded-2xl p-3.5 pl-4 border shadow-[0_1px_2px_rgba(15,23,42,0.04)] dark:shadow-none transition active:scale-[0.985] overflow-hidden ${
                  win.status === 'error'
                    ? 'bg-rose-50/90 border-rose-300 active:bg-rose-100/80 dark:bg-rose-950/20 dark:border-rose-500/35 dark:active:bg-rose-950/35'
                    : urgent
                      ? 'bg-amber-50/90 border-amber-300 active:bg-amber-100/80 dark:bg-amber-950/20 dark:border-amber-500/35 dark:active:bg-amber-950/35'
                      : 'bg-white border-slate-200/90 active:bg-slate-50 dark:bg-[#0f131a] dark:border-white/[0.08] dark:active:bg-[#161b24]'
                }`}
              >
                {/* Status rail */}
                <span className={`absolute left-0 top-3 bottom-3 w-1 rounded-r-full ${st.rail}`} />

                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 rounded-xl bg-slate-100 border border-slate-200/80 dark:bg-[#161b24] dark:border-white/[0.07] flex items-center justify-center shrink-0 mt-0.5">
                    {windowIcon(win)}
                  </div>

                  <div className="min-w-0 flex-1">
                    {/* Top row: App + Status + Time */}
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[15px] font-semibold text-slate-950 dark:text-white truncate">{win.app}</span>
                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[12px] font-medium border ${st.badge}`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${st.dot}`} />
                          {st.label}
                        </span>
                        <span className="text-[12px] text-slate-500 tabular-nums">
                          {relativeTime(win.lastChangedAt)}
                        </span>
                      </div>
                    </div>

                    {/* Second row: Window/project title (full width, never squished!) */}
                    {win.title && win.title !== win.app && (
                      <div className="text-[13px] text-slate-700 dark:text-slate-300 font-medium truncate mt-0.5">
                        {win.title}
                      </div>
                    )}

                    {/* Project, Git Branch, Focused, Bound Tasks & Desktop Space Context Chips */}
                    {(win.focused || win.projectName || win.gitBranch || win.onCurrentSpace === false || win.minimized || boundTasks.length > 0) && (
                      <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                        {win.focused && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-emerald-50 border border-emerald-300/80 text-emerald-800 dark:bg-emerald-500/15 dark:border-emerald-500/35 dark:text-emerald-300 text-[12px] font-semibold shrink-0">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                            <span>Focused</span>
                          </span>
                        )}
                        {boundTasks.length > 0 && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-emerald-50 border border-emerald-300/80 text-emerald-800 dark:bg-emerald-500/15 dark:border-emerald-500/35 dark:text-emerald-300 text-[12px] font-semibold shrink-0">
                            <ListChecks className="w-3 h-3 shrink-0" />
                            <span>
                              {boundTasks.length === 1
                                ? `#${boundTasks[0].shortId} · ${boundTasks[0].progress}%`
                                : `${boundTasks.length} tasks (${boundTasks.map((t) => `#${t.shortId}`).join(', ')})`}
                            </span>
                          </span>
                        )}
                        {win.projectName && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-100 border border-slate-200/90 text-slate-700 dark:bg-white/[0.05] dark:border-white/[0.08] dark:text-slate-300 text-[12px] max-w-[160px] truncate">
                            <Folder className="w-3 h-3 text-emerald-600 dark:text-emerald-400 shrink-0" />
                            <span className="truncate">{win.projectName}</span>
                          </span>
                        )}
                        {win.gitBranch && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-sky-50 border border-sky-300/80 text-sky-800 dark:bg-sky-500/10 dark:border-sky-500/25 dark:text-sky-300 text-[12px] max-w-[140px] truncate">
                            <GitBranch className="w-3 h-3 shrink-0" />
                            <span className="truncate">{win.gitBranch}</span>
                          </span>
                        )}
                        {(win.onCurrentSpace === false || win.minimized) && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-violet-50 border border-violet-300/80 text-violet-800 dark:bg-violet-500/10 dark:border-violet-500/25 dark:text-violet-300 text-[12px] shrink-0">
                            <Layers className="w-3 h-3 shrink-0" />
                            <span>{win.minimized ? 'Minimized' : 'Other Desktop'}</span>
                          </span>
                        )}
                      </div>
                    )}

                    {/* Third row: Status summary */}
                    {win.oneLineStatus && (
                      <p
                        className={`text-[13px] mt-1 leading-snug ${
                          urgent
                            ? 'line-clamp-2 text-slate-800 dark:text-slate-300'
                            : 'truncate text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        {win.oneLineStatus}
                      </p>
                    )}
                  </div>

                  <ChevronRight className="w-5 h-5 text-slate-400 dark:text-slate-600 shrink-0 self-center" />
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Open App Bottom Sheet */}
      <BottomSheet
        open={showOpenSheet}
        onClose={() => {
          setShowOpenSheet(false);
          setOpenError(null);
        }}
        title="Open App or Project"
        subtitle="Launch an application on your Mac"
      >
        <form onSubmit={handleOpenApp} className="space-y-4">
          <div>
            <div className="text-[12px] font-medium text-slate-600 dark:text-slate-400 mb-2">Quick pick</div>
            <div className="flex flex-wrap gap-2">
              {APP_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setAppName(preset)}
                  className={`h-9 px-3 rounded-xl text-[13px] font-medium border transition ${
                    appName === preset
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/20 dark:border-emerald-500/45 dark:text-emerald-200'
                      : 'bg-slate-100 border-slate-200 text-slate-700 active:bg-slate-200 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-300 dark:active:bg-[#1e2532]'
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
              className="w-full h-12 rounded-xl bg-slate-50 border border-slate-300 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#06080c] dark:border-white/[0.12] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500"
              required
            />
          </div>

          <div>
            <label className="block text-[13px] font-medium text-slate-700 dark:text-slate-300 mb-1.5">
              Project Folder <span className="text-slate-500 font-normal">(optional)</span>
            </label>
            <input
              type="text"
              value={folderPath}
              onChange={(e) => setFolderPath(e.target.value)}
              placeholder="~/code/my-project"
              autoCapitalize="none"
              autoCorrect="off"
              className="w-full h-12 rounded-xl bg-slate-50 border border-slate-300 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#06080c] dark:border-white/[0.12] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500"
            />
          </div>

          {openError && (
            <div className="rounded-xl bg-rose-50 border border-rose-300 text-rose-800 dark:bg-rose-500/15 dark:border-rose-500/30 dark:text-rose-200 px-3.5 py-2.5 text-[13px]">
              {openError}
            </div>
          )}

          <button
            type="submit"
            disabled={opening || !appName.trim()}
            className="w-full h-13 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-[0.98] font-semibold text-[16px] disabled:opacity-50 transition"
          >
            {opening ? 'Opening…' : 'Open on Host'}
          </button>
        </form>
      </BottomSheet>
    </div>
  );
};
