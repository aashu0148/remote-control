import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Eye, LayoutGrid, MessageSquare, SlidersHorizontal } from 'lucide-react';
import { api } from './api';
import { AuthGate } from './components/AuthGate';
import { GeneralChat } from './components/GeneralChat';
import { GlanceView } from './components/GlanceView';
import { HostHeader } from './components/HostHeader';
import { LiveView } from './components/LiveView';
import { SystemPanel } from './components/SystemPanel';
import { WindowDetail } from './components/WindowDetail';
import type {
  AuditEntry,
  AuthStatus,
  ChatMessage,
  ConfirmationRequest,
  ControlStatus,
  HostHealth,
  WindowEntry,
} from './types';

type Tab = 'glance' | 'chat' | 'live' | 'system';

export const App: React.FC = () => {
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [connected, setConnected] = useState(false);
  const [tab, setTab] = useState<Tab>('glance');
  const [selectedWindowId, setSelectedWindowId] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('window');
  });
  const [liveWindow, setLiveWindow] = useState<WindowEntry | null>(null);

  const [screenBounds, setScreenBounds] = useState<{ width: number; height: number }>({ width: 1440, height: 900 });
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [control, setControl] = useState<ControlStatus | null>(null);
  const [health, setHealth] = useState<HostHealth | null>(null);
  const [windows, setWindows] = useState<WindowEntry[]>([]);
  const [confirmations, setConfirmations] = useState<ConfirmationRequest[]>([]);
  const [messagesByChannel, setMessagesByChannel] = useState<Record<string, ChatMessage[]>>({});
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [toast, setToast] = useState<{ title: string; body: string } | null>(null);

  const wsRef = useRef<WebSocket | null>(null);

  const checkAuth = useCallback(async () => {
    try {
      const st = await api.authStatus();
      setAuthStatus(st);
    } catch {
      setAuthStatus(null);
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
    setControl(snap.control);
    setHealth(snap.health);
    setWindows(snap.windows);
    if (snap.screenBounds) setScreenBounds(snap.screenBounds);
    setConfirmations(snap.confirmations);
    const generalChat = await api.getChat('general');
    setMessagesByChannel((prev) => ({ ...prev, general: generalChat.messages }));
  }, []);

  // Auto-reconnecting live WebSocket stream (M1)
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
        setConnected(true);
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data as string) as { type: string; payload: unknown };
          switch (msg.type) {
            case 'snapshot': {
              const p = msg.payload as {
                control: ControlStatus;
                health: HostHealth;
                windows: WindowEntry[];
                confirmations: ConfirmationRequest[];
              };
              setControl(p.control);
              setHealth(p.health);
              setWindows(p.windows);
              setConfirmations(p.confirmations);
              break;
            }
            case 'windows':
              setWindows(msg.payload as WindowEntry[]);
              break;
            case 'health':
              setHealth(msg.payload as HostHealth);
              break;
            case 'control':
              setControl(msg.payload as ControlStatus);
              break;
            case 'chat_message': {
              const cm = msg.payload as ChatMessage;
              setMessagesByChannel((prev) => {
                const list = prev[cm.channel] ?? [];
                if (list.some((m) => m.id === cm.id)) return prev;
                return { ...prev, [cm.channel]: [...list, cm] };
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
              setToast({ title: n.title, body: n.body });
              window.setTimeout(() => setToast(null), 5000);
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
    return () => {
      disposed = true;
      if (timer) window.clearTimeout(timer);
      wsRef.current?.close();
    };
  }, [authStatus?.authenticated, loadSnapshot, reconnectSeq]);

  const handleToggleControl = async () => {
    if (!control || toggling) return;
    setToggling(true);
    try {
      // If active & human-yielded, hand control back via resume(); otherwise toggle pause/resume
      const next =
        control.state === 'active' && !control.humanActive
          ? await api.pause()
          : await api.resume();
      setControl(next);
    } finally {
      setToggling(false);
    }
  };

  const handleRefreshWindows = async () => {
    setRefreshing(true);
    try {
      const res = await api.refreshWindows();
      setWindows(res.windows);
    } finally {
      setRefreshing(false);
    }
  };

  const handleResolveConfirmation = async (id: string, approve: boolean) => {
    await api.resolveConfirmation(id, approve);
  };

  const handleRefreshAudit = useCallback(async () => {
    const res = await api.getAudit(150);
    setAuditEntries(res.entries);
  }, []);

  if (!authStatus) {
    return (
      <div className="min-h-full flex items-center justify-center bg-[#0b0f17] text-xs text-slate-400">
        Connecting to Steward host…
      </div>
    );
  }

  if (!authStatus.authenticated) {
    return <AuthGate authStatus={authStatus} onAuthenticated={() => void checkAuth()} />;
  }

  const selectedWindow = selectedWindowId ? windows.find((w) => w.id === selectedWindowId) ?? null : null;

  return (
    <div className="min-h-full flex flex-col bg-[#0b0f17] max-w-md mx-auto relative border-x border-slate-900">
      <HostHeader
        health={health}
        control={control}
        connected={connected}
        onToggleControl={() => void handleToggleControl()}
        onReconnect={() => setReconnectSeq((n) => n + 1)}
        toggling={toggling}
      />

      {toast && (
        <div className="fixed top-14 left-1/2 -translate-x-1/2 z-50 w-[92%] max-w-sm rounded-xl bg-slate-900/95 border border-emerald-500/40 px-3.5 py-2.5 shadow-xl">
          <div className="text-xs font-semibold text-emerald-300">{toast.title}</div>
          <div className="text-[11px] text-slate-300 mt-0.5 line-clamp-2">{toast.body}</div>
        </div>
      )}

      <main className="flex-1">
        {selectedWindow && tab !== 'live' ? (
          <WindowDetail
            windowEntry={selectedWindow}
            messages={messagesByChannel[`window:${selectedWindow.id}`] ?? []}
            onBack={() => setSelectedWindowId(null)}
            onOpenLiveView={(w) => {
              setLiveWindow(w);
              setTab('live');
            }}
            onClosed={() => {
              setSelectedWindowId(null);
              void handleRefreshWindows();
            }}
          />
        ) : tab === 'glance' ? (
          <GlanceView
            windows={windows}
            confirmations={confirmations}
            onSelectWindow={(w) => {
              setSelectedWindowId(w.id);
              void api.getChat(`window:${w.id}`).then((r) =>
                setMessagesByChannel((prev) => ({ ...prev, [`window:${w.id}`]: r.messages })),
              );
            }}
            onRefresh={() => void handleRefreshWindows()}
            refreshing={refreshing}
            onResolveConfirmation={(id, approve) => void handleResolveConfirmation(id, approve)}
          />
        ) : tab === 'chat' ? (
          <GeneralChat
            messages={messagesByChannel.general ?? []}
            confirmations={confirmations}
            onResolveConfirmation={(id, approve) => void handleResolveConfirmation(id, approve)}
          />
        ) : tab === 'live' ? (
          <LiveView
            targetWindow={liveWindow ?? selectedWindow}
            windows={windows}
            onSelectWindow={(w) => setLiveWindow(w)}
            screenBounds={screenBounds}
            onBack={() => {
              setTab('glance');
            }}
          />
        ) : (
          <SystemPanel
            health={health}
            control={control}
            auditEntries={auditEntries}
            onRefreshAudit={() => void handleRefreshAudit()}
          />
        )}
      </main>

      {/* Bottom mobile navigation (hidden inside full-height window detail & live view) */}
      {!selectedWindow && tab !== 'live' && (
        <nav className="safe-bottom fixed bottom-0 left-1/2 -translate-x-1/2 w-full max-w-md bg-[#0e1420]/95 backdrop-blur border-t border-slate-800 grid grid-cols-4 z-30">
          {[
            { id: 'glance' as Tab, label: 'Glance', icon: <LayoutGrid className="w-5 h-5" /> },
            { id: 'chat' as Tab, label: 'Chat', icon: <MessageSquare className="w-5 h-5" /> },
            { id: 'live' as Tab, label: 'Live', icon: <Eye className="w-5 h-5" /> },
            { id: 'system' as Tab, label: 'System', icon: <SlidersHorizontal className="w-5 h-5" /> },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                if (item.id === 'live') setLiveWindow(windows.find((w) => w.isAgentApp) ?? windows[0] ?? null);
                setTab(item.id);
              }}
              className={`py-2 flex flex-col items-center gap-0.5 text-[11px] font-medium transition ${
                tab === item.id ? 'text-emerald-400' : 'text-slate-400'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
  );
};
