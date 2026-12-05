import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AppWindow,
  ArrowLeft,
  Bot,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Eye,
  Folder,
  GitBranch,
  Globe,
  History,
  Layers,
  Loader2,
  MessageSquarePlus,
  PauseCircle,
  Radio,
  RefreshCw,
  Send,
  Terminal,
  XCircle,
} from 'lucide-react';
import { api, relativeTimeAgo } from '../api';
import type {
  ChatMessage,
  ControlStatus,
  IdeActionResult,
  IdeChatItem,
  StructuredOutput,
  WindowEntry,
} from '../types';
import { BottomSheet, ConfirmSheet } from './BottomSheet';
import { MarkdownView } from './MarkdownView';

interface Props {
  windowEntry: WindowEntry;
  windows: WindowEntry[];
  messages: ChatMessage[];
  control: ControlStatus | null;
  onSelectWindow: (win: WindowEntry) => void;
  onResumeControl: () => void;
  onBack: () => void;
  onOpenLiveView: (win: WindowEntry) => void;
  onClosed: () => void;
  onPreviewImage: (url: string, caption: string) => void;
  onNotify?: (title: string, body: string) => void;
}

const IDE_QUICK_ACTION_KINDS = new Set(['antigravity', 'vscode', 'cursor', 'conductor', 'claude', 'codex']);

function isIdeQuickActionWindow(win: WindowEntry): boolean {
  return IDE_QUICK_ACTION_KINDS.has(win.agentKind);
}

function ideLabel(kind: WindowEntry['agentKind']): string {
  switch (kind) {
    case 'antigravity':
      return 'Antigravity';
    case 'vscode':
      return 'VS Code';
    case 'cursor':
      return 'Cursor';
    case 'conductor':
      return 'Conductor';
    case 'claude':
      return 'Claude';
    case 'codex':
      return 'Codex';
    default:
      return 'IDE';
  }
}

function smallWindowIcon(win: WindowEntry) {
  if (win.agentKind === 'terminal') {
    return <Terminal className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />;
  }
  const appLower = win.app.toLowerCase();
  if (appLower.includes('chrome') || appLower.includes('safari') || appLower.includes('arc') || appLower.includes('firefox')) {
    return <Globe className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />;
  }
  if (win.isAgentApp) {
    return <Bot className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />;
  }
  return <AppWindow className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />;
}

export const WindowDetail: React.FC<Props> = ({
  windowEntry,
  windows,
  messages,
  control,
  onSelectWindow,
  onResumeControl,
  onBack,
  onOpenLiveView,
  onClosed,
  onPreviewImage,
  onNotify,
}) => {
  const [output, setOutput] = useState<StructuredOutput | null>(null);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [focusVerified, setFocusVerified] = useState(Boolean(windowEntry.focused && windowEntry.onCurrentSpace !== false));
  const [focusError, setFocusError] = useState<string | null>(null);

  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [capturingShot, setCapturingShot] = useState(false);
  const [screenshotUrl, setScreenshotUrl] = useState<string | null>(null);
  const [screenshotCapturedAt, setScreenshotCapturedAt] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [copiedOutput, setCopiedOutput] = useState(false);
  const [showCloseConfirm, setShowCloseConfirm] = useState(false);
  const [closing, setClosing] = useState(false);
  const [showWindowSwitcher, setShowWindowSwitcher] = useState(false);

  // IDE quick action states
  const [ideBusy, setIdeBusy] = useState<null | 'new-chat' | 'list-chats' | 'switch-chat' | 'send-message'>(null);
  const [vsCodePanel, setVsCodePanel] = useState<'auto' | 'claude' | 'codex'>('auto');
  const vsCodePanelRef = useRef<'auto' | 'claude' | 'codex'>('auto');
  const selectVsCodePanel = (panel: 'auto' | 'claude' | 'codex') => {
    vsCodePanelRef.current = panel;
    setVsCodePanel(panel);
  };
  const [showHistorySheet, setShowHistorySheet] = useState(false);
  const [chatHistory, setChatHistory] = useState<IdeChatItem[]>([]);
  const [historyShotUrl, setHistoryShotUrl] = useState<string | null>(null);
  const [activeChatTitle, setActiveChatTitle] = useState<string | null>(null);
  const [manualChatTitle, setManualChatTitle] = useState('');
  const [liveReplyWatch, setLiveReplyWatch] = useState(false);

  const activeWindowIdRef = useRef<string>(windowEntry.id);
  const requestSeqRef = useRef<number>(0);
  const lastLoadAtRef = useRef<number>(0);
  const prevPausedRef = useRef<boolean>(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const isPaused = Boolean(control && (control.state !== 'active' || control.humanActive));
  const supportsIdeActions = isIdeQuickActionWindow(windowEntry);

  const isStillCurrent = (winId: string, seq: number) =>
    activeWindowIdRef.current === winId && requestSeqRef.current === seq;

  const loadOutput = useCallback(async (winId: string, seq: number, force = false) => {
    const now = Date.now();
    if (!force && now - lastLoadAtRef.current < 1500) return;
    lastLoadAtRef.current = now;
    setLoading(true);
    try {
      const res = await api.windowOutput(winId);
      if (!isStillCurrent(winId, seq)) return;
      setOutput(res);
    } catch (err) {
      if (!isStillCurrent(winId, seq)) return;
      setActionError(err instanceof Error ? err.message : 'Could not read window output');
    } finally {
      if (isStillCurrent(winId, seq)) setLoading(false);
    }
  }, []);

  // Focus & capture verified screenshot whenever the selected window changes
  const switchAndCaptureWindow = useCallback(
    async (win: WindowEntry, seq: number) => {
      setSwitching(true);
      setFocusError(null);
      setActionError(null);
      setActionSuccess(null);

      // If Steward is paused/human-active, do read-only load & only attempt screenshot if on current space
      if (isPaused) {
        setFocusVerified(Boolean(win.focused && win.onCurrentSpace !== false));
        await loadOutput(win.id, seq, true);
        if (!isStillCurrent(win.id, seq)) return;
        if (win.onCurrentSpace !== false && !win.minimized) {
          try {
            const shot = await api.screenshotWindow(win.id);
            if (isStillCurrent(win.id, seq)) {
              setScreenshotUrl(shot.url);
              setScreenshotCapturedAt(shot.capturedAt || new Date().toISOString());
            }
          } catch {
            // Read-only screenshot unavailable while paused
          }
        }
        if (isStillCurrent(win.id, seq)) setSwitching(false);
        return;
      }

      try {
        const res = await api.focusWindow(win.id, { captureScreenshot: true, readOutput: true });
        if (!isStillCurrent(win.id, seq)) return;

        if (!res.ok || !res.verified) {
          setFocusVerified(false);
          setFocusError(res.error || `Could not switch to ${win.app}.`);
        } else {
          setFocusVerified(true);
          setFocusError(null);
          if (res.screenshotUrl) {
            setScreenshotUrl(res.screenshotUrl);
            setScreenshotCapturedAt(new Date().toISOString());
          } else if (res.screenshotError) {
            setActionError(res.screenshotError);
          }
          if (res.output) {
            setOutput(res.output);
            setLoading(false);
          } else {
            await loadOutput(win.id, seq, true);
          }
        }
      } catch (err) {
        if (!isStillCurrent(win.id, seq)) return;
        const msg = err instanceof Error ? err.message : `Could not switch to ${win.app}`;
        setFocusVerified(false);
        setFocusError(msg);
        await loadOutput(win.id, seq, true);
      } finally {
        if (isStillCurrent(win.id, seq)) setSwitching(false);
      }
    },
    [isPaused, loadOutput],
  );

  // Immediately reset stale state and focus the newly selected window on every window switch
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    activeWindowIdRef.current = windowEntry.id;
    setOutput(null);
    setScreenshotUrl(null);
    setScreenshotCapturedAt(null);
    setFocusError(null);
    setActionError(null);
    setActionSuccess(null);
    setChatHistory([]);
    setHistoryShotUrl(null);
    setActiveChatTitle(null);
    setShowHistorySheet(false);
    setLiveReplyWatch(false);
    setLoading(true);
    void switchAndCaptureWindow(windowEntry, seq);
    // Intentionally trigger fresh focus+capture when windowEntry.id changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [windowEntry.id]);

  // Auto-focus & capture right after user resumes Steward from paused state
  useEffect(() => {
    if (prevPausedRef.current && !isPaused) {
      const seq = ++requestSeqRef.current;
      void switchAndCaptureWindow(windowEntry, seq);
    }
    prevPausedRef.current = isPaused;
  }, [isPaused, switchAndCaptureWindow, windowEntry]);

  // Refresh output when new window messages arrive
  useEffect(() => {
    if (messages.length > 0 && !switching) {
      void loadOutput(windowEntry.id, requestSeqRef.current, false);
    }
  }, [messages.length, switching, windowEntry.id, loadOutput]);

  // Live reply auto-refresh loop (when user sends a message or toggles Live Watch)
  useEffect(() => {
    if (!liveReplyWatch) return;
    const winId = windowEntry.id;
    const seq = requestSeqRef.current;
    let ticks = 0;
    const timer = window.setInterval(async () => {
      if (!isStillCurrent(winId, seq)) return;
      ticks += 1;
      try {
        const out = await api.windowOutput(winId);
        if (!isStillCurrent(winId, seq)) return;
        setOutput(out);
        if (ticks % 2 === 0 && !isPaused) {
          const shot = await api.screenshotWindow(winId).catch(() => null);
          if (shot && isStillCurrent(winId, seq)) {
            setScreenshotUrl(shot.url);
            setScreenshotCapturedAt(shot.capturedAt || new Date().toISOString());
          }
        }
        // Stop auto-watching after ~45s or once agent settles after at least 3 polls
        if (ticks >= 15 || (ticks >= 4 && out.status !== 'working')) {
          setLiveReplyWatch(false);
        }
      } catch {
        // keep polling quietly
      }
    }, 3000);
    return () => window.clearInterval(timer);
  }, [liveReplyWatch, windowEntry.id, isPaused]);

  const resizeTextarea = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(120, Math.max(44, el.scrollHeight))}px`;
  };

  const applyIdeActionResult = (res: IdeActionResult, winId: string, seq: number) => {
    if (!isStillCurrent(winId, seq)) return;
    if (res.screenshotUrl) {
      setScreenshotUrl(res.screenshotUrl);
      setScreenshotCapturedAt(new Date().toISOString());
    }
    if (res.output) {
      setOutput(res.output);
      setLoading(false);
    }
    if (res.selectedChat) {
      setActiveChatTitle(res.selectedChat);
    }
    if (res.focus?.verified) {
      setFocusVerified(true);
      setFocusError(null);
    }
  };

  const handleIdeNewChat = async () => {
    if (ideBusy) return;
    const winId = windowEntry.id;
    const seq = requestSeqRef.current;
    setIdeBusy('new-chat');
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await api.ideAction(winId, {
        action: 'new-chat',
        panel: windowEntry.agentKind === 'vscode' ? vsCodePanelRef.current : undefined,
        captureScreenshot: true,
      });
      if (!isStillCurrent(winId, seq)) return;
      applyIdeActionResult(res, winId, seq);
      setActiveChatTitle('New Chat');
      const note = res.detail || `Started a new chat in ${windowEntry.app}`;
      setActionSuccess(note);
      onNotify?.('New Chat Opened', note);
    } catch (err) {
      if (!isStillCurrent(winId, seq)) return;
      const msg = err instanceof Error ? err.message : 'Could not start a new chat';
      setActionError(msg);
      onNotify?.('New Chat Failed', msg);
    } finally {
      if (isStillCurrent(winId, seq)) setIdeBusy(null);
    }
  };

  const handleIdeListChats = async () => {
    if (ideBusy) return;
    const winId = windowEntry.id;
    const seq = requestSeqRef.current;
    setIdeBusy('list-chats');
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await api.ideAction(winId, {
        action: 'list-chats',
        panel: windowEntry.agentKind === 'vscode' ? vsCodePanelRef.current : undefined,
        captureScreenshot: true,
      });
      if (!isStillCurrent(winId, seq)) return;
      applyIdeActionResult(res, winId, seq);
      setChatHistory(res.chats ?? []);
      setHistoryShotUrl(res.screenshotUrl ?? null);
      setShowHistorySheet(true);
      setActionSuccess(res.detail || `Opened chat history in ${windowEntry.app}`);
    } catch (err) {
      if (!isStillCurrent(winId, seq)) return;
      const msg = err instanceof Error ? err.message : 'Could not open chat history';
      setActionError(msg);
      onNotify?.('Chat History Failed', msg);
    } finally {
      if (isStillCurrent(winId, seq)) setIdeBusy(null);
    }
  };

  const handleIdeSwitchChat = async (chat: { title: string; index?: number }) => {
    if (ideBusy) return;
    const winId = windowEntry.id;
    const seq = requestSeqRef.current;
    setIdeBusy('switch-chat');
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await api.ideAction(winId, {
        action: 'switch-chat',
        panel: windowEntry.agentKind === 'vscode' ? vsCodePanelRef.current : undefined,
        chatTitle: chat.title,
        chatIndex: chat.index,
        captureScreenshot: true,
      });
      if (!isStillCurrent(winId, seq)) return;
      applyIdeActionResult(res, winId, seq);
      setShowHistorySheet(false);
      setManualChatTitle('');
      const note = res.detail || `Switched to "${chat.title}"`;
      setActionSuccess(note);
      onNotify?.('Chat Switched', note);
    } catch (err) {
      if (!isStillCurrent(winId, seq)) return;
      const msg = err instanceof Error ? err.message : `Could not switch to "${chat.title}"`;
      setActionError(msg);
      onNotify?.('Switch Chat Failed', msg);
    } finally {
      if (isStillCurrent(winId, seq)) setIdeBusy(null);
    }
  };

  const sendMessage = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || sending || ideBusy) return;
    const winId = windowEntry.id;
    const seq = requestSeqRef.current;
    setSending(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      if (supportsIdeActions) {
        setIdeBusy('send-message');
        const res = await api.ideAction(winId, {
          action: 'send-message',
          panel: windowEntry.agentKind === 'vscode' ? vsCodePanelRef.current : undefined,
          message: trimmed,
          captureScreenshot: true,
        });
        if (!isStillCurrent(winId, seq)) return;
        applyIdeActionResult(res, winId, seq);
        setDraft('');
        if (textareaRef.current) textareaRef.current.style.height = '44px';
        setActionSuccess(res.detail || `Delivered to ${windowEntry.app} — watching for reply`);
        setLiveReplyWatch(true);
      } else {
        await api.relayToWindow(winId, trimmed, false);
        if (!isStillCurrent(winId, seq)) return;
        setDraft('');
        if (textareaRef.current) textareaRef.current.style.height = '44px';
        await loadOutput(winId, seq, true);
        setLiveReplyWatch(true);
      }
    } catch (err) {
      if (!isStillCurrent(winId, seq)) return;
      setActionError(err instanceof Error ? err.message : 'Could not send message');
    } finally {
      if (isStillCurrent(winId, seq)) {
        setSending(false);
        setIdeBusy(null);
      }
    }
  };

  const handleRelay = async (e: React.FormEvent) => {
    e.preventDefault();
    await sendMessage(draft);
  };

  const handleScreenshot = async (openLightbox = false) => {
    if (capturingShot) return;
    const winId = windowEntry.id;
    const seq = requestSeqRef.current;
    setCapturingShot(true);
    setActionError(null);
    try {
      const shot = await api.screenshotWindow(winId);
      if (!isStillCurrent(winId, seq)) return;
      setScreenshotUrl(shot.url);
      setScreenshotCapturedAt(shot.capturedAt || new Date().toISOString());
      if (openLightbox) {
        onPreviewImage(shot.url, `${windowEntry.app} Screenshot`);
      }
    } catch (err) {
      if (!isStillCurrent(winId, seq)) return;
      setActionError(err instanceof Error ? err.message : 'Screenshot failed');
    } finally {
      if (isStillCurrent(winId, seq)) setCapturingShot(false);
    }
  };

  const handleRefreshAll = async () => {
    const winId = windowEntry.id;
    const seq = requestSeqRef.current;
    await loadOutput(winId, seq, true);
    if (!isStillCurrent(winId, seq)) return;
    if (!isPaused || (windowEntry.onCurrentSpace !== false && !windowEntry.minimized)) {
      await handleScreenshot(false);
    }
  };

  const handleCloseConfirmed = async () => {
    setClosing(true);
    try {
      await api.closeWindow(windowEntry.id);
      setShowCloseConfirm(false);
      onClosed();
    } catch (err) {
      setShowCloseConfirm(false);
      setActionError(err instanceof Error ? err.message : 'Failed to close window');
    } finally {
      setClosing(false);
    }
  };

  const handleCopyOutput = () => {
    const text = output?.rawText || output?.markdown;
    if (!text) return;
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedOutput(true);
        window.setTimeout(() => setCopiedOutput(false), 1600);
      })
      .catch(() => undefined);
  };

  const otherWindows = useMemo(() => {
    return [...windows].sort((a, b) => {
      if (a.id === windowEntry.id) return -1;
      if (b.id === windowEntry.id) return 1;
      if (a.isAgentApp !== b.isAgentApp) return a.isAgentApp ? -1 : 1;
      return a.app.localeCompare(b.app) || a.id.localeCompare(b.id);
    });
  }, [windows, windowEntry.id]);

  const effectiveStatus = output?.status ?? windowEntry.status;

  const quickReplies =
    effectiveStatus === 'waiting_for_input'
      ? ['Yes, go ahead', 'Approve', 'Skip this step', 'Stop here']
      : effectiveStatus === 'error'
        ? ['Fix the error and retry', 'Explain the error', 'Revert last change']
        : ['Continue', 'Summarize status'];

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#f4f6f9] dark:bg-[#06080c]">
      {/* Window Nav Bar */}
      <div className="shrink-0 px-3 py-2 bg-white border-b border-slate-200/90 dark:bg-[#0b0f16] dark:border-white/[0.07] space-y-2">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to Glance"
            className="w-11 h-11 -ml-1 rounded-xl active:bg-slate-100 dark:active:bg-white/[0.06] flex items-center justify-center shrink-0"
          >
            <ArrowLeft className="w-5 h-5 text-slate-700 dark:text-slate-300" />
          </button>

          <button
            type="button"
            onClick={() => setShowWindowSwitcher(true)}
            className="min-h-[44px] flex-1 min-w-0 px-2.5 py-1 rounded-xl bg-slate-100/90 border border-slate-200/90 active:bg-slate-200 dark:bg-[#161b24] dark:border-white/[0.08] dark:active:bg-[#1e2532] flex items-center justify-between gap-2 text-left transition active:scale-[0.99]"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="text-[15px] font-semibold text-slate-950 dark:text-white truncate leading-tight">
                  {windowEntry.app}
                </span>
                {focusVerified && (
                  <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" title="Focused on host" />
                )}
              </div>
              <div className="text-[12px] text-slate-600 dark:text-slate-400 truncate leading-tight mt-0.5">
                {activeChatTitle || windowEntry.title}
              </div>
            </div>
            <ChevronDown className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
          </button>

          <button
            type="button"
            onClick={() => onOpenLiveView(windowEntry)}
            className="h-11 px-3.5 rounded-xl bg-emerald-50 border border-emerald-400/80 active:bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:border-emerald-500/35 dark:active:bg-emerald-500/25 dark:text-emerald-300 text-[13px] font-semibold flex items-center gap-1.5 shrink-0"
          >
            <Eye className="w-4 h-4" />
            <span>Live</span>
          </button>
        </div>

        {/* One-tap Window Switcher Strip (e.g. switch directly from Antigravity -> Chrome -> VS Code) */}
        {otherWindows.length > 1 && (
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar -mx-3 px-3">
            {otherWindows.map((w) => {
              const selected = w.id === windowEntry.id;
              return (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => {
                    if (w.id !== windowEntry.id) {
                      onSelectWindow(w);
                    } else {
                      const seq = ++requestSeqRef.current;
                      void switchAndCaptureWindow(w, seq);
                    }
                  }}
                  className={`min-h-[44px] px-3 rounded-xl border text-[13px] font-medium shrink-0 flex items-center gap-1.5 transition active:scale-95 ${
                    selected
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-900 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                      : 'bg-slate-50 border-slate-200/90 text-slate-700 active:bg-slate-200 dark:bg-[#121721] dark:border-white/[0.08] dark:text-slate-300 dark:active:bg-[#1c2331]'
                  }`}
                >
                  {smallWindowIcon(w)}
                  <span className="max-w-[115px] truncate">{w.app}</span>
                  {w.onCurrentSpace === false && !selected && (
                    <Layers className="w-3 h-3 text-violet-500 dark:text-violet-400 shrink-0" />
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Secondary Action Row */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleScreenshot(true)}
              disabled={capturingShot || switching}
              className="min-h-[44px] px-3 rounded-xl bg-slate-100 border border-slate-200/90 active:bg-slate-200 text-slate-800 dark:bg-[#161b24] dark:border-white/[0.08] dark:active:bg-[#1e2532] dark:text-slate-200 text-[13px] font-medium flex items-center gap-1.5 disabled:opacity-50"
            >
              {capturingShot ? (
                <Loader2 className="w-4 h-4 animate-spin text-emerald-600 dark:text-emerald-400" />
              ) : (
                <Camera className="w-4 h-4 text-slate-600 dark:text-slate-300" />
              )}
              <span>Snap</span>
            </button>

            <button
              type="button"
              onClick={() => void handleRefreshAll()}
              disabled={loading || capturingShot}
              className="min-h-[44px] px-3 rounded-xl bg-slate-100 border border-slate-200/90 active:bg-slate-200 text-slate-800 dark:bg-[#161b24] dark:border-white/[0.08] dark:active:bg-[#1e2532] dark:text-slate-200 text-[13px] font-medium flex items-center gap-1.5 disabled:opacity-50"
            >
              <RefreshCw
                className={`w-4 h-4 text-slate-600 dark:text-slate-300 ${
                  loading ? 'animate-spin text-emerald-600 dark:text-emerald-400' : ''
                }`}
              />
              <span>Refresh</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => setShowCloseConfirm(true)}
            className="min-h-[44px] px-3 rounded-xl bg-rose-50 border border-rose-300 active:bg-rose-100 text-rose-700 dark:bg-rose-500/12 dark:border-rose-500/30 dark:active:bg-rose-500/25 dark:text-rose-300 text-[13px] font-medium flex items-center gap-1.5 shrink-0"
          >
            <XCircle className="w-4 h-4" />
            <span>Close</span>
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 min-h-0 scroll-y-touch px-4 py-3.5 space-y-3.5">
        {/* Focus / Switch Error with Retry */}
        {focusError && (
          <div className="rounded-2xl bg-rose-50 border border-rose-300 text-rose-900 dark:bg-rose-500/15 dark:border-rose-500/35 dark:text-rose-200 p-3.5 space-y-2.5">
            <div className="flex items-start gap-2.5 text-[13px] leading-snug">
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold">Window switch not verified</div>
                <div className="mt-0.5 opacity-90">{focusError}</div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                const seq = ++requestSeqRef.current;
                void switchAndCaptureWindow(windowEntry, seq);
              }}
              className="min-h-[44px] w-full rounded-xl bg-rose-600 active:bg-rose-700 text-white font-semibold text-[14px] flex items-center justify-center gap-1.5 transition active:scale-[0.98]"
            >
              <RefreshCw className="w-4 h-4" />
              Retry Switch to {windowEntry.app}
            </button>
          </div>
        )}

        {/* Verified Window Screenshot Preview (Always reflects THIS selected window) */}
        <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[13px] font-semibold text-slate-800 dark:text-slate-200 truncate">
                {windowEntry.app} View
              </span>
              {switching ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-50 border border-sky-300 text-sky-800 dark:bg-sky-500/15 dark:border-sky-500/30 dark:text-sky-300 text-[11px] font-semibold">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  Switching…
                </span>
              ) : focusVerified ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-300 text-emerald-800 dark:bg-emerald-500/15 dark:border-emerald-500/35 dark:text-emerald-300 text-[11px] font-semibold">
                  <CheckCircle2 className="w-3 h-3" />
                  Focused
                </span>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => void handleScreenshot(false)}
              disabled={capturingShot || switching}
              aria-label="Refresh window screenshot"
              className="min-h-[44px] min-w-[44px] -my-2 -mr-1 rounded-xl active:bg-slate-100 dark:active:bg-white/[0.08] flex items-center justify-center text-slate-600 dark:text-slate-300 disabled:opacity-40"
            >
              {capturingShot ? <Loader2 className="w-4 h-4 animate-spin text-emerald-500" /> : <RefreshCw className="w-4 h-4" />}
            </button>
          </div>

          {switching && !screenshotUrl ? (
            <div className="h-44 rounded-xl bg-slate-100 dark:bg-[#161b24] border border-slate-200/80 dark:border-white/[0.06] flex flex-col items-center justify-center gap-2 text-slate-600 dark:text-slate-400">
              <Loader2 className="w-6 h-6 animate-spin text-emerald-500" />
              <span className="text-[13px] font-medium">Switching Desktop to {windowEntry.app}…</span>
            </div>
          ) : screenshotUrl ? (
            <button
              type="button"
              onClick={() => onPreviewImage(screenshotUrl, `${windowEntry.app} — ${windowEntry.title}`)}
              className="block w-full overflow-hidden rounded-xl border border-slate-200 dark:border-white/[0.08] text-left active:opacity-90"
            >
              <img src={screenshotUrl} alt={`${windowEntry.app} window screenshot`} className="w-full block" />
              <div className="px-3 py-1.5 bg-slate-100/95 text-slate-600 dark:bg-[#121721] dark:text-slate-400 text-[12px] flex items-center justify-between">
                <span>Tap to zoom</span>
                {screenshotCapturedAt && <span className="tabular-nums">{relativeTimeAgo(screenshotCapturedAt)}</span>}
              </div>
            </button>
          ) : (
            <div className="rounded-xl bg-slate-50 dark:bg-[#141923] border border-dashed border-slate-300 dark:border-white/[0.1] px-4 py-5 text-center space-y-2">
              <div className="text-[13px] text-slate-600 dark:text-slate-400">
                {isPaused
                  ? `${windowEntry.app} preview unavailable while Steward is paused.`
                  : `No screenshot captured for ${windowEntry.app} yet.`}
              </div>
              <button
                type="button"
                onClick={() => {
                  if (isPaused) {
                    onResumeControl();
                  } else {
                    const seq = ++requestSeqRef.current;
                    void switchAndCaptureWindow(windowEntry, seq);
                  }
                }}
                className="min-h-[44px] px-4 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950 text-[13px] font-semibold"
              >
                {isPaused ? 'Resume & Switch Window' : `Switch & Capture ${windowEntry.app}`}
              </button>
            </div>
          )}
        </div>

        {/* Action Error / Verified Success Banners (visible right next to Quick Actions) */}
        {actionError && (
          <div className="rounded-2xl bg-rose-50 border border-rose-300 text-rose-800 dark:bg-rose-500/15 dark:border-rose-500/35 dark:text-rose-200 px-4 py-3 text-[13px] flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <span>{actionError}</span>
          </div>
        )}

        {actionSuccess && (
          <div className="rounded-2xl bg-emerald-50 border border-emerald-300 text-emerald-900 dark:bg-emerald-500/15 dark:border-emerald-500/35 dark:text-emerald-200 px-4 py-2.5 text-[13px] flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="leading-snug">{actionSuccess}</span>
          </div>
        )}

        {/* Direct IDE Quick Actions (NO AI Agent!) */}
        {supportsIdeActions && (
          <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Bot className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span className="text-[13px] font-semibold text-slate-900 dark:text-white truncate">
                  {ideLabel(windowEntry.agentKind)} Quick Actions
                </span>
              </div>
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 dark:bg-white/[0.06] dark:text-slate-400 shrink-0">
                Direct UI
              </span>
            </div>

            {/* VS Code Panel Selector (Claude Code / Codex / Auto) */}
            {windowEntry.agentKind === 'vscode' && (
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: 'auto', label: 'Auto Panel' },
                    { id: 'claude', label: 'Claude' },
                    { id: 'codex', label: 'Codex' },
                  ] as const
                ).map((p) => {
                  const active = vsCodePanel === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => selectVsCodePanel(p.id)}
                      className={`min-h-[44px] rounded-xl text-[13px] font-semibold border transition active:scale-95 ${
                        active
                          ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                          : 'bg-slate-50 border-slate-200 text-slate-600 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-300'
                      }`}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                disabled={Boolean(ideBusy) || isPaused}
                onClick={() => void handleIdeNewChat()}
                className="min-h-[54px] px-2 py-2 rounded-xl bg-emerald-50 border border-emerald-300/90 active:bg-emerald-100 text-emerald-900 dark:bg-emerald-500/15 dark:border-emerald-500/35 dark:active:bg-emerald-500/25 dark:text-emerald-200 flex flex-col items-center justify-center gap-1 text-[12px] font-semibold disabled:opacity-40 transition active:scale-95"
              >
                {ideBusy === 'new-chat' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <MessageSquarePlus className="w-4 h-4" />
                )}
                <span>New Chat</span>
              </button>

              <button
                type="button"
                disabled={Boolean(ideBusy) || isPaused}
                onClick={() => void handleIdeListChats()}
                className="min-h-[54px] px-2 py-2 rounded-xl bg-slate-100 border border-slate-200/90 active:bg-slate-200 text-slate-800 dark:bg-[#161b24] dark:border-white/[0.1] dark:active:bg-[#1e2532] dark:text-slate-200 flex flex-col items-center justify-center gap-1 text-[12px] font-semibold disabled:opacity-40 transition active:scale-95"
              >
                {ideBusy === 'list-chats' ? (
                  <Loader2 className="w-4 h-4 animate-spin text-emerald-500" />
                ) : (
                  <History className="w-4 h-4" />
                )}
                <span>Past Chats</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setLiveReplyWatch((v) => !v);
                  void handleRefreshAll();
                }}
                className={`min-h-[54px] px-2 py-2 rounded-xl border flex flex-col items-center justify-center gap-1 text-[12px] font-semibold transition active:scale-95 ${
                  liveReplyWatch
                    ? 'bg-sky-50 border-sky-400 text-sky-900 dark:bg-sky-500/18 dark:border-sky-500/45 dark:text-sky-200'
                    : 'bg-slate-100 border-slate-200/90 active:bg-slate-200 text-slate-800 dark:bg-[#161b24] dark:border-white/[0.1] dark:active:bg-[#1e2532] dark:text-slate-200'
                }`}
              >
                <Radio className={`w-4 h-4 ${liveReplyWatch ? 'animate-pulse text-sky-500' : ''}`} />
                <span>{liveReplyWatch ? 'Live On' : 'Live Reply'}</span>
              </button>
            </div>
          </div>
        )}

        {/* Status & Reader Metadata */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              className={`px-2.5 py-1 rounded-full text-[12px] font-semibold border capitalize ${
                effectiveStatus === 'waiting_for_input'
                  ? 'bg-amber-100/90 border-amber-300 text-amber-900 dark:bg-amber-500/15 dark:border-amber-500/40 dark:text-amber-300'
                  : effectiveStatus === 'error'
                    ? 'bg-rose-100/90 border-rose-300 text-rose-800 dark:bg-rose-500/15 dark:border-rose-500/40 dark:text-rose-300'
                    : effectiveStatus === 'working'
                      ? 'bg-emerald-50 border-emerald-300 text-emerald-800 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-emerald-300'
                      : 'bg-slate-200/70 border-slate-300 text-slate-700 dark:bg-white/[0.06] dark:border-white/[0.1] dark:text-slate-300'
              }`}
            >
              {effectiveStatus.replace(/_/g, ' ')}
            </span>
            {output && (
              <span className="px-2 py-1 rounded-full bg-white border border-slate-200/90 text-slate-600 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-400 uppercase tracking-wider text-[11px] font-medium">
                {output.source}
              </span>
            )}
            {(windowEntry.onCurrentSpace === false || windowEntry.minimized) && !focusVerified && (
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-violet-50 border border-violet-300 text-violet-800 dark:bg-violet-500/12 dark:border-violet-500/30 dark:text-violet-300 text-[12px] font-medium">
                <Layers className="w-3 h-3" />
                <span>{windowEntry.minimized ? 'Minimized' : 'Other Desktop'}</span>
              </span>
            )}
          </div>
          {output?.capturedAt && (
            <span className="text-[12px] text-slate-500 tabular-nums shrink-0">
              {relativeTimeAgo(output.capturedAt)}
            </span>
          )}
        </div>

        {/* Workspace / Repo Context Card */}
        {(windowEntry.projectPath || windowEntry.gitBranch || (windowEntry.rootEntries && windowEntry.rootEntries.length > 0)) && (
          <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none px-3.5 py-3 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              {windowEntry.projectPath && (
                <div className="flex items-center gap-1.5 min-w-0 flex-1 text-[13px] font-medium text-slate-800 dark:text-slate-200">
                  <Folder className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span className="truncate font-mono text-[12px]">{windowEntry.projectPath}</span>
                </div>
              )}
              {windowEntry.gitBranch && (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-sky-50 border border-sky-300 text-sky-800 dark:bg-sky-500/12 dark:border-sky-500/30 dark:text-sky-300 text-[12px] font-semibold shrink-0">
                  <GitBranch className="w-3.5 h-3.5" />
                  <span>{windowEntry.gitBranch}</span>
                </span>
              )}
            </div>
            {windowEntry.rootEntries && windowEntry.rootEntries.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {windowEntry.rootEntries.slice(0, 10).map((entry) => (
                  <span
                    key={entry}
                    className="px-2 py-0.5 rounded-md bg-slate-100 border border-slate-200/90 text-slate-700 dark:bg-white/[0.04] dark:border-white/[0.07] dark:text-slate-300 font-mono text-[11px]"
                  >
                    {entry}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {output?.waitingPrompt && (
          <div className="rounded-2xl bg-amber-50 border border-amber-300 text-amber-950 dark:bg-amber-950/35 dark:border-amber-500/40 dark:text-amber-100 px-4 py-3 text-[14px] leading-snug">
            <div className="text-[12px] font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-400 mb-1">
              Waiting for your reply
            </div>
            {output.waitingPrompt}
          </div>
        )}

        {output?.errorSummary && (
          <div className="rounded-2xl bg-rose-50 border border-rose-300 text-rose-950 dark:bg-rose-950/35 dark:border-rose-500/40 dark:text-rose-100 px-4 py-3 text-[14px] leading-snug">
            <div className="text-[12px] font-semibold uppercase tracking-wider text-rose-700 dark:text-rose-400 mb-1">
              Error detected
            </div>
            {output.errorSummary}
          </div>
        )}

        {/* Latest Output Card */}
        <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none p-4">
          <div className="flex items-center justify-between gap-2 mb-3 pb-2.5 border-b border-slate-200/80 dark:border-white/[0.06]">
            <div className="flex items-center gap-2">
              <span className="text-[12px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Latest Reply / Output
              </span>
              {liveReplyWatch && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-50 border border-sky-300 text-sky-700 dark:bg-sky-500/15 dark:border-sky-500/35 dark:text-sky-300 text-[11px] font-semibold">
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse" />
                  Live
                </span>
              )}
            </div>
            {output?.markdown && (
              <button
                type="button"
                onClick={handleCopyOutput}
                className="min-h-[44px] px-3 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-700 dark:bg-[#161b24] dark:active:bg-[#1e2532] dark:text-slate-300 text-[12px] font-medium flex items-center gap-1.5"
              >
                {copiedOutput ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span className="text-emerald-700 dark:text-emerald-300">Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy</span>
                  </>
                )}
              </button>
            )}
          </div>

          {loading && !output ? (
            <div className="space-y-2.5 py-2 animate-pulse">
              <div className="h-3.5 bg-slate-200 dark:bg-white/[0.07] rounded-full w-3/4" />
              <div className="h-3.5 bg-slate-200/80 dark:bg-white/[0.06] rounded-full w-full" />
              <div className="h-3.5 bg-slate-200/70 dark:bg-white/[0.05] rounded-full w-5/6" />
              <div className="h-20 bg-slate-100 dark:bg-white/[0.04] rounded-xl w-full mt-3" />
            </div>
          ) : (
            <MarkdownView content={output?.markdown || '_No text captured from this window yet._'} />
          )}
        </div>

        {/* Relay / Direct Message History */}
        {messages.length > 0 && (
          <div className="space-y-2.5 pt-1">
            <div className="text-[12px] font-semibold uppercase tracking-wider text-slate-500">
              Recent Messages
            </div>
            {messages.map((m) => (
              <div
                key={m.id}
                className={`rounded-2xl px-4 py-3 ${
                  m.role === 'user'
                    ? 'bg-emerald-50 border border-emerald-300/90 text-slate-900 dark:bg-emerald-500/15 dark:border-emerald-500/30 dark:text-emerald-50 ml-8'
                    : 'bg-white border border-slate-200/90 shadow-xs text-slate-900 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:text-slate-200 mr-4'
                }`}
              >
                <div className="flex items-start gap-2">
                  {m.deliveryConfirmed && (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-1" />
                  )}
                  <div className="min-w-0 flex-1">
                    <MarkdownView content={m.markdown} />
                  </div>
                </div>

                {m.screenshotUrl && (
                  <button
                    type="button"
                    onClick={() => onPreviewImage(m.screenshotUrl!, `${windowEntry.app} Snapshot`)}
                    className="mt-2.5 block w-full overflow-hidden rounded-xl border border-slate-200 dark:border-white/[0.1] text-left active:opacity-90"
                  >
                    <img
                      src={m.screenshotUrl}
                      alt="Window screenshot"
                      loading="lazy"
                      decoding="async"
                      className="w-full block"
                    />
                    <div className="px-2.5 py-1.5 bg-slate-100 text-slate-600 dark:bg-[#0b0f16]/90 dark:text-slate-400 text-[12px]">
                      Screenshot · tap to zoom
                    </div>
                  </button>
                )}

                <div className="text-[11px] text-slate-500 mt-1.5 tabular-nums">
                  {relativeTimeAgo(m.timestamp)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Bottom Composer Area (Pinned cleanly in thumb zone) */}
      <div className="shrink-0 bg-white/95 dark:bg-[#0b0f16]/95 backdrop-blur-xl border-t border-slate-200/90 dark:border-white/[0.08] safe-bottom">
        {isPaused && (
          <div className="px-4 py-2 bg-amber-50 border-b border-amber-200 dark:bg-amber-500/12 dark:border-amber-500/25 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[13px] text-amber-900 dark:text-amber-200 min-w-0">
              <PauseCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span className="truncate">
                {control?.humanActive ? 'You are active on the Mac' : 'Steward is paused (read-only)'}
              </span>
            </div>
            <button
              type="button"
              onClick={onResumeControl}
              className="min-h-[44px] px-3.5 rounded-xl bg-amber-500 text-white dark:bg-amber-400 dark:text-slate-950 font-semibold text-[13px] shrink-0 active:scale-95"
            >
              Resume
            </button>
          </div>
        )}

        {/* Quick reply chips */}
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar px-3.5 pt-2.5 pb-1">
          {quickReplies.map((chip) => (
            <button
              key={chip}
              type="button"
              disabled={sending || Boolean(ideBusy) || isPaused}
              onClick={() => void sendMessage(chip)}
              className="min-h-[44px] px-3.5 rounded-full bg-slate-100 border border-slate-200/90 active:bg-emerald-50 active:border-emerald-400 text-slate-800 dark:bg-[#161b24] dark:border-white/[0.09] dark:active:bg-emerald-500/20 dark:active:border-emerald-500/40 dark:text-slate-200 text-[13px] shrink-0 disabled:opacity-40 transition"
            >
              {chip}
            </button>
          ))}
        </div>

        <form onSubmit={handleRelay} className="px-3.5 py-2.5 flex items-end gap-2">
          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              resizeTextarea();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendMessage(draft);
              }
            }}
            placeholder={supportsIdeActions ? `Send directly to ${windowEntry.app} chat…` : `Message ${windowEntry.app}…`}
            className="flex-1 min-h-[44px] max-h-[120px] rounded-2xl bg-slate-100 border border-slate-300/90 px-4 py-2.5 text-[16px] leading-snug text-slate-950 placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:bg-[#161b24] dark:border-white/[0.1] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500 resize-none"
          />
          <button
            type="submit"
            disabled={sending || Boolean(ideBusy) || !draft.trim() || isPaused}
            aria-label="Send to window"
            className="w-11 h-11 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-95 disabled:opacity-35 flex items-center justify-center shrink-0 transition"
          >
            {sending ? <Loader2 className="w-5 h-5 animate-spin" /> : <Send className="w-5 h-5" />}
          </button>
        </form>
      </div>

      {/* Mobile Window Switcher Bottom Sheet */}
      <BottomSheet
        open={showWindowSwitcher}
        onClose={() => setShowWindowSwitcher(false)}
        title="Switch Window"
        subtitle="Focuses the window on your Mac (across Desktops)"
      >
        <div className="space-y-2">
          {otherWindows.map((w) => {
            const selected = w.id === windowEntry.id;
            return (
              <button
                key={w.id}
                type="button"
                onClick={() => {
                  setShowWindowSwitcher(false);
                  if (w.id !== windowEntry.id) {
                    onSelectWindow(w);
                  } else {
                    const seq = ++requestSeqRef.current;
                    void switchAndCaptureWindow(w, seq);
                  }
                }}
                className={`w-full min-h-[54px] px-4 py-3 rounded-2xl border flex items-center justify-between gap-3 text-left transition active:scale-[0.99] ${
                  selected
                    ? 'bg-emerald-50 border-emerald-400 text-slate-950 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-white'
                    : 'bg-slate-50 border-slate-200 text-slate-800 active:bg-slate-100 dark:bg-[#161b24] dark:border-white/[0.07] dark:text-slate-200 dark:active:bg-[#1e2532]'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  {smallWindowIcon(w)}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[15px] font-semibold truncate">{w.app}</span>
                      {w.onCurrentSpace === false && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded-md bg-violet-100 text-violet-800 dark:bg-violet-500/20 dark:text-violet-300 shrink-0">
                          Other Desktop
                        </span>
                      )}
                    </div>
                    <div className="text-[12px] text-slate-600 dark:text-slate-400 truncate mt-0.5">{w.title}</div>
                  </div>
                </div>
                {selected && <Check className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />}
              </button>
            );
          })}
        </div>
      </BottomSheet>

      {/* Past Chats / Switch Chat Bottom Sheet */}
      <BottomSheet
        open={showHistorySheet}
        onClose={() => setShowHistorySheet(false)}
        title={`${windowEntry.app} Past Chats`}
        subtitle="Tap a conversation to switch directly in this window"
      >
        <div className="space-y-3">
          {historyShotUrl && (
            <button
              type="button"
              onClick={() => onPreviewImage(historyShotUrl, `${windowEntry.app} Chat History`)}
              className="block w-full overflow-hidden rounded-xl border border-slate-200 dark:border-white/[0.1] text-left active:opacity-90"
            >
              <img src={historyShotUrl} alt="Chat history panel" className="w-full max-h-40 object-cover object-top block" />
              <div className="px-3 py-1.5 bg-slate-100 dark:bg-[#161b24] text-[12px] text-slate-600 dark:text-slate-400">
                Live history view · tap to zoom
              </div>
            </button>
          )}

          {chatHistory.length > 0 ? (
            <div className="space-y-2">
              {chatHistory.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={Boolean(ideBusy)}
                  onClick={() => void handleIdeSwitchChat({ title: item.title, index: item.index })}
                  className={`w-full min-h-[52px] px-4 py-3 rounded-2xl border flex items-center justify-between gap-3 text-left transition active:scale-[0.99] disabled:opacity-50 ${
                    item.active
                      ? 'bg-emerald-50 border-emerald-400 text-slate-950 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-white'
                      : 'bg-slate-50 border-slate-200 text-slate-800 active:bg-slate-100 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-200 dark:active:bg-[#1e2532]'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[14px] font-semibold truncate">{item.title}</div>
                    {item.subtitle && (
                      <div className="text-[12px] text-slate-500 dark:text-slate-400 truncate mt-0.5">{item.subtitle}</div>
                    )}
                  </div>
                  {ideBusy === 'switch-chat' ? (
                    <Loader2 className="w-4 h-4 animate-spin text-emerald-500 shrink-0" />
                  ) : item.active ? (
                    <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  ) : null}
                </button>
              ))}
            </div>
          ) : (
            <div className="rounded-2xl bg-slate-50 dark:bg-[#161b24] border border-slate-200 dark:border-white/[0.08] p-4 text-center text-[13px] text-slate-600 dark:text-slate-400">
              History opened on your Mac, but no individual chat items were listed in Accessibility. Tap the preview above to inspect, or type a chat title below.
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (manualChatTitle.trim()) {
                void handleIdeSwitchChat({ title: manualChatTitle.trim() });
              }
            }}
            className="flex items-center gap-2 pt-1"
          >
            <input
              type="text"
              value={manualChatTitle}
              onChange={(e) => setManualChatTitle(e.target.value)}
              placeholder="Switch by chat title…"
              className="flex-1 h-12 rounded-xl bg-slate-50 border border-slate-300 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#06080c] dark:border-white/[0.12] dark:text-white dark:placeholder:text-slate-500"
            />
            <button
              type="submit"
              disabled={!manualChatTitle.trim() || Boolean(ideBusy)}
              className="h-12 px-4 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950 font-semibold text-[14px] disabled:opacity-40 shrink-0"
            >
              Open
            </button>
          </form>

          <button
            type="button"
            disabled={Boolean(ideBusy)}
            onClick={() => void handleIdeListChats()}
            className="w-full min-h-[44px] rounded-xl bg-slate-100 border border-slate-200 text-slate-700 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-300 text-[13px] font-semibold flex items-center justify-center gap-1.5"
          >
            <RefreshCw className={`w-4 h-4 ${ideBusy === 'list-chats' ? 'animate-spin' : ''}`} />
            Refresh Chat List
          </button>
        </div>
      </BottomSheet>

      {/* Safe Mobile Confirmation for Closing App */}
      <ConfirmSheet
        open={showCloseConfirm}
        onClose={() => setShowCloseConfirm(false)}
        onConfirm={() => void handleCloseConfirmed()}
        title={`Close ${windowEntry.app}?`}
        description={`Steward will quit or close "${windowEntry.title || windowEntry.app}" on your host machine. Any unsaved work in that app may be lost.`}
        confirmLabel={`Close ${windowEntry.app}`}
        destructive
        busy={closing}
      />
    </div>
  );
};
