import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Compass,
  Laptop,
  ListChecks,
  Loader2,
  MessageSquare,
  Radio,
  RefreshCw,
  WifiOff,
} from 'lucide-react';
import { api } from './api';
import { mergeControlStatus } from './controlSync';
import {
  type PrimaryTab,
  getActiveTabForPage,
  useAppRoute,
  useRouter,
} from './router';
import {
  applyTasksDelta,
  applyTaskUpdate,
  findManagedTaskForWindow,
  reconcileTasksSnapshot,
} from './taskSync';
import {
  chatMessagesAreEquivalent,
  confirmationsAreEquivalent,
  reconcileChatMessages,
  reconcileConfirmations,
  reconcileKeepAwake,
  reconcileLiveConfig,
  reconcileOverlays,
  reconcileQueuedItems,
  reconcileSchedules,
  reconcileScreenBounds,
  reconcileStt,
  reconcileTunnelLatency,
  reconcileWindows,
} from './stateSync';
import { AuthGate } from './components/AuthGate';
import { GeneralChat } from './components/GeneralChat';
import { GlanceView } from './components/GlanceView';
import { HostHeader, type LiveActivitySummary } from './components/HostHeader';
import { ImageLightbox } from './components/ImageLightbox';
import { LiveSpeedSheet } from './components/LiveSpeedSheet';
import { LiveView } from './components/LiveView';
import { SystemPanel, type HostDrilldown } from './components/SystemPanel';
import { TaskDetailView } from './components/TaskDetailView';
import { TasksView } from './components/TasksView';
import { Toast, type ToastData } from './components/Toast';
import { WindowDetail } from './components/WindowDetail';
import {
  DEFAULT_LIVE_CONFIG,
  type AgentTask,
  type AuditEntry,
  type AuthStatus,
  type ChatMessage,
  type ChatRunState,
  type ClientViewportContext,
  type ConfirmationRequest,
  type ControlStatus,
  type HostHealth,
  type KeepAwakeStatus,
  type LiveConfig,
  type OverlayAnnotation,
  type PendingRecheckRequest,
  type QueuedChatItem,
  type ScheduleItem,
  type SttStatus,
  type TaskDelta,
  type TunnelLatency,
  type WindowEntry,
} from './types';

type Tab = PrimaryTab;

const GENERAL_CHAT_START_KEY = 'steward.generalChat.afterMessageId';
const EMPTY_MESSAGES: ChatMessage[] = [];
const EMPTY_QUEUE: QueuedChatItem[] = [];

function reconcileChatQueuesMap(
  prev: Record<string, QueuedChatItem[]>,
  incoming: Record<string, QueuedChatItem[]>,
): Record<string, QueuedChatItem[]> {
  const prevKeys = Object.keys(prev);
  const incKeys = Object.keys(incoming);
  let changed = prevKeys.length !== incKeys.length;
  const next: Record<string, QueuedChatItem[]> = {};
  for (const key of incKeys) {
    const merged = reconcileQueuedItems(prev[key], incoming[key] ?? []);
    next[key] = merged;
    if (merged !== prev[key]) changed = true;
  }
  return changed ? next : prev;
}

function reconcileActiveRunsMap(
  prev: Record<string, ChatRunState>,
  incomingRuns: ChatRunState[],
): Record<string, ChatRunState> {
  const next: Record<string, ChatRunState> = {};
  for (const run of incomingRuns) {
    if (run.status === 'running') next[run.channel] = run;
  }
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) return next;
  for (const key of nextKeys) {
    const a = prev[key];
    const b = next[key];
    if (
      !a ||
      a.runId !== b.runId ||
      a.status !== b.status ||
      a.phase !== b.phase ||
      a.statusText !== b.statusText ||
      a.streamingMarkdown !== b.streamingMarkdown ||
      a.trace.length !== b.trace.length ||
      a.lastActivityAt !== b.lastActivityAt
    ) {
      return next;
    }
  }
  return prev;
}

export const App: React.FC = () => {
  const router = useRouter();
  const route = useAppRoute();
  const page = route.page;

  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  const [chatLoadedByChannel, setChatLoadedByChannel] = useState<Record<string, boolean>>({});

  const tab: Tab = getActiveTabForPage(page);
  const hostDrilldown: HostDrilldown = page.kind === 'host' ? page.drilldown : null;
  const selectedWindowId: string | null = page.kind === 'window' ? page.windowId : null;
  const selectedTaskId: string | null = page.kind === 'task' ? page.taskId : null;
  const activeTaskContextId: string | null = page.kind === 'chat' ? page.contextTaskId : null;
  // iOS can resize only the visual viewport when its keyboard opens.
  const shellRef = useRef<HTMLDivElement>(null);
  const conversationOpen = tab === 'chat' || tab === 'live';
  useEffect(() => {
    const viewport = window.visualViewport;
    const shell = shellRef.current;
    if (!viewport || !shell || !conversationOpen) return;
    const resize = () => {
      if (viewport.scale !== 1) return;
      shell.style.height = `${viewport.height}px`;
      shell.toggleAttribute('data-compact', viewport.height < 575);
    };
    resize();
    viewport.addEventListener('resize', resize);
    return () => {
      shell.style.removeProperty('height');
      shell.removeAttribute('data-compact');
      viewport.removeEventListener('resize', resize);
    };
  }, [conversationOpen, authStatus?.authenticated]);

  const liveViewOpen = page.kind === 'live';
  const liveWindowId: string | null = page.kind === 'live' ? page.windowId : null;

  const [screenBounds, setScreenBounds] = useState<{ width: number; height: number }>({ width: 1440, height: 900 });
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [control, setControl] = useState<ControlStatus | null>(null);
  const [keepAwake, setKeepAwake] = useState<KeepAwakeStatus | null>(null);
  const [tunnelLatency, setTunnelLatency] = useState<TunnelLatency | null>(null);
  const [stt, setStt] = useState<SttStatus | null>(null);
  const [health, setHealth] = useState<HostHealth | null>(null);
  const [windows, setWindows] = useState<WindowEntry[]>([]);
  const [confirmations, setConfirmations] = useState<ConfirmationRequest[]>([]);
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [messagesByChannel, setMessagesByChannel] = useState<Record<string, ChatMessage[]>>({});
  const [generalChatAfterId, setGeneralChatAfterId] = useState(() => {
    try {
      return localStorage.getItem(GENERAL_CHAT_START_KEY);
    } catch {
      return null;
    }
  });
  const generalMessages = useMemo(() => {
    const history = messagesByChannel.general ?? EMPTY_MESSAGES;
    const boundary = history.findIndex((message) => message.id === generalChatAfterId);
    // Once the last old message ages out of the host's history, every message is new.
    return boundary === -1 ? history : history.slice(boundary + 1);
  }, [messagesByChannel.general, generalChatAfterId]);
  const [activeRunsByChannel, setActiveRunsByChannel] = useState<Record<string, ChatRunState>>({});
  const [queuedByChannel, setQueuedByChannel] = useState<Record<string, QueuedChatItem[]>>({});
  const [overlays, setOverlays] = useState<OverlayAnnotation[]>([]);
  const [handsFreeMuted, setHandsFreeMuted] = useState(false);
  const [liveConfig, setLiveConfig] = useState<LiveConfig>(DEFAULT_LIVE_CONFIG);
  const liveConfigRef = useRef<LiveConfig>(DEFAULT_LIVE_CONFIG);
  liveConfigRef.current = liveConfig;
  const liveConfigSeqRef = useRef<number>(0);
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [toast, setToast] = useState<ToastData | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const viaTunnelRef = useRef<boolean>(false);
  const lastWsMessageAtRef = useRef<number>(0);
  const toastSeqRef = useRef<number>(0);
  const hasAnyPendingRef = useRef<boolean>(false);
  const selectedTaskIdRef = useRef<string | null>(selectedTaskId);
  selectedTaskIdRef.current = selectedTaskId;
  const controlRef = useRef<ControlStatus | null>(control);
  controlRef.current = control;
  const togglingRef = useRef<boolean>(toggling);
  togglingRef.current = toggling;
  const windowsRef = useRef<WindowEntry[]>(windows);
  windowsRef.current = windows;
  const pageRef = useRef(page);
  pageRef.current = page;
  const tabRef = useRef<Tab>(tab);
  tabRef.current = tab;
  const hasSheetRef = useRef<boolean>(Boolean(route.sheet));
  hasSheetRef.current = Boolean(route.sheet);
  const generalRawMessagesRef = useRef<ChatMessage[] | undefined>(messagesByChannel.general);
  generalRawMessagesRef.current = messagesByChannel.general;
  const lastViewedWindowIdRef = useRef<string | undefined>(undefined);
  const lastViewedTaskIdRef = useRef<string | undefined>(undefined);
  if (selectedWindowId) lastViewedWindowIdRef.current = selectedWindowId;
  if (liveWindowId) lastViewedWindowIdRef.current = liveWindowId;
  if (selectedTaskId) lastViewedTaskIdRef.current = selectedTaskId;

  const recheckPendingItems = useCallback((req: PendingRecheckRequest = {}) => {
    void api
      .recheckPending(req)
      .then((res) => {
        if (res.updatedTasks.length > 0) {
          setTasks((prev) => applyTasksDelta(prev, { updated: res.updatedTasks, deletedIds: [] }));
        }
        if (res.updatedConfirmations.length > 0) {
          setConfirmations((prev) => {
            const byId = new Map(res.updatedConfirmations.map((c) => [c.id, c]));
            return prev.map((c) => byId.get(c.id) ?? c);
          });
        }
        if (res.updatedMessages.length > 0) {
          setMessagesByChannel((prev) => {
            const next = { ...prev };
            for (const msg of res.updatedMessages) {
              const list = next[msg.channel];
              if (!list) continue;
              const idx = list.findIndex((m) => m.id === msg.id);
              if (idx !== -1) {
                const copy = [...list];
                copy[idx] = msg;
                next[msg.channel] = copy;
              }
            }
            return next;
          });
        }
      })
      .catch(() => undefined);
  }, []);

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

  const syncChannelState = useCallback(
    (channel: string, messages: ChatMessage[], activeRun: ChatRunState | null, queue?: QueuedChatItem[]) => {
      setMessagesByChannel((prev) => {
        const merged = reconcileChatMessages(prev[channel], messages);
        return merged === prev[channel] ? prev : { ...prev, [channel]: merged };
      });
      setChatLoadedByChannel((prev) => (prev[channel] ? prev : { ...prev, [channel]: true }));
      if (Array.isArray(queue)) {
        setQueuedByChannel((prev) => {
          const merged = reconcileQueuedItems(prev[channel], queue);
          return merged === prev[channel] ? prev : { ...prev, [channel]: merged };
        });
      }
      setActiveRunsByChannel((prev) => {
        if (activeRun && activeRun.status === 'running') {
          const existing = prev[channel];
          if (
            existing &&
            existing.runId === activeRun.runId &&
            existing.status === activeRun.status &&
            existing.phase === activeRun.phase &&
            existing.statusText === activeRun.statusText &&
            existing.streamingMarkdown === activeRun.streamingMarkdown &&
            existing.trace.length === activeRun.trace.length &&
            existing.lastActivityAt === activeRun.lastActivityAt
          ) {
            return prev;
          }
          return { ...prev, [channel]: activeRun };
        }
        if (!prev[channel]) return prev;
        const next = { ...prev };
        delete next[channel];
        return next;
      });
    },
    [],
  );

  const loadSnapshot = useCallback(async () => {
    const snap = await api.snapshot();
    applyControl(snap.control);
    if (snap.keepAwake) setKeepAwake((prev) => reconcileKeepAwake(prev, snap.keepAwake!));
    if (snap.stt) setStt((prev) => reconcileStt(prev, snap.stt!));
    setHealth(snap.health);
    setWindows((prev) => reconcileWindows(prev, snap.windows));
    if (snap.screenBounds) setScreenBounds((prev) => reconcileScreenBounds(prev, snap.screenBounds!));
    setConfirmations((prev) => reconcileConfirmations(prev, snap.confirmations));
    if (Array.isArray(snap.tasks)) setTasks((prev) => reconcileTasksSnapshot(prev, snap.tasks!));
    if (Array.isArray(snap.schedules)) setSchedules((prev) => reconcileSchedules(prev, snap.schedules!));
    if (snap.chatQueues) setQueuedByChannel((prev) => reconcileChatQueuesMap(prev, snap.chatQueues!));
    if (Array.isArray(snap.overlays)) setOverlays((prev) => reconcileOverlays(prev, snap.overlays!));
    if (snap.live) setLiveConfig((prev) => reconcileLiveConfig(prev, { ...DEFAULT_LIVE_CONFIG, ...snap.live }));
    setSnapshotLoaded(true);
    const generalChat = await api.getChat('general');
    syncChannelState('general', generalChat.messages, generalChat.activeRun ?? null, generalChat.queue);
  }, [applyControl, syncChannelState]);

  // Auto-reconnecting live WebSocket stream + mobile foreground/resume resync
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
        void syncControl();
        void api
          .getChat('general')
          .then((r) => {
            syncChannelState('general', r.messages, r.activeRun ?? null, r.queue);
          })
          .catch(() => undefined);
        const openTaskId = selectedTaskIdRef.current;
        if (openTaskId) {
          const ch = `task:${openTaskId}`;
          void api
            .getChat(ch)
            .then((r) => {
              syncChannelState(ch, r.messages, r.activeRun ?? null, r.queue);
            })
            .catch(() => undefined);
        }
      };

      ws.onmessage = (ev) => {
        lastWsMessageAtRef.current = Date.now();
        try {
          const msg = JSON.parse(ev.data as string) as { type: string; payload: unknown };
          switch (msg.type) {
            case 'snapshot': {
              const p = msg.payload as {
                control: ControlStatus;
                keepAwake?: KeepAwakeStatus;
                stt?: SttStatus;
                viaTunnel?: boolean;
                latency?: TunnelLatency;
                health: HostHealth;
                windows: WindowEntry[];
                confirmations: ConfirmationRequest[];
                activeRuns?: ChatRunState[];
                chatQueues?: Record<string, QueuedChatItem[]>;
                tasks?: AgentTask[];
                schedules?: ScheduleItem[];
                overlays?: OverlayAnnotation[];
                live?: LiveConfig;
              };
              applyControl(p.control);
              if (p.keepAwake) setKeepAwake((prev) => reconcileKeepAwake(prev, p.keepAwake!));
              if (p.stt) setStt((prev) => reconcileStt(prev, p.stt!));
              viaTunnelRef.current = Boolean(p.viaTunnel);
              if (!p.viaTunnel) {
                setTunnelLatency((prev) => reconcileTunnelLatency(prev, null));
              } else if (p.latency) {
                const nextLat = p.latency.active ? p.latency : null;
                setTunnelLatency((prev) => reconcileTunnelLatency(prev, nextLat));
              }
              setHealth(p.health);
              setWindows((prev) => reconcileWindows(prev, p.windows));
              setConfirmations((prev) => reconcileConfirmations(prev, p.confirmations));
              if (Array.isArray(p.tasks)) setTasks((prev) => reconcileTasksSnapshot(prev, p.tasks!));
              if (Array.isArray(p.schedules)) setSchedules((prev) => reconcileSchedules(prev, p.schedules!));
              if (p.chatQueues) setQueuedByChannel((prev) => reconcileChatQueuesMap(prev, p.chatQueues!));
              if (Array.isArray(p.overlays)) setOverlays((prev) => reconcileOverlays(prev, p.overlays!));
              if (p.live) setLiveConfig((prev) => reconcileLiveConfig(prev, { ...DEFAULT_LIVE_CONFIG, ...p.live }));
              setSnapshotLoaded(true);
              if (Array.isArray(p.activeRuns)) {
                setActiveRunsByChannel((prev) => reconcileActiveRunsMap(prev, p.activeRuns!));
              }
              break;
            }
            case 'ping': {
              const pingId = (msg.payload as { id?: string } | undefined)?.id;
              if (pingId && ws.readyState === WebSocket.OPEN) {
                const hidden = document.visibilityState === 'hidden';
                try {
                  ws.send(
                    JSON.stringify(
                      hidden ? { type: 'pong', id: pingId, hidden: true } : { type: 'pong', id: pingId },
                    ),
                  );
                } catch {
                  // ignore send failure on closing socket
                }
              }
              break;
            }
            case 'latency': {
              const lat = msg.payload as TunnelLatency;
              const nextLat = lat && lat.active ? lat : null;
              setTunnelLatency((prev) => reconcileTunnelLatency(prev, nextLat));
              break;
            }
            case 'tasks':
              setTasks((prev) => reconcileTasksSnapshot(prev, msg.payload as AgentTask[]));
              break;
            case 'task_updated': {
              const updated = msg.payload as AgentTask;
              setTasks((prev) => applyTaskUpdate(prev, updated));
              break;
            }
            case 'tasks_delta': {
              const delta = msg.payload as TaskDelta;
              setTasks((prev) => applyTasksDelta(prev, delta));
              break;
            }
            case 'schedules':
              setSchedules((prev) => reconcileSchedules(prev, msg.payload as ScheduleItem[]));
              break;
            case 'windows':
              setWindows((prev) => reconcileWindows(prev, msg.payload as WindowEntry[]));
              break;
            case 'health':
              setHealth(msg.payload as HostHealth);
              break;
            case 'control':
              applyControl(msg.payload as ControlStatus);
              break;
            case 'keep_awake':
              setKeepAwake((prev) => reconcileKeepAwake(prev, msg.payload as KeepAwakeStatus));
              break;
            case 'stt':
              setStt((prev) => reconcileStt(prev, msg.payload as SttStatus));
              break;
            case 'chat_message': {
              const cm = msg.payload as ChatMessage;
              setMessagesByChannel((prev) => {
                const list = prev[cm.channel] ?? EMPTY_MESSAGES;
                const idx = list.findIndex((m) => m.id === cm.id);
                if (idx !== -1) {
                  if (chatMessagesAreEquivalent(list[idx], cm)) return prev;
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
            case 'chat_queue': {
              const q = msg.payload as { channel: string; items: QueuedChatItem[] };
              setQueuedByChannel((prev) => {
                const merged = reconcileQueuedItems(prev[q.channel], q.items);
                return merged === prev[q.channel] ? prev : { ...prev, [q.channel]: merged };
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
                if (confirmationsAreEquivalent(prev[idx], cf)) return prev;
                const next = [...prev];
                next[idx] = cf;
                return next;
              });
              break;
            }
            case 'overlay_updated': {
              const items = msg.payload as OverlayAnnotation[];
              const safeItems = Array.isArray(items) ? items : [];
              setOverlays((prev) => reconcileOverlays(prev, safeItems));
              break;
            }
            case 'live_config': {
              const nextLive = msg.payload as LiveConfig;
              if (nextLive) {
                setLiveConfig((prev) => reconcileLiveConfig(prev, { ...prev, ...nextLive }));
              }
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
        viaTunnelRef.current = false;
        setConnected(false);
        setTunnelLatency(null);
        if (!disposed) {
          timer = window.setTimeout(connect, retryMs);
          retryMs = Math.min(8000, Math.round(retryMs * 1.6));
        }
      };
    };

    connect();

    const handleForeground = () => {
      if (document.visibilityState === 'hidden') return;
      void syncControl();
      if (hasAnyPendingRef.current) {
        recheckPendingItems({ scope: 'all' });
      }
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
      } else if (ws.readyState === WebSocket.OPEN && viaTunnelRef.current) {
        try {
          ws.send(JSON.stringify({ type: 'ping_request' }));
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
  }, [authStatus?.authenticated, applyControl, loadSnapshot, recheckPendingItems, reconnectSeq, showToast, syncChannelState, syncControl]);

  useEffect(() => {
    if (!authStatus?.authenticated) return;
    const intervalMs = !connected ? 4000 : 10000;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void syncControl();
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [authStatus?.authenticated, connected, syncControl]);

  const handleToggleControl = useCallback(() => {
    const current = controlRef.current;
    if (!current || togglingRef.current) return;
    togglingRef.current = true;
    setToggling(true);
    void (async () => {
      try {
        const next = current.state === 'active' ? await api.pause() : await api.resume();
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
        togglingRef.current = false;
        setToggling(false);
      }
    })();
  }, [applyControl, showToast]);

  const handleResumeControl = useCallback(() => {
    if (togglingRef.current) return;
    togglingRef.current = true;
    setToggling(true);
    void (async () => {
      try {
        const next = await api.resume();
        applyControl(next);
        showToast('Steward Active', 'Steward has control again.');
      } catch (err) {
        showToast('Resume Failed', err instanceof Error ? err.message : 'Could not resume');
      } finally {
        togglingRef.current = false;
        setToggling(false);
      }
    })();
  }, [applyControl, showToast]);

  const handleRefreshWindows = useCallback(() => {
    setRefreshing(true);
    void (async () => {
      try {
        const res = await api.refreshWindows();
        setWindows((prev) => reconcileWindows(prev, res.windows));
        if (hasAnyPendingRef.current) {
          recheckPendingItems({ scope: 'all', force: true });
        }
      } catch (err) {
        showToast('Refresh Failed', err instanceof Error ? err.message : 'Could not refresh windows');
      } finally {
        setRefreshing(false);
      }
    })();
  }, [recheckPendingItems, showToast]);

  const handleResolveConfirmation = useCallback(
    (id: string, approve: boolean) => {
      void (async () => {
        try {
          await api.resolveConfirmation(id, approve);
          showToast(approve ? 'Approved' : 'Denied', approve ? 'Action approved for Steward.' : 'Action denied.');
        } catch (err) {
          showToast('Error', err instanceof Error ? err.message : 'Could not resolve confirmation');
        }
      })();
    },
    [showToast],
  );

  const handleUpdateLiveConfig = useCallback(
    (patch: Partial<LiveConfig>) => {
      const seq = ++liveConfigSeqRef.current;
      const previous = liveConfigRef.current;
      const optimistic = { ...previous, ...patch };
      liveConfigRef.current = optimistic;
      setLiveConfig(optimistic);
      if (patch.annotationsEnabled === false) {
        setOverlays((prev) => (prev.length === 0 ? prev : []));
      }
      void (async () => {
        try {
          const updated = await api.updateLiveConfig(patch);
          if (seq === liveConfigSeqRef.current && updated?.live) {
            const merged = { ...DEFAULT_LIVE_CONFIG, ...updated.live };
            liveConfigRef.current = merged;
            setLiveConfig((prev) => reconcileLiveConfig(prev, merged));
          }
        } catch (err) {
          if (seq === liveConfigSeqRef.current) {
            liveConfigRef.current = previous;
            setLiveConfig(previous);
          }
          showToast('Settings Error', err instanceof Error ? err.message : 'Could not update speed settings');
        }
      })();
    },
    [showToast],
  );

  const openVoiceSetup = useCallback(() => {
    router.navigatePage({ kind: 'host', drilldown: 'voice', auditFilter: 'all', expandedMemory: null });
  }, [router]);

  const handleClearOverlays = useCallback(() => {
    setOverlays((prev) => (prev.length === 0 ? prev : []));
    void api.clearOverlays().catch(() => undefined);
  }, []);

  const handleResetGeneralSession = useCallback(() => {
    void (async () => {
      try {
        await api.resetChat('general', false);
      } catch (err) {
        showToast('Reset Failed', err instanceof Error ? err.message : 'Could not reset session');
        return;
      }
      const afterId = generalRawMessagesRef.current?.at(-1)?.id ?? '';
      setGeneralChatAfterId(afterId);
      try {
        localStorage.setItem(GENERAL_CHAT_START_KEY, afterId);
      } catch {
        // Keep the session boundary in memory when storage is unavailable.
      }
      if (tabRef.current !== 'chat') showToast('New session', 'Started a fresh chat.');
    })();
  }, [showToast]);

  const handleCompactGeneralSession = useCallback(() => {
    void (async () => {
      try {
        const res = await api.compactChat('general');
        showToast(
          'Session Compacted',
          res.compacted ? 'Compressed session history for faster turns.' : 'Session is already compact.',
        );
      } catch (err) {
        showToast('Compact Failed', err instanceof Error ? err.message : 'Could not compact session');
      }
    })();
  }, [showToast]);

  const handleRefreshAudit = useCallback(() => {
    void api
      .getAudit(150)
      .then((res) => setAuditEntries(res.entries))
      .catch(() => undefined);
  }, []);

  const handleTaskUpdated = useCallback((updated: AgentTask) => {
    setTasks((prev) => applyTaskUpdate(prev, updated));
  }, []);

  const loadChannelHistory = useCallback(
    (channel: string) => {
      void api
        .getChat(channel)
        .then((r) => {
          syncChannelState(channel, r.messages, r.activeRun ?? null, r.queue);
        })
        .catch(() => undefined);
    },
    [syncChannelState],
  );

  useEffect(() => {
    if (!authStatus?.authenticated || !selectedTaskId) return;
    loadChannelHistory(`task:${selectedTaskId}`);
  }, [authStatus?.authenticated, selectedTaskId, loadChannelHistory]);

  useEffect(() => {
    if (!authStatus?.authenticated || !selectedWindowId) return;
    const ch = `window:${selectedWindowId}`;
    void api
      .getChat(ch)
      .then((r) => {
        setMessagesByChannel((prev) => {
          const merged = reconcileChatMessages(prev[ch], r.messages);
          return merged === prev[ch] ? prev : { ...prev, [ch]: merged };
        });
        setChatLoadedByChannel((prev) => (prev[ch] ? prev : { ...prev, [ch]: true }));
      })
      .catch(() => undefined);
  }, [authStatus?.authenticated, selectedWindowId]);

  const selectedWindow = selectedWindowId ? windows.find((w) => w.id === selectedWindowId) ?? null : null;
  const selectedTask = selectedTaskId ? tasks.find((t) => t.id === selectedTaskId) ?? null : null;
  const activeTaskContext = activeTaskContextId ? tasks.find((t) => t.id === activeTaskContextId) ?? null : null;
  const liveWindow = liveWindowId ? windows.find((w) => w.id === liveWindowId) ?? null : null;

  // Clean up async deep-link targets that no longer exist once snapshot has loaded
  useEffect(() => {
    if (!authStatus?.authenticated || !snapshotLoaded) return;
    if (page.kind === 'live' && page.windowId && !liveWindow) {
      router.navigatePage({ ...page, windowId: null, modeOverride: null }, { replace: true });
      showToast('Window Closed', 'Showing full desktop live view instead.');
    } else if (page.kind === 'chat' && page.contextTaskId && !activeTaskContext) {
      router.updatePageMinor((p) => (p.kind === 'chat' ? { ...p, contextTaskId: null } : p));
    }
  }, [authStatus?.authenticated, snapshotLoaded, page, liveWindow, activeTaskContext, router, showToast]);

  // Clean up ephemeral blob lightbox param if page was reloaded
  useEffect(() => {
    if (route.lightbox?.url === 'local' && !router.getEphemeralLightboxUrl()) {
      router.closeLightbox({ replace: true });
    }
  }, [route.lightbox, router]);

  const lightboxSrc = route.lightbox
    ? route.lightbox.url === 'local'
      ? router.getEphemeralLightboxUrl()
      : route.lightbox.url
    : null;
  const managedWindowTask = useMemo(() => {
    if (!selectedWindow) return null;
    return findManagedTaskForWindow(tasks, selectedWindow);
  }, [tasks, selectedWindow]);

  const generalActiveRun = activeRunsByChannel.general ?? null;
  const activeTaskChatRun = useMemo(() => {
    for (const [ch, run] of Object.entries(activeRunsByChannel)) {
      if (ch.startsWith('task:') && run.status === 'running') {
        const tid = ch.slice(5);
        if (tid !== selectedTaskId) {
          return { taskId: tid, run };
        }
      }
    }
    return null;
  }, [activeRunsByChannel, selectedTaskId]);
  const checkingTask = useMemo(() => tasks.find((t) => t.isChecking) ?? null, [tasks]);

  const openTaskDetail = useCallback(
    (taskId: string) => {
      router.navigatePage({ kind: 'task', taskId, tab: 'thread' });
    },
    [router],
  );

  const handleSelectTaskObject = useCallback(
    (t: AgentTask) => {
      router.navigatePage({ kind: 'task', taskId: t.id, tab: 'thread' });
    },
    [router],
  );

  const handleSelectTaskFromGlance = useCallback(
    (t: AgentTask) => {
      openTaskDetail(t.id);
    },
    [openTaskDetail],
  );

  const discussTaskInChat = useCallback(
    (task: AgentTask) => {
      router.navigatePage({ kind: 'chat', contextTaskId: task.id });
    },
    [router],
  );

  const openWindowDetail = useCallback(
    (win: WindowEntry) => {
      router.navigatePage({ kind: 'window', windowId: win.id, vsCodePanel: 'auto' });
    },
    [router],
  );

  const openLiveView = useCallback(
    (win: WindowEntry | null) => {
      router.navigatePage({
        kind: 'live',
        windowId: win?.id ?? null,
        modeOverride: null,
        quality: 'auto',
        transport: 'adaptive',
      });
    },
    [router],
  );

  const openHostOverview = useCallback(() => {
    router.navigatePage({
      kind: 'host',
      drilldown: null,
      auditFilter: 'all',
      expandedMemory: null,
    });
  }, [router]);

  const handlePreviewImage = useCallback(
    (url: string, caption?: string) => {
      router.openLightbox(url, caption);
    },
    [router],
  );

  const handleCloseLightbox = useCallback(() => {
    router.closeLightbox();
  }, [router]);

  const handleCloseSheet = useCallback(() => {
    router.closeSheet();
  }, [router]);

  const handleReconnect = useCallback(() => {
    setReconnectSeq((n) => n + 1);
  }, []);

  const handleBackToNow = useCallback(() => {
    router.goBackFromDetail({ kind: 'now', showBackground: false });
  }, [router]);

  const handleBackToTasks = useCallback(() => {
    router.goBackFromDetail({ kind: 'tasks', segment: 'active' });
  }, [router]);

  const handleSelectLiveWindow = useCallback(
    (w: WindowEntry | null) => {
      const current = pageRef.current;
      if (current.kind === 'live') {
        router.navigatePage({
          ...current,
          windowId: w?.id ?? null,
          modeOverride: null,
        });
      }
    },
    [router],
  );

  const handleWindowClosed = useCallback(() => {
    router.goBackFromDetail({ kind: 'now', showBackground: false });
    handleRefreshWindows();
  }, [router, handleRefreshWindows]);

  const handleOpenWindowById = useCallback(
    (winId: string) => {
      router.navigatePage({ kind: 'window', windowId: winId, vsCodePanel: 'auto' });
    },
    [router],
  );

  const handleTaskDeletedFromDetail = useCallback(
    (deletedId: string) => {
      setTasks((prev) => prev.filter((t) => t.id !== deletedId));
      router.goBackFromDetail({ kind: 'tasks', segment: 'active' });
    },
    [router],
  );

  const handleTaskDeletedFromList = useCallback((id: string) => {
    setTasks((prev) => prev.filter((x) => x.id !== id));
  }, []);

  const handleSyncGeneralChat = useCallback(
    (messages: ChatMessage[], activeRun: ChatRunState | null, queue?: QueuedChatItem[]) => {
      syncChannelState('general', messages, activeRun, queue);
    },
    [syncChannelState],
  );

  const handleGeneralQueueChanged = useCallback((queue: QueuedChatItem[]) => {
    setQueuedByChannel((prev) => {
      const merged = reconcileQueuedItems(prev.general, queue);
      return merged === prev.general ? prev : { ...prev, general: merged };
    });
  }, []);

  const handleSyncTaskChat = useCallback(
    (messages: ChatMessage[], activeRun: ChatRunState | null, queue?: QueuedChatItem[]) => {
      const tid = selectedTaskIdRef.current;
      if (!tid) return;
      syncChannelState(`task:${tid}`, messages, activeRun, queue);
    },
    [syncChannelState],
  );

  const handleTaskQueueChanged = useCallback((queue: QueuedChatItem[]) => {
    const tid = selectedTaskIdRef.current;
    if (!tid) return;
    const ch = `task:${tid}`;
    setQueuedByChannel((prev) => {
      const merged = reconcileQueuedItems(prev[ch], queue);
      return merged === prev[ch] ? prev : { ...prev, [ch]: merged };
    });
  }, []);

  const handleSelectTaskContext = useCallback(
    (t: AgentTask | null) => {
      router.navigatePage(
        { kind: 'chat', contextTaskId: t?.id ?? null },
        { replace: !hasSheetRef.current },
      );
    },
    [router],
  );

  const handleFocusWindowById = useCallback(
    (windowId: string) => {
      const target = windowsRef.current.find((w) => w.id === windowId);
      if (target) {
        openWindowDetail(target);
      }
    },
    [openWindowDetail],
  );

  const handleToggleHandsFree = useCallback(() => {
    handleUpdateLiveConfig({ handsFreeVoice: !liveConfigRef.current.handsFreeVoice });
  }, [handleUpdateLiveConfig]);

  const handleChangeHostDrilldown = useCallback(
    (next: HostDrilldown) => {
      if (next === null) {
        router.goBackFromDetail({
          kind: 'host',
          drilldown: null,
          auditFilter: 'all',
          expandedMemory: null,
        });
      } else {
        router.navigatePage({
          kind: 'host',
          drilldown: next,
          auditFilter: 'all',
          expandedMemory: null,
        });
      }
    },
    [router],
  );

  const handleLoggedOut = useCallback(() => {
    setSnapshotLoaded(false);
    setChatLoadedByChannel({});
    router.resetTo({ kind: 'now', showBackground: false });
    void checkAuth();
  }, [router, checkAuth]);

  const chatClientContext = useMemo<ClientViewportContext>(
    () => ({
      // The host identifies Live by route + liveViewActive and expects the legacy tab enum.
      activeTab: tab === 'live' ? 'now' : tab,
      liveViewWindowId: liveWindowId ?? undefined,
      route: typeof window !== 'undefined' ? window.location.pathname + window.location.search : undefined,
      lastViewedWindowId: lastViewedWindowIdRef.current,
      lastViewedTaskId: activeTaskContextId ?? lastViewedTaskIdRef.current,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tab, page, activeTaskContextId, liveWindowId],
  );

  const liveActivity: LiveActivitySummary | null = useMemo(() => {
    if (generalActiveRun && tab !== 'chat') {
      return {
        title: generalActiveRun.statusText || 'Steward is working…',
        subtitle: 'Running in Chat',
        actionLabel: 'Watch',
        onPress: () => router.navigatePage({ kind: 'chat', contextTaskId: null }),
      };
    }
    if (activeTaskChatRun) {
      const target = tasks.find((t) => t.id === activeTaskChatRun.taskId);
      return {
        title: activeTaskChatRun.run.statusText || `Working on ${target?.title ?? 'task'}…`,
        subtitle: target ? `${target.title} · Task thread` : 'Running in task thread',
        actionLabel: 'Open',
        onPress: () => openTaskDetail(activeTaskChatRun.taskId),
      };
    }
    if (checkingTask && tab !== 'tasks') {
      return {
        title: `Checking ${checkingTask.title}`,
        subtitle: `${checkingTask.shortId} · ${checkingTask.progress}%${checkingTask.windowApp ? ` · ${checkingTask.windowApp}` : ''}`,
        actionLabel: 'View',
        onPress: () => openTaskDetail(checkingTask.id),
      };
    }
    return null;
  }, [generalActiveRun, activeTaskChatRun, checkingTask, tab, tasks, router, openTaskDetail]);

  // Connecting / Offline Boot State
  if (!authStatus) {
    return (
      <div className="h-[100dvh] w-full max-w-[430px] mx-auto bg-[#f5f6f8] dark:bg-[#090b0f] flex flex-col items-center justify-center px-6 text-center gap-4">
        <div className="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-700 dark:bg-emerald-500/12 dark:border-emerald-500/25 dark:text-emerald-400 flex items-center justify-center">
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
          <div className="text-[13px] text-slate-600 dark:text-[#9ba3b4] max-w-[260px]">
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

  const nowAttention =
    confirmations.filter((c) => c.status === 'pending').length +
    tasks.filter((t) => t.status === 'waiting_user' || t.status === 'blocked').length +
    windows.filter((w) => w.needsAttention || w.status === 'waiting_for_input' || w.status === 'error').length >
    0;

  const hasUnansweredGeneralPrompt = generalMessages.some(
    (m) => m.interactivePrompt && !m.interactivePrompt.answered,
  );
  hasAnyPendingRef.current = nowAttention || hasUnansweredGeneralPrompt;

  const taskAttention = tasks.some((t) => t.status === 'waiting_user' || t.status === 'blocked');
  const anyTaskChecking = Boolean(checkingTask);

  const isDetailScreen =
    liveViewOpen ||
    page.kind === 'window' ||
    page.kind === 'task' ||
    (page.kind === 'host' && hostDrilldown !== null);
  const showTopHeader = !isDetailScreen;
  const showBottomNav = page.kind !== 'window' && page.kind !== 'task';

  return (
    <div ref={shellRef} data-toast={toast ? true : undefined} className="group/shell relative mx-auto flex h-[100dvh] w-full max-w-[430px] flex-col overflow-hidden bg-[#f5f6f8] dark:bg-[#090b0f]">
      {showTopHeader && (
        <HostHeader
          health={health}
          control={control}
          keepAwake={keepAwake}
          tunnelLatency={tunnelLatency}
          connected={connected}
          onToggleControl={handleToggleControl}
          onReconnect={handleReconnect}
          onOpenHost={openHostOverview}
          toggling={toggling}
          liveActivity={liveActivity}
        />
      )}

      {/* Global Dismissible Toast */}
      {toast && <Toast key={toast.id} toast={toast} onDismiss={dismissToast} />}

      {/* Main Flex Viewport */}
      <main className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {liveViewOpen && (
          <LiveView
            targetWindow={liveWindow}
            windows={windows}
            onSelectWindow={handleSelectLiveWindow}
            screenBounds={screenBounds}
            overlays={overlays}
            onClearOverlays={handleClearOverlays}
            liveConfig={liveConfig}
            hostname={health?.hostname}
            running={generalActiveRun !== null}
            paused={Boolean(control && control.state !== 'active')}
            onNotify={showToast}
          />
        )}
        {page.kind === 'window' ? (
          selectedWindow ? (
            <WindowDetail
              windowEntry={selectedWindow}
              windows={windows}
              messages={messagesByChannel[`window:${selectedWindow.id}`] ?? EMPTY_MESSAGES}
              control={control}
              managedTask={managedWindowTask}
              onOpenTask={openTaskDetail}
              onSelectWindow={openWindowDetail}
              onResumeControl={handleResumeControl}
              onBack={handleBackToNow}
              onOpenLiveView={openLiveView}
              onClosed={handleWindowClosed}
              onPreviewImage={handlePreviewImage}
              onNotify={showToast}
              voiceEnabled={Boolean(stt?.active)}
            />
          ) : (
            <div className="flex-1 min-h-0 flex flex-col bg-[#f5f6f8] dark:bg-[#090b0f]">
              <header className="safe-top shrink-0 px-3 pb-2.5 bg-[#f5f6f8]/92 dark:bg-[#090b0f]/92 backdrop-blur-xl border-b border-slate-200/70 dark:border-white/[0.06] flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => router.goBackFromDetail({ kind: 'now', showBackground: false })}
                  aria-label="Back to Now"
                  className="w-11 h-11 -ml-1 rounded-xl active:bg-slate-200/70 dark:active:bg-white/[0.06] text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0"
                >
                  <ArrowLeft className="w-5 h-5" />
                </button>
                <h2 className="text-[16px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
                  {snapshotLoaded ? 'Window Not Open' : 'Loading Window…'}
                </h2>
              </header>
              <div className="flex-1 flex flex-col items-center justify-center px-6 text-center gap-4">
                {!snapshotLoaded ? (
                  <>
                    <Loader2 className="w-7 h-7 animate-spin text-emerald-600 dark:text-emerald-400" />
                    <div className="text-[14px] text-slate-500 dark:text-[#9ba3b4]">
                      Loading window details from your Mac…
                    </div>
                  </>
                ) : (
                  <>
                    <div className="w-12 h-12 rounded-2xl bg-white border border-slate-200/80 dark:bg-[#12151c] dark:border-white/[0.08] text-slate-500 dark:text-[#9ba3b4] flex items-center justify-center">
                      <AlertCircle className="w-6 h-6" />
                    </div>
                    <div className="space-y-1 max-w-[260px]">
                      <div className="text-[16px] font-semibold text-slate-950 dark:text-white">
                        Window no longer open
                      </div>
                      <p className="text-[13.5px] text-slate-500 dark:text-[#9ba3b4] leading-relaxed">
                        This window may have been closed or restarted on your Mac.
                      </p>
                    </div>
                    <div className="flex flex-col w-full max-w-[240px] gap-2">
                      <button
                        type="button"
                        onClick={() => router.navigatePage({ kind: 'now', showBackground: false }, { replace: true })}
                        className="h-12 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[15px]"
                      >
                        Back to Now
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRefreshWindows()}
                        disabled={refreshing}
                        className="h-11 rounded-2xl bg-white border border-slate-200/80 active:bg-slate-100 text-slate-800 dark:bg-[#12151c] dark:border-white/[0.08] dark:text-slate-200 font-medium text-[14px] flex items-center justify-center gap-2 disabled:opacity-50"
                      >
                        <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
                        <span>Refresh Windows</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )
        ) : page.kind === 'task' ? (
          selectedTask ? (
            <TaskDetailView
              task={selectedTask}
              allTasks={tasks}
              windows={windows}
              messages={messagesByChannel[`task:${selectedTask.id}`] ?? EMPTY_MESSAGES}
              chatLoaded={Boolean(chatLoadedByChannel[`task:${selectedTask.id}`])}
              activeRun={activeRunsByChannel[`task:${selectedTask.id}`] ?? null}
              queue={queuedByChannel[`task:${selectedTask.id}`] ?? EMPTY_QUEUE}
              connected={connected}
              control={control}
              confirmations={confirmations}
              onSyncChat={handleSyncTaskChat}
              onQueueChanged={handleTaskQueueChanged}
              onResumeControl={handleResumeControl}
              onResolveConfirmation={handleResolveConfirmation}
              onRecheckPending={recheckPendingItems}
              onBack={handleBackToTasks}
              onDiscussInChat={discussTaskInChat}
              onOpenWindow={handleOpenWindowById}
              onPreviewImage={handlePreviewImage}
              onTaskChanged={handleTaskUpdated}
              onTaskDeleted={handleTaskDeletedFromDetail}
              onNotify={showToast}
              voiceEnabled={Boolean(stt?.active)}
            />
          ) : (
            <div className="flex-1 min-h-0 flex flex-col bg-[#f5f6f8] dark:bg-[#090b0f]">
              <header className="safe-top shrink-0 px-3 pb-2.5 bg-[#f5f6f8]/92 dark:bg-[#090b0f]/92 backdrop-blur-xl border-b border-slate-200/70 dark:border-white/[0.06] flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => router.goBackFromDetail({ kind: 'tasks', segment: 'active' })}
                  aria-label="Back to Tasks"
                  className="w-11 h-11 -ml-1 rounded-xl active:bg-slate-200/70 dark:active:bg-white/[0.06] text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0"
                >
                  <ArrowLeft className="w-5 h-5" />
                </button>
                <h2 className="text-[16px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
                  {snapshotLoaded ? 'Task Not Found' : 'Loading Task…'}
                </h2>
              </header>
              <div className="flex-1 flex flex-col items-center justify-center px-6 text-center gap-4">
                {!snapshotLoaded ? (
                  <>
                    <Loader2 className="w-7 h-7 animate-spin text-emerald-600 dark:text-emerald-400" />
                    <div className="text-[14px] text-slate-500 dark:text-[#9ba3b4]">
                      Loading task thread and plan…
                    </div>
                  </>
                ) : (
                  <>
                    <div className="w-12 h-12 rounded-2xl bg-white border border-slate-200/80 dark:bg-[#12151c] dark:border-white/[0.08] text-slate-500 dark:text-[#9ba3b4] flex items-center justify-center">
                      <AlertCircle className="w-6 h-6" />
                    </div>
                    <div className="space-y-1 max-w-[260px]">
                      <div className="text-[16px] font-semibold text-slate-950 dark:text-white">
                        Task not found
                      </div>
                      <p className="text-[13.5px] text-slate-500 dark:text-[#9ba3b4] leading-relaxed">
                        This task may have been deleted or no longer exists on your Mac.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => router.navigatePage({ kind: 'tasks', segment: 'active' }, { replace: true })}
                      className="h-12 px-6 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[15px]"
                    >
                      Go to Tasks
                    </button>
                  </>
                )}
              </div>
            </div>
          )
        ) : tab === 'now' ? (
          <GlanceView
            windows={windows}
            confirmations={confirmations}
            tasks={tasks}
            snapshotLoaded={snapshotLoaded}
            control={control}
            onSelectWindow={openWindowDetail}
            onOpenLiveView={openLiveView}
            onSelectTask={handleSelectTaskFromGlance}
            onTaskUpdated={handleTaskUpdated}
            onRefresh={handleRefreshWindows}
            refreshing={refreshing}
            onResolveConfirmation={handleResolveConfirmation}
            onRecheckPending={recheckPendingItems}
            onPreviewImage={handlePreviewImage}
            onNotify={showToast}
          />
        ) : tab === 'tasks' ? (
          <TasksView
            tasks={tasks}
            schedules={schedules}
            windows={windows}
            snapshotLoaded={snapshotLoaded}
            onSelectTask={handleSelectTaskObject}
            onDiscussTask={discussTaskInChat}
            onTasksChanged={setTasks}
            onTaskUpdated={handleTaskUpdated}
            onTaskDeleted={handleTaskDeletedFromList}
            onSchedulesChanged={setSchedules}
            onRecheckPending={recheckPendingItems}
            onNotify={showToast}
          />
        ) : conversationOpen ? (
          <GeneralChat
            key={generalChatAfterId}
            messages={generalMessages}
            showStarters={generalChatAfterId === null}
            chatLoaded={Boolean(chatLoadedByChannel.general)}
            activeRun={generalActiveRun}
            queue={queuedByChannel.general ?? EMPTY_QUEUE}
            connected={connected}
            confirmations={confirmations}
            control={control}
            tasks={tasks}
            activeTaskContext={activeTaskContext}
            onSelectTaskContext={handleSelectTaskContext}
            onOpenTask={openTaskDetail}
            onFocusWindow={handleFocusWindowById}
            clientContext={chatClientContext}
            onSyncChat={handleSyncGeneralChat}
            onQueueChanged={handleGeneralQueueChanged}
            onResumeControl={handleResumeControl}
            onResolveConfirmation={handleResolveConfirmation}
            onRecheckPending={recheckPendingItems}
            onPreviewImage={handlePreviewImage}
            voiceEnabled={Boolean(stt?.active)}
            liveConfig={liveConfig}
            handsFreeMuted={handsFreeMuted}
            onHandsFreeMutedChange={setHandsFreeMuted}
            onOpenVoiceSetup={openVoiceSetup}
            onToggleHandsFree={handleToggleHandsFree}
            onResetSession={handleResetGeneralSession}
          />
        ) : (
          <SystemPanel
            drilldown={hostDrilldown}
            onChangeDrilldown={handleChangeHostDrilldown}
            health={health}
            control={control}
            keepAwake={keepAwake}
            tunnelLatency={tunnelLatency}
            stt={stt}
            onSttChanged={setStt}
            connected={connected}
            auditEntries={auditEntries}
            onRefreshAudit={handleRefreshAudit}
            onPreviewImage={handlePreviewImage}
            onNotify={showToast}
            onLoggedOut={handleLoggedOut}
          />
        )}
      </main>

      {showBottomNav && (
        <nav
          aria-label="Primary navigation"
          className="shrink-0 safe-bottom group-data-[compact]/shell:hidden bg-white/90 dark:bg-[#0b0d12]/90 backdrop-blur-xl border-t border-slate-200/70 dark:border-white/[0.06] grid grid-cols-5 px-2 pt-1"
        >
          {[
            { id: 'now' as Tab, label: 'Now', icon: Compass, amberDot: nowAttention, liveDot: false },
            { id: 'tasks' as Tab, label: 'Tasks', icon: ListChecks, amberDot: taskAttention, liveDot: anyTaskChecking },
            { id: 'live' as Tab, label: 'Live', icon: Radio, amberDot: false, liveDot: false },
            { id: 'chat' as Tab, label: 'Chat', icon: MessageSquare, amberDot: false, liveDot: Boolean(generalActiveRun) },
            {
              id: 'host' as Tab,
              label: 'Host',
              icon: Laptop,
              amberDot: Boolean(
                (health &&
                  (health.guardianLevel === 'warn' ||
                    health.guardianLevel === 'act' ||
                    health.guardianLevel === 'protect')) ||
                  keepAwake?.mode === 'safety_released',
              ),
              liveDot: false,
            },
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                aria-current={active ? 'page' : undefined}
                type="button"
                onClick={() => {
                  if (item.id === 'now') {
                    router.navigatePage({ kind: 'now', showBackground: false });
                  } else if (item.id === 'tasks') {
                    router.navigatePage({ kind: 'tasks', segment: 'active' });
                  } else if (item.id === 'live') {
                    if (!liveViewOpen) openLiveView(null);
                  } else if (item.id === 'chat') {
                    router.navigatePage({ kind: 'chat', contextTaskId: null });
                  } else {
                    openHostOverview();
                  }
                }}
                className={`relative flex min-h-[52px] flex-col items-center justify-center gap-1 rounded-2xl py-1.5 active:scale-95 ${
                  active
                    ? 'text-emerald-700 before:absolute before:-top-1 before:h-0.5 before:w-9 before:rounded-full before:bg-current dark:text-[#57e5b2]'
                    : 'text-slate-500 dark:text-[#a2a9b5]'
                }`}
              >
                <div className="relative flex items-center justify-center">
                  <Icon className={item.id === 'live' ? 'size-[25px] -my-0.5' : 'size-[21px]'} strokeWidth={active ? 2.2 : 1.8} />
                  {item.amberDot && (
                    <span className="absolute -top-0.5 -right-1.5 w-2 h-2 rounded-full bg-amber-500 ring-2 ring-white dark:ring-[#0b0d12]" />
                  )}
                  {!item.amberDot && item.liveDot && (
                    <span className="absolute -top-0.5 -right-1.5 w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#0b0d12] animate-pulse" />
                  )}
                </div>
                <span className="text-xs font-medium tracking-tight">
                  {item.label}
                </span>
              </button>
            );
          })}
        </nav>
      )}

      {/* Co-Pilot Speed & Session Bottom Sheet */}
      <LiveSpeedSheet
        open={route.sheet?.kind === 'live-speed'}
        onClose={handleCloseSheet}
        liveConfig={liveConfig}
        onUpdateLiveConfig={handleUpdateLiveConfig}
        onResetSession={chatLoadedByChannel.general ? handleResetGeneralSession : undefined}
        onCompactSession={handleCompactGeneralSession}
      />

      {/* Full-Screen Zoomable Screenshot Lightbox */}
      <ImageLightbox
        src={lightboxSrc}
        caption={route.lightbox?.caption}
        onClose={handleCloseLightbox}
      />
    </div>
  );
};
