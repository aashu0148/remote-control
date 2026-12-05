import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Eye, LayoutGrid, ListChecks, MessageSquare, RefreshCw, SlidersHorizontal, WifiOff } from 'lucide-react';
import { api } from './api';
import { mergeControlStatus } from './controlSync';
import { AuthGate } from './components/AuthGate';
import { GeneralChat } from './components/GeneralChat';
import { GlanceView } from './components/GlanceView';
import { HostHeader } from './components/HostHeader';
import { ImageLightbox } from './components/ImageLightbox';
import { LiveView } from './components/LiveView';
import { SystemPanel, type SystemSubTab } from './components/SystemPanel';
import { TaskDetailView } from './components/TaskDetailView';
import { TasksView } from './components/TasksView';
import { Toast, type ToastData } from './components/Toast';
import { WindowDetail } from './components/WindowDetail';
import type {
  AgentTask,
  AuditEntry,
  AuthStatus,
  ChatMessage,
  ChatRunState,
  ConfirmationRequest,
  ControlStatus,
  HostHealth,
  ScheduleItem,
  WindowEntry,
} from './types';

type Tab = 'glance' | 'tasks' | 'chat' | 'live' | 'system';

export const App: React.FC = () => {
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [tab, setTab] = useState<Tab>('glance');
  const [systemSubTab, setSystemSubTab] = useState<SystemSubTab>('audit');
  const [selectedWindowId, setSelectedWindowId] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('window');
  });
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('task');
  });
  const [activeTaskContextId, setActiveTaskContextId] = useState<string | null>(null);
  const [liveWindow, setLiveWindow] = useState<WindowEntry | null>(null);

  const [screenBounds, setScreenBounds] = useState<{ width: number; height: number }>({ width: 1440, height: 900 });
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [control, setControl] = useState<ControlStatus | null>(null);
  const [health, setHealth] = useState<HostHealth | null>(null);
  const [windows, setWindows] = useState<WindowEntry[]>([]);
  const [confirmations, setConfirmations] = useState<ConfirmationRequest[]>([]);
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [messagesByChannel, setMessagesByChannel] = useState<Record<string, ChatMessage[]>>({});
  const [activeRunsByChannel, setActiveRunsByChannel] = useState<Record<string, ChatRunState>>({});
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [toast, setToast] = useState<ToastData | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; caption?: string } | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const lastWsMessageAtRef = useRef<number>(0);
  const toastSeqRef = useRef<number>(0);

  const applyControl = useCallback((next: ControlStatus) => {
    setControl((prev) => mergeControlStatus(prev, next));
  }, []);

  const syncControl = useCallback(async () => {
    try {
      const fresh = await api.getControl();
      applyControl(fresh);
    } catch {
      // Ignore transient network errors during background/foreground sync
    }
  }, [applyControl]);

  const showToast = useCallback((title: string, body: string) => {
    toastSeqRef.current += 1;
    setToast({ id: toastSeqRef.current, title, body });
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToast((prev) => (prev && prev.id === id ? null : prev));
  }, []);

  const checkAuth = useCallback(async () => {
    setAuthError(null);
    try {
      const st = await api.authStatus();
      setAuthStatus(st);
    } catch (err) {
      setAuthStatus(null);
      setAuthError(err instanceof Error ? err.message : 'Unable to reach Steward host');
    }
  }, []);

  useEffect(() => {
    void checkAuth();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => undefined);
    }
  }, [checkAuth]);

  const loadSnapshot = useCallback(async () => {
    const snap = await api.snapshot();
    applyControl(snap.control);
    setHealth(snap.health);
    setWindows(snap.windows);
    if (snap.screenBounds) setScreenBounds(snap.screenBounds);
    setConfirmations(snap.confirmations);
    if (Array.isArray(snap.tasks)) setTasks(snap.tasks);
    if (Array.isArray(snap.schedules)) setSchedules(snap.schedules);
    const generalChat = await api.getChat('general');
    setMessagesByChannel((prev) => ({ ...prev, general: generalChat.messages }));
    setActiveRunsByChannel((prev) => {
      const next = { ...prev };
      if (generalChat.activeRun && generalChat.activeRun.status === 'running') {
        next.general = generalChat.activeRun;
      } else {
        delete next.general;
      }
      return next;
    });
  }, [applyControl]);

  // Auto-reconnecting live WebSocket stream (M1) + mobile foreground/resume resync
  useEffect(() => {
    if (!authStatus?.authenticated) return;
    let disposed = false;
    let retryMs = 800;
    let timer: number | undefined;

    void loadSnapshot().catch(() => undefined);

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/events`);
      wsRef.current = ws;

      ws.onopen = () => {
        retryMs = 800;
        lastWsMessageAtRef.current = Date.now();
        setConnected(true);
        // Immediately resync control & chat history on every connect/reconnect so the phone
        // never shows stale read-only / humanActive state after lock screen or tunnel hiccups.
        void syncControl();
        void api
          .getChat('general')
          .then((r) => {
            setMessagesByChannel((prev) => ({ ...prev, general: r.messages }));
            setActiveRunsByChannel((prev) => {
              const next = { ...prev };
              if (r.activeRun && r.activeRun.status === 'running') {
                next.general = r.activeRun;
              } else {
                delete next.general;
              }
              return next;
            });
          })
          .catch(() => undefined);
      };

      ws.onmessage = (ev) => {
        lastWsMessageAtRef.current = Date.now();
        try {
          const msg = JSON.parse(ev.data as string) as { type: string; payload: unknown };
          switch (msg.type) {
            case 'snapshot': {
              const p = msg.payload as {
                control: ControlStatus;
                health: HostHealth;
                windows: WindowEntry[];
                confirmations: ConfirmationRequest[];
                activeRuns?: ChatRunState[];
                tasks?: AgentTask[];
                schedules?: ScheduleItem[];
              };
              applyControl(p.control);
              setHealth(p.health);
              setWindows(p.windows);
              setConfirmations(p.confirmations);
              if (Array.isArray(p.tasks)) setTasks(p.tasks);
              if (Array.isArray(p.schedules)) setSchedules(p.schedules);
              if (Array.isArray(p.activeRuns)) {
                const map: Record<string, ChatRunState> = {};
                for (const run of p.activeRuns) {
                  if (run.status === 'running') map[run.channel] = run;
                }
                setActiveRunsByChannel(map);
              }
              break;
            }
            case 'tasks':
              setTasks(msg.payload as AgentTask[]);
              break;
            case 'task_updated': {
              const updated = msg.payload as AgentTask;
              setTasks((prev) => {
                const idx = prev.findIndex((t) => t.id === updated.id);
                if (idx === -1) return [updated, ...prev];
                const next = [...prev];
                next[idx] = updated;
                return next;
              });
              break;
            }
            case 'schedules':
              setSchedules(msg.payload as ScheduleItem[]);
              break;
            case 'windows':
              setWindows(msg.payload as WindowEntry[]);
              break;
            case 'health':
              setHealth(msg.payload as HostHealth);
              break;
            case 'control':
              applyControl(msg.payload as ControlStatus);
              break;
            case 'chat_message': {
              const cm = msg.payload as ChatMessage;
              setMessagesByChannel((prev) => {
                const list = prev[cm.channel] ?? [];
                const idx = list.findIndex((m) => m.id === cm.id);
                if (idx !== -1) {
                  const next = [...list];
                  next[idx] = cm;
                  return { ...prev, [cm.channel]: next };
                }
                return { ...prev, [cm.channel]: [...list, cm] };
              });
              if (cm.role === 'steward') {
                setActiveRunsByChannel((prev) => {
                  if (!prev[cm.channel]) return prev;
                  const next = { ...prev };
                  delete next[cm.channel];
                  return next;
                });
              }
              break;
            }
            case 'chat_progress': {
              const run = msg.payload as ChatRunState;
              setActiveRunsByChannel((prev) => {
                if (run.status === 'running') {
                  return { ...prev, [run.channel]: run };
                }
                if (!prev[run.channel]) return prev;
                const next = { ...prev };
                delete next[run.channel];
                return next;
              });
              break;
            }
            case 'audit_entry': {
              const ae = msg.payload as AuditEntry;
              setAuditEntries((prev) => [ae, ...prev.slice(0, 149)]);
              break;
            }
            case 'confirmation': {
              const cf = msg.payload as ConfirmationRequest;
              setConfirmations((prev) => {
                const idx = prev.findIndex((c) => c.id === cf.id);
                if (idx === -1) return [cf, ...prev];
                const next = [...prev];
                next[idx] = cf;
                return next;
              });
              break;
            }
            case 'notification': {
              const n = msg.payload as { title: string; body: string };
              showToast(n.title, n.body);
              break;
            }
          }
        } catch {
          // ignore malformed WS frame
        }
      };

      ws.onclose = () => {
        setConnected(false);
        if (!disposed) {
          timer = window.setTimeout(connect, retryMs);
          retryMs = Math.min(8000, Math.round(retryMs * 1.6));
        }
      };
    };

    connect();

    // Resync control state whenever the mobile PWA returns from background/lock screen
    // or regains network, and force-reconnect stale/half-open mobile WebSockets.
    const handleForeground = () => {
      if (document.visibilityState === 'hidden') return;
      void syncControl();
      const ws = wsRef.current;
      const staleMs = Date.now() - lastWsMessageAtRef.current;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        if (timer) window.clearTimeout(timer);
        retryMs = 800;
        connect();
      } else if (ws.readyState === WebSocket.OPEN && lastWsMessageAtRef.current > 0 && staleMs > 25_000) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    };

    document.addEventListener('visibilitychange', handleForeground);
    window.addEventListener('focus', handleForeground);
    window.addEventListener('pageshow', handleForeground);
    window.addEventListener('online', handleForeground);

    return () => {
      disposed = true;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', handleForeground);
      window.removeEventListener('focus', handleForeground);
      window.removeEventListener('pageshow', handleForeground);
      window.removeEventListener('online', handleForeground);
      wsRef.current?.close();
    };
  }, [authStatus?.authenticated, applyControl, loadSnapshot, reconnectSeq, showToast, syncControl]);

  // Lightweight foreground fallback sync so the mobile UI can never stay stuck on a stale
  // read-only / humanActive state if a mobile WebSocket frame was missed over a tunnel.
  useEffect(() => {
    if (!authStatus?.authenticated) return;
    const intervalMs = !connected || control?.humanActive ? 4000 : 10000;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void syncControl();
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [authStatus?.authenticated, connected, control?.humanActive, syncControl]);

  const handleToggleControl = async () => {
    if (!control || toggling) return;
    setToggling(true);
    try {
      const next =
        control.state === 'active' && !control.humanActive
          ? await api.pause()
          : await api.resume();
      applyControl(next);
      showToast(
        next.state === 'active' ? 'Steward Active' : 'Steward Paused',
        next.state === 'active'
          ? 'Steward can act on your Mac again.'
          : 'Read-only mode enabled until you resume.',
      );
    } catch (err) {
      showToast('Control Error', err instanceof Error ? err.message : 'Could not switch state');
    } finally {
      setToggling(false);
    }
  };

  const handleResumeControl = async () => {
    if (toggling) return;
    setToggling(true);
    try {
      const next = await api.resume();
      applyControl(next);
      showToast('Steward Active', 'Steward has control again.');
    } catch (err) {
      showToast('Resume Failed', err instanceof Error ? err.message : 'Could not resume');
    } finally {
      setToggling(false);
    }
  };

  const handleRefreshWindows = async () => {
    setRefreshing(true);
    try {
      const res = await api.refreshWindows();
      setWindows(res.windows);
    } catch (err) {
      showToast('Refresh Failed', err instanceof Error ? err.message : 'Could not refresh windows');
    } finally {
      setRefreshing(false);
    }
  };

  const handleResolveConfirmation = async (id: string, approve: boolean) => {
    try {
      await api.resolveConfirmation(id, approve);
      showToast(approve ? 'Approved' : 'Denied', approve ? 'Action approved for Steward.' : 'Action denied.');
    } catch (err) {
      showToast('Error', err instanceof Error ? err.message : 'Could not resolve confirmation');
    }
  };

  const handleRefreshAudit = useCallback(async () => {
    try {
      const res = await api.getAudit(150);
      setAuditEntries(res.entries);
    } catch {
      // ignore transient error
    }
  }, []);

  // Connecting / Offline Boot State
  if (!authStatus) {
    return (
      <div className="h-[100dvh] w-full max-w-[430px] mx-auto bg-[#f4f6f9] dark:bg-[#06080c] flex flex-col items-center justify-center px-6 text-center gap-4">
        <div className="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-300/80 text-emerald-700 dark:bg-emerald-500/12 dark:border-emerald-500/25 dark:text-emerald-400 flex items-center justify-center">
          {authError ? (
            <WifiOff className="w-7 h-7 text-rose-600 dark:text-rose-400" />
          ) : (
            <svg viewBox="0 0 18 18" className="w-7 h-7 animate-pulse" fill="none" aria-hidden="true">
              <path d="M4.5 11.8 C7.5 13.8, 10.5 4.2, 13.5 6.2" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.25" strokeLinecap="round" />
              <path d="M3 5.8 C7.5 2.2, 10.5 15.8, 15 12.2" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" />
            </svg>
          )}
        </div>
        <div className="space-y-1">
          <div className="text-[16px] font-semibold text-slate-950 dark:text-white">
            {authError ? 'Cannot reach Steward host' : 'Connecting to Steward…'}
          </div>
          <div className="text-[13px] text-slate-600 dark:text-slate-400 max-w-[260px]">
            {authError ?? 'Checking your Mac connection'}
          </div>
        </div>
        {authError && (
          <button
            type="button"
            onClick={() => void checkAuth()}
            className="h-12 px-6 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[15px] flex items-center gap-2"
          >
            <RefreshCw className="w-4 h-4" />
            Try Again
          </button>
        )}
      </div>
    );
  }

  if (!authStatus.authenticated) {
    return <AuthGate authStatus={authStatus} onAuthenticated={() => void checkAuth()} />;
  }

  const selectedWindow = selectedWindowId ? windows.find((w) => w.id === selectedWindowId) ?? null : null;
  const selectedTask = selectedTaskId ? tasks.find((t) => t.id === selectedTaskId) ?? null : null;
  const activeTaskContext = activeTaskContextId ? tasks.find((t) => t.id === activeTaskContextId) ?? null : null;
  const attentionBadgeCount =
    confirmations.filter((c) => c.status === 'pending').length +
    windows.filter((w) => w.needsAttention || w.status === 'waiting_for_input' || w.status === 'error').length;
  const taskAttentionCount = tasks.filter((t) => t.status === 'waiting_user' || t.status === 'blocked').length;
  const anyTaskChecking = tasks.some((t) => t.isChecking);

  const openTaskDetail = (taskId: string) => {
    setSelectedWindowId(null);
    setSelectedTaskId(taskId);
    setTab('tasks');
  };

  const discussTaskInChat = (task: AgentTask) => {
    setSelectedTaskId(null);
    setSelectedWindowId(null);
    setActiveTaskContextId(task.id);
    setTab('chat');
  };

  const showBottomNav = !selectedWindow && !selectedTask && tab !== 'live';

  return (
    <div className="h-[100dvh] w-full max-w-[430px] mx-auto flex flex-col overflow-hidden bg-[#f4f6f9] dark:bg-[#06080c] relative">
      <HostHeader
        health={health}
        control={control}
        connected={connected}
        onToggleControl={() => void handleToggleControl()}
        onReconnect={() => setReconnectSeq((n) => n + 1)}
        onOpenHealth={() => {
          setSelectedWindowId(null);
          setSystemSubTab('guardian');
          setTab('system');
        }}
        toggling={toggling}
      />

      {/* Global Dismissible Toast */}
      {toast && <Toast key={toast.id} toast={toast} onDismiss={dismissToast} />}

      {/* Main Flex Viewport — exact remaining height, zero 100vh hacks */}
      <main className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {selectedWindow && tab !== 'live' ? (
          <WindowDetail
            windowEntry={selectedWindow}
            windows={windows}
            messages={messagesByChannel[`window:${selectedWindow.id}`] ?? []}
            control={control}
            onSelectWindow={(w) => {
              setSelectedWindowId(w.id);
              void api.getChat(`window:${w.id}`).then((r) =>
                setMessagesByChannel((prev) => ({ ...prev, [`window:${w.id}`]: r.messages })),
              );
            }}
            onResumeControl={() => void handleResumeControl()}
            onBack={() => setSelectedWindowId(null)}
            onOpenLiveView={(w) => {
              setLiveWindow(w);
              setTab('live');
            }}
            onClosed={() => {
              setSelectedWindowId(null);
              void handleRefreshWindows();
            }}
            onPreviewImage={(url, caption) => setLightbox({ url, caption })}
            onNotify={showToast}
          />
        ) : selectedTask && tab !== 'live' ? (
          <TaskDetailView
            task={selectedTask}
            allTasks={tasks}
            windows={windows}
            onBack={() => setSelectedTaskId(null)}
            onDiscussInChat={discussTaskInChat}
            onOpenWindow={(winId) => {
              setSelectedTaskId(null);
              setSelectedWindowId(winId);
              setTab('glance');
              void api.getChat(`window:${winId}`).then((r) =>
                setMessagesByChannel((prev) => ({ ...prev, [`window:${winId}`]: r.messages })),
              );
            }}
            onPreviewImage={(url, caption) => setLightbox({ url, caption })}
            onTaskChanged={(updated) =>
              setTasks((prev) => prev.map((t) => (t.id === updated.id ? updated : t)))
            }
            onTaskDeleted={(deletedId) => {
              setSelectedTaskId(null);
              if (activeTaskContextId === deletedId) setActiveTaskContextId(null);
              setTasks((prev) => prev.filter((t) => t.id !== deletedId));
            }}
            onNotify={showToast}
          />
        ) : tab === 'glance' ? (
          <GlanceView
            windows={windows}
            confirmations={confirmations}
            tasks={tasks}
            onSelectWindow={(w) => {
              setSelectedWindowId(w.id);
              void api.getChat(`window:${w.id}`).then((r) =>
                setMessagesByChannel((prev) => ({ ...prev, [`window:${w.id}`]: r.messages })),
              );
            }}
            onOpenTasks={() => setTab('tasks')}
            onSelectTask={(t) => openTaskDetail(t.id)}
            onRefresh={() => void handleRefreshWindows()}
            refreshing={refreshing}
            onResolveConfirmation={(id, approve) => void handleResolveConfirmation(id, approve)}
            onPreviewImage={(url, caption) => setLightbox({ url, caption })}
            onNotify={showToast}
          />
        ) : tab === 'tasks' ? (
          <TasksView
            tasks={tasks}
            schedules={schedules}
            windows={windows}
            onSelectTask={(t) => setSelectedTaskId(t.id)}
            onDiscussTask={discussTaskInChat}
            onTasksChanged={setTasks}
            onTaskUpdated={(updated) =>
              setTasks((prev) => {
                const idx = prev.findIndex((t) => t.id === updated.id);
                if (idx === -1) return [updated, ...prev];
                const next = [...prev];
                next[idx] = updated;
                return next;
              })
            }
            onSchedulesChanged={setSchedules}
            onNotify={showToast}
          />
        ) : tab === 'chat' ? (
          <GeneralChat
            messages={messagesByChannel.general ?? []}
            activeRun={activeRunsByChannel.general ?? null}
            connected={connected}
            confirmations={confirmations}
            control={control}
            tasks={tasks}
            activeTaskContext={activeTaskContext}
            onSelectTaskContext={(t) => setActiveTaskContextId(t?.id ?? null)}
            onOpenTask={openTaskDetail}
            onSyncChat={(messages, activeRun) => {
              setMessagesByChannel((prev) => ({ ...prev, general: messages }));
              setActiveRunsByChannel((prev) => {
                const next = { ...prev };
                if (activeRun && activeRun.status === 'running') {
                  next.general = activeRun;
                } else {
                  delete next.general;
                }
                return next;
              });
            }}
            onResumeControl={() => void handleResumeControl()}
            onResolveConfirmation={(id, approve) => void handleResolveConfirmation(id, approve)}
            onPreviewImage={(url, caption) => setLightbox({ url, caption })}
          />
        ) : tab === 'live' ? (
          <LiveView
            targetWindow={liveWindow ?? selectedWindow}
            windows={windows}
            onSelectWindow={(w) => setLiveWindow(w)}
            screenBounds={screenBounds}
            onBack={() => setTab('glance')}
          />
        ) : (
          <SystemPanel
            initialSubTab={systemSubTab}
            health={health}
            control={control}
            auditEntries={auditEntries}
            onRefreshAudit={() => void handleRefreshAudit()}
            onPreviewImage={(url, caption) => setLightbox({ url, caption })}
            onNotify={showToast}
            onLoggedOut={() => {
              setSelectedWindowId(null);
              setSelectedTaskId(null);
              void checkAuth();
            }}
          />
        )}
      </main>

      {/* Native Mobile Bottom Tab Bar (in flex flow, never overlaps content) */}
      {showBottomNav && (
        <nav
          aria-label="Primary navigation"
          className="shrink-0 safe-bottom bg-white/95 dark:bg-[#0b0f16]/95 backdrop-blur-xl border-t border-slate-200/90 dark:border-white/[0.08] grid grid-cols-5 px-1.5 pt-1.5"
        >
          {[
            { id: 'glance' as Tab, label: 'Glance', icon: LayoutGrid, badge: attentionBadgeCount, activeDot: false },
            { id: 'tasks' as Tab, label: 'Tasks', icon: ListChecks, badge: taskAttentionCount, activeDot: anyTaskChecking },
            { id: 'chat' as Tab, label: 'Chat', icon: MessageSquare, badge: 0, activeDot: Boolean(activeRunsByChannel.general) },
            { id: 'live' as Tab, label: 'Live', icon: Eye, badge: 0, activeDot: false },
            { id: 'system' as Tab, label: 'System', icon: SlidersHorizontal, badge: 0, activeDot: false },
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (item.id === 'live') {
                    setLiveWindow(windows.find((w) => w.isAgentApp) ?? windows[0] ?? null);
                  }
                  setTab(item.id);
                }}
                className={`min-h-[54px] py-1.5 flex flex-col items-center justify-center gap-1 rounded-2xl transition active:scale-95 ${
                  active ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                <div className="relative flex items-center justify-center">
                  <div
                    className={`px-3 py-1 rounded-full transition ${
                      active ? 'bg-emerald-500/14 dark:bg-emerald-500/15' : 'bg-transparent'
                    }`}
                  >
                    <Icon className="w-5 h-5" />
                  </div>
                  {item.badge > 0 && (
                    <span className="absolute -top-0.5 right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-amber-500 text-white dark:bg-amber-400 dark:text-slate-950 text-[11px] font-bold flex items-center justify-center tabular-nums">
                      {item.badge > 9 ? '9+' : item.badge}
                    </span>
                  )}
                  {item.badge === 0 && item.activeDot && (
                    <span className="absolute top-0.5 right-1.5 w-2.5 h-2.5 rounded-full bg-emerald-500 dark:bg-emerald-400 ring-2 ring-white dark:ring-[#0b0f16] animate-pulse" />
                  )}
                </div>
                <span className="text-[11px] font-semibold tracking-tight">{item.label}</span>
              </button>
            );
          })}
        </nav>
      )}

      {/* Full-Screen Zoomable Screenshot Lightbox */}
      <ImageLightbox
        src={lightbox?.url ?? null}
        caption={lightbox?.caption}
        onClose={() => setLightbox(null)}
      />
    </div>
  );
};
