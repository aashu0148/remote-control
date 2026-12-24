import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AppWindow,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bot,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  Globe,
  History,
  Loader2,
  MessageSquarePlus,
  Monitor,
  MoreHorizontal,
  Paperclip,
  PauseCircle,
  Plus,
  Radio,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import { api, relativeTimeAgo } from '../api';
import { type VsCodePanelOption, useAppRoute, useRouter } from '../router';
import { reconcileStructuredOutput } from '../stateSync';
import type {
  AgentTask,
  ChatMessage,
  ControlStatus,
  IdeActionResult,
  IdeChatItem,
  StructuredOutput,
  WindowEntry,
} from '../types';
import { BottomSheet, ConfirmSheet } from './BottomSheet';
import { MarkdownView } from './MarkdownView';
import { WindowConversationView } from './WindowConversationView';
import {
  AttachMediaSheet,
  MessageAttachmentsGrid,
  PendingAttachmentsBar,
  useMediaAttachments,
} from './MediaAttachments';
import { HandsFreeVoiceDock, useHandsFreeVoice } from './HandsFreeVoiceDock';
import { useVoiceInput, VoiceMicButton, VoiceRecordingPill } from './VoiceInputButton';

interface Props {
  windowEntry: WindowEntry;
  windows: WindowEntry[];
  messages: ChatMessage[];
  control: ControlStatus | null;
  managedTask?: AgentTask | null;
  onOpenTask?: (taskId: string) => void;
  onSelectWindow: (win: WindowEntry) => void;
  onResumeControl: () => void;
  onBack: () => void;
  onOpenLiveView: (win: WindowEntry) => void;
  onClosed: () => void;
  onPreviewImage: (url: string, caption: string) => void;
  onNotify?: (title: string, body: string) => void;
  voiceEnabled?: boolean;
  handsFreeMode?: boolean;
  handsFreeMuted?: boolean;
  onHandsFreeMutedChange?: (muted: boolean) => void;
  onOpenVoiceSetup?: () => void;
}

const IDE_QUICK_ACTION_KINDS = new Set(['antigravity', 'vscode', 'cursor', 'conductor', 'claude', 'codex']);

function isIdeQuickActionWindow(win: WindowEntry): boolean {
  return IDE_QUICK_ACTION_KINDS.has(win.agentKind);
}

function smallWindowIcon(win: WindowEntry) {
  if (win.agentKind === 'terminal') {
    return <Terminal className="w-4 h-4 text-slate-600 dark:text-slate-300 shrink-0" />;
  }
  const appLower = win.app.toLowerCase();
  if (appLower.includes('chrome') || appLower.includes('safari') || appLower.includes('arc') || appLower.includes('firefox')) {
    return <Globe className="w-4 h-4 text-slate-600 dark:text-slate-300 shrink-0" />;
  }
  if (win.isAgentApp) {
    return <Bot className="w-4 h-4 text-slate-700 dark:text-slate-200 shrink-0" />;
  }
  return <AppWindow className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />;
}

function statusDotColor(status: WindowEntry['status']): string {
  switch (status) {
    case 'waiting_for_input':
      return 'bg-amber-500';
    case 'error':
      return 'bg-rose-500';
    case 'working':
      return 'bg-emerald-500';
    case 'unknown':
      return 'bg-slate-300 dark:bg-slate-600';
    default:
      return 'bg-slate-400 dark:bg-slate-500';
  }
}

export const WindowDetail: React.FC<Props> = React.memo(({
  windowEntry,
  windows,
  messages,
  control,
  managedTask,
  onOpenTask,
  onSelectWindow,
  onResumeControl,
  onBack,
  onOpenLiveView,
  onClosed,
  onPreviewImage,
  onNotify,
  voiceEnabled = false,
  handsFreeMode = false,
  handsFreeMuted,
  onHandsFreeMutedChange,
  onOpenVoiceSetup,
}) => {
  const router = useRouter();
  const route = useAppRoute();
  const showCloseConfirm = route.sheet?.kind === 'close-window';
  const showWindowSwitcher = route.sheet?.kind === 'window-switcher';
  const showActionsSheet = route.sheet?.kind === 'window-actions';
  const showHistorySheet = route.sheet?.kind === 'window-history';
  const attachSheetOpen = route.sheet?.kind === 'attach';
  const vsCodePanel: VsCodePanelOption = route.page.kind === 'window' ? route.page.vsCodePanel : 'auto';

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
  const [copiedOutput, setCopiedOutput] = useState(false);
  const [closing, setClosing] = useState(false);
  const [localHandsFreeMuted, setLocalHandsFreeMuted] = useState(false);
  const effectiveHandsFreeMuted = handsFreeMuted ?? localHandsFreeMuted;
  const setEffectiveHandsFreeMuted = onHandsFreeMutedChange ?? setLocalHandsFreeMuted;
  const handsFreeChainRef = useRef<Promise<void>>(Promise.resolve());
  const windowVoiceSendRef = useRef<(t: string) => Promise<void>>(async () => undefined);

  const isPaused = Boolean(control && control.state !== 'active');
  const media = useMediaAttachments((err) => setActionError(err));
  const voice = useVoiceInput({
    enabled: voiceEnabled && !handsFreeMode,
    onTranscript: (text) => {
      setActionError(null);
      setDraft((prev) => {
        const trimmed = prev.trimEnd();
        return trimmed ? `${trimmed} ${text}` : text;
      });
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
        el.focus();
      });
    },
    onError: (err) => setActionError(err),
  });

  const handsFree = useHandsFreeVoice({
    active: handsFreeMode && voiceEnabled && !isPaused,
    muted: effectiveHandsFreeMuted,
    onMutedChange: setEffectiveHandsFreeMuted,
    onUtterance: (text) => {
      handsFreeChainRef.current = handsFreeChainRef.current
        .then(() => windowVoiceSendRef.current(text))
        .catch(() => undefined);
    },
    onError: (err) => setActionError(err),
  });

  // IDE quick action states
  const [ideBusy, setIdeBusy] = useState<null | 'new-chat' | 'list-chats' | 'switch-chat' | 'send-message'>(null);
  const vsCodePanelRef = useRef<VsCodePanelOption>(vsCodePanel);
  vsCodePanelRef.current = vsCodePanel;
  const selectVsCodePanel = (panel: VsCodePanelOption) => {
    vsCodePanelRef.current = panel;
    router.updatePageMinor((page) => (page.kind === 'window' ? { ...page, vsCodePanel: panel } : page));
  };
  const [chatHistory, setChatHistory] = useState<IdeChatItem[]>([]);
  const [historyShotUrl, setHistoryShotUrl] = useState<string | null>(null);
  const [activeChatTitle, setActiveChatTitle] = useState<string | null>(null);
  const [manualChatTitle, setManualChatTitle] = useState('');
  const [liveReplyWatch, setLiveReplyWatch] = useState(false);
  const historyAutoLoadedForRef = useRef<string | null>(null);

  const activeWindowIdRef = useRef<string>(windowEntry.id);
  const windowEntryRef = useRef<WindowEntry>(windowEntry);
  windowEntryRef.current = windowEntry;
  const requestSeqRef = useRef<number>(0);
  const lastLoadAtRef = useRef<number>(0);
  const prevPausedRef = useRef<boolean>(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const outputBottomRef = useRef<HTMLDivElement | null>(null);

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
      setOutput((prev) => reconcileStructuredOutput(prev, res));
    } catch (err) {
      if (!isStillCurrent(winId, seq)) return;
      setActionError(err instanceof Error ? err.message : 'Could not read window output');
    } finally {
      if (isStillCurrent(winId, seq)) setLoading(false);
    }
  }, []);

  const switchAndCaptureWindow = useCallback(
    async (win: WindowEntry, seq: number) => {
      setSwitching(true);
      setFocusError(null);
      setActionError(null);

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
            setOutput((prev) => reconcileStructuredOutput(prev, res.output!));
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

  useEffect(() => {
    const seq = ++requestSeqRef.current;
    activeWindowIdRef.current = windowEntry.id;
    setOutput(null);
    setScreenshotUrl(null);
    setScreenshotCapturedAt(null);
    setFocusError(null);
    setActionError(null);
    setChatHistory([]);
    setHistoryShotUrl(null);
    setActiveChatTitle(null);
    setLiveReplyWatch(false);
    historyAutoLoadedForRef.current = null;
    setLoading(true);
    media.clearAll();
    void switchAndCaptureWindow(windowEntry, seq);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [windowEntry.id]);

  useEffect(() => {
    if (prevPausedRef.current && !isPaused) {
      const seq = ++requestSeqRef.current;
      void switchAndCaptureWindow(windowEntryRef.current, seq);
    }
    prevPausedRef.current = isPaused;
  }, [isPaused, switchAndCaptureWindow]);

  useEffect(() => {
    if (messages.length > 0 && !switching) {
      void loadOutput(windowEntry.id, requestSeqRef.current, false);
    }
  }, [messages.length, switching, windowEntry.id, loadOutput]);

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
        setOutput((prev) => reconcileStructuredOutput(prev, out));
        if (ticks % 2 === 0 && !isPaused) {
          const shot = await api.screenshotWindow(winId).catch(() => null);
          if (shot && isStillCurrent(winId, seq)) {
            setScreenshotUrl(shot.url);
            setScreenshotCapturedAt(shot.capturedAt || new Date().toISOString());
          }
        }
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
    el.style.height = `${Math.min(120, Math.max(40, el.scrollHeight))}px`;
  };

  const applyIdeActionResult = (res: IdeActionResult, winId: string, seq: number) => {
    if (!isStillCurrent(winId, seq)) return;
    if (res.screenshotUrl) {
      setScreenshotUrl(res.screenshotUrl);
      setScreenshotCapturedAt(new Date().toISOString());
    }
    if (res.output) {
      setOutput((prev) => reconcileStructuredOutput(prev, res.output!));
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
    router.closeSheet();
    const winId = windowEntry.id;
    const seq = requestSeqRef.current;
    setIdeBusy('new-chat');
    setActionError(null);
    try {
      const res = await api.ideAction(winId, {
        action: 'new-chat',
        panel: windowEntry.agentKind === 'vscode' ? vsCodePanelRef.current : undefined,
        captureScreenshot: true,
      });
      if (!isStillCurrent(winId, seq)) return;
      applyIdeActionResult(res, winId, seq);
      setActiveChatTitle('New Chat');
      onNotify?.('New Chat Opened', res.detail || `Started a new chat in ${windowEntry.app}`);
    } catch (err) {
      if (!isStillCurrent(winId, seq)) return;
      const msg = err instanceof Error ? err.message : 'Could not start a new chat';
      setActionError(msg);
      onNotify?.('New Chat Failed', msg);
    } finally {
      if (isStillCurrent(winId, seq)) setIdeBusy(null);
    }
  };

  const handleIdeListChats = async (fromSheet = true) => {
    if (ideBusy) return;
    if (fromSheet && showActionsSheet) {
      router.openSheet({ kind: 'window-history' }, { replace: true });
    } else if (!showHistorySheet) {
      router.openSheet({ kind: 'window-history' });
    }
    const winId = windowEntry.id;
    const seq = requestSeqRef.current;
    historyAutoLoadedForRef.current = winId;
    setIdeBusy('list-chats');
    setActionError(null);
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
    } catch (err) {
      if (!isStillCurrent(winId, seq)) return;
      const msg = err instanceof Error ? err.message : 'Could not open chat history';
      setActionError(msg);
      onNotify?.('Chat History Failed', msg);
    } finally {
      if (isStillCurrent(winId, seq)) setIdeBusy(null);
    }
  };

  // Auto-load chat history if cold-loaded directly onto ?sheet=window-history
  useEffect(() => {
    if (
      showHistorySheet &&
      supportsIdeActions &&
      !isPaused &&
      !ideBusy &&
      chatHistory.length === 0 &&
      !historyShotUrl &&
      historyAutoLoadedForRef.current !== windowEntry.id
    ) {
      void handleIdeListChats(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showHistorySheet, supportsIdeActions, isPaused, windowEntry.id]);

  const handleIdeSwitchChat = async (chat: { title: string; index?: number }) => {
    if (ideBusy) return;
    const winId = windowEntry.id;
    const seq = requestSeqRef.current;
    setIdeBusy('switch-chat');
    setActionError(null);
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
      router.closeSheet();
      setManualChatTitle('');
      onNotify?.('Chat Switched', res.detail || `Switched to "${chat.title}"`);
    } catch (err) {
      if (!isStillCurrent(winId, seq)) return;
      const msg = err instanceof Error ? err.message : `Could not switch to "${chat.title}"`;
      setActionError(msg);
      onNotify?.('Switch Chat Failed', msg);
    } finally {
      if (isStillCurrent(winId, seq)) setIdeBusy(null);
    }
  };

  const sendMessage = async (text: string, useComposerAttachments = true, skipBusyGuard = false) => {
    const trimmed = text.trim();
    const attachmentIds = useComposerAttachments ? media.readyIds : [];
    if (
      (!trimmed && attachmentIds.length === 0) ||
      (!skipBusyGuard && (sending || Boolean(ideBusy))) ||
      (useComposerAttachments && media.isUploading)
    ) {
      return;
    }
    const winId = windowEntry.id;
    const seq = requestSeqRef.current;
    setSending(true);
    setActionError(null);
    try {
      if (supportsIdeActions) {
        setIdeBusy('send-message');
        const res = await api.ideAction(winId, {
          action: 'send-message',
          panel: windowEntry.agentKind === 'vscode' ? vsCodePanelRef.current : undefined,
          message: trimmed,
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          captureScreenshot: true,
        });
        if (!isStillCurrent(winId, seq)) return;
        applyIdeActionResult(res, winId, seq);
        setDraft('');
        if (useComposerAttachments && attachmentIds.length > 0) media.clearAll();
        if (textareaRef.current) textareaRef.current.style.height = '40px';
        onNotify?.('Delivered', res.detail || `Sent to ${windowEntry.app}`);
        setLiveReplyWatch(true);
      } else {
        await api.relayToWindow(winId, trimmed, false, attachmentIds.length > 0 ? attachmentIds : undefined);
        if (!isStillCurrent(winId, seq)) return;
        setDraft('');
        if (useComposerAttachments && attachmentIds.length > 0) media.clearAll();
        if (textareaRef.current) textareaRef.current.style.height = '40px';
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

  windowVoiceSendRef.current = async (text: string) => {
    await sendMessage(text, false, true);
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
      onClosed();
    } catch (err) {
      router.closeSheet();
      setActionError(err instanceof Error ? err.message : 'Failed to close window');
    } finally {
      setClosing(false);
    }
  };

  const handleCopyOutput = () => {
    const text = output?.conversation?.cleanText || output?.cleanText || output?.markdown;
    if (!text) return;
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopiedOutput(true);
        window.setTimeout(() => setCopiedOutput(false), 1600);
      })
      .catch(() => undefined);
  };

  const handleRefreshOutputOnly = useCallback(() => {
    const winId = activeWindowIdRef.current;
    const seq = requestSeqRef.current;
    void loadOutput(winId, seq, true);
  }, [loadOutput]);

  const handleJumpToLatest = () => {
    outputBottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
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
  const headerSubtitle =
    activeChatTitle ||
    output?.conversation?.chatTitle ||
    [windowEntry.projectName, windowEntry.gitBranch].filter(Boolean).join(' · ') ||
    windowEntry.title;

  const copyableText = output?.conversation?.cleanText || output?.cleanText || '';
  const messageCount = output?.conversation?.messages.length ?? 0;
  const isTerminalOutput = output?.conversation?.mode === 'terminal';

  const quickReplies =
    effectiveStatus === 'waiting_for_input'
      ? ['Yes, go ahead', 'Approve', 'Skip this step', 'Stop here']
      : effectiveStatus === 'error'
        ? ['Fix the error and retry', 'Explain the error', 'Revert last change']
        : [];

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#f5f6f8] dark:bg-[#090b0f]">
      {/* Single Clean 52px Top Bar */}
      <header className="safe-top shrink-0 px-3 pb-2.5 bg-[#f5f6f8]/92 dark:bg-[#090b0f]/92 backdrop-blur-xl border-b border-slate-200/70 dark:border-white/[0.06] flex items-center gap-1.5">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to Now"
          className="w-11 h-11 -ml-1 rounded-xl active:bg-slate-200/70 dark:active:bg-white/[0.06] text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        <button
          type="button"
          onClick={() => router.openSheet({ kind: 'window-switcher' })}
          className="min-h-[44px] flex-1 min-w-0 px-1.5 py-1 rounded-xl active:bg-slate-200/60 dark:active:bg-white/[0.06] text-left transition"
        >
          <div className="flex items-center gap-1.5">
            <span className={`w-2 h-2 rounded-full shrink-0 ${statusDotColor(effectiveStatus)}`} />
            <span className="text-[15.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate leading-tight">
              {windowEntry.app}
            </span>
            <ChevronDown className="w-3.5 h-3.5 text-slate-400 dark:text-[#687182] shrink-0" />
          </div>
          {headerSubtitle && (
            <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4] truncate leading-tight mt-0.5">
              {headerSubtitle}
            </div>
          )}
        </button>

        <button
          type="button"
          onClick={() => onOpenLiveView(windowEntry)}
          className="h-11 px-3 rounded-xl bg-white border border-slate-200/80 active:bg-slate-100 text-slate-900 dark:bg-[#12151c] dark:border-white/[0.08] dark:active:bg-[#181c26] dark:text-[#f4f6fa] text-[13px] font-semibold flex items-center gap-1.5 shrink-0 transition active:scale-95"
        >
          <span className="w-2 h-2 rounded-full bg-emerald-500" />
          <span>Live</span>
        </button>

        <button
          type="button"
          onClick={() => router.openSheet({ kind: 'window-actions' })}
          aria-label="Window actions"
          className="w-11 h-11 rounded-xl bg-white border border-slate-200/80 active:bg-slate-100 text-slate-700 dark:bg-[#12151c] dark:border-white/[0.08] dark:active:bg-[#181c26] dark:text-slate-300 flex items-center justify-center shrink-0 transition active:scale-95"
        >
          {ideBusy ? <Loader2 className="w-4 h-4 animate-spin text-emerald-500" /> : <MoreHorizontal className="w-5 h-5" />}
        </button>
      </header>

      {/* Scrollable Body: Managed Task Link + Screen Peek + Structured Conversation Output */}
      <div className="flex-1 min-h-0 min-w-0 scroll-y-touch overflow-x-hidden px-4 py-4 space-y-4">
        {managedTask && onOpenTask && (
          <button
            type="button"
            data-window-managed-task={managedTask.shortId}
            data-window-managed-status={managedTask.status}
            data-window-managed-progress={managedTask.progress}
            onClick={() => onOpenTask(managedTask.id)}
            className="w-full min-h-[54px] px-3.5 py-2.5 rounded-2xl bg-white border border-emerald-500/25 active:bg-slate-50 dark:bg-[#12151c] dark:border-emerald-500/25 dark:active:bg-[#181c26] text-left transition space-y-1.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    managedTask.isChecking
                      ? 'bg-emerald-500 live-pulse-dot'
                      : managedTask.status === 'blocked'
                        ? 'bg-rose-500'
                        : managedTask.status === 'waiting_user'
                          ? 'bg-amber-500'
                          : 'bg-emerald-500'
                  }`}
                />
                <span className="text-[12px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums shrink-0">
                  {managedTask.shortId}
                </span>
                <span className="text-[13.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
                  {managedTask.title}
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <span className="text-[12.5px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                  {managedTask.status === 'completed'
                    ? 'Done · 100%'
                    : managedTask.isChecking
                      ? `Checking · ${managedTask.progress}%`
                      : `${managedTask.progress}%`}
                </span>
                <ChevronRight className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              </div>
            </div>
            {managedTask.lastSummary && (
              <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4] truncate">
                {managedTask.lastSummary}
              </div>
            )}
            <div className="h-1 w-full rounded-full bg-slate-100 dark:bg-[#1e2330] overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  managedTask.status === 'blocked'
                    ? 'bg-rose-500'
                    : managedTask.status === 'waiting_user'
                      ? 'bg-amber-500'
                      : 'bg-emerald-500'
                }`}
                style={{ width: `${Math.max(4, managedTask.progress)}%` }}
              />
            </div>
          </button>
        )}

        {/* Focus / Switch Error */}
        {focusError && (
          <div className="rounded-2xl bg-rose-50 border border-rose-200 text-rose-900 dark:bg-rose-500/12 dark:border-rose-500/30 dark:text-rose-200 p-3.5 space-y-2.5">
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
              className="min-h-[44px] w-full rounded-xl bg-rose-600 active:bg-rose-700 text-white font-semibold text-[14px] flex items-center justify-center gap-1.5"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Retry Switch to {windowEntry.app}</span>
            </button>
          </div>
        )}

        {/* Compact Live Screen Peek Row */}
        <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-2.5 flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              if (screenshotUrl) {
                onPreviewImage(screenshotUrl, `${windowEntry.app} — ${windowEntry.title}`);
              } else if (!isPaused) {
                void handleScreenshot(true);
              }
            }}
            className="relative w-[84px] h-[54px] rounded-xl bg-slate-900 border border-slate-200/50 dark:border-white/[0.08] overflow-hidden shrink-0 flex items-center justify-center active:opacity-85"
            aria-label="Zoom window screenshot"
          >
            {switching && !screenshotUrl ? (
              <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />
            ) : screenshotUrl ? (
              <img
                src={screenshotUrl}
                alt={`${windowEntry.app} preview`}
                className="w-full h-full object-cover object-top"
              />
            ) : (
              <Monitor className="w-4 h-4 text-slate-500" />
            )}
          </button>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-slate-950 dark:text-[#f4f6fa]">
              <span className="truncate">
                {switching
                  ? `Switching to ${windowEntry.app}…`
                  : focusVerified
                    ? 'Focused on Mac'
                    : isPaused
                      ? 'Paused Preview'
                      : 'Window Preview'}
              </span>
              {screenshotCapturedAt && (
                <span className="text-[12px] font-normal text-slate-400 dark:text-[#687182] tabular-nums shrink-0">
                  · {relativeTimeAgo(screenshotCapturedAt)}
                </span>
              )}
            </div>
            <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4] truncate mt-0.5">
              {liveReplyWatch
                ? 'Auto-watching for live reply'
                : screenshotUrl
                  ? 'Tap preview to zoom'
                  : isPaused
                    ? 'Resume Steward to capture screen'
                    : 'Tap refresh to capture screen'}
            </div>
          </div>

          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            disabled={loading || capturingShot || switching}
            aria-label="Refresh screen and output"
            className="w-11 h-11 rounded-xl bg-[#f5f6f8] active:bg-slate-200 text-slate-600 dark:bg-[#181c26] dark:active:bg-[#222836] dark:text-slate-300 flex items-center justify-center shrink-0 disabled:opacity-40"
          >
            <RefreshCw className={`w-4 h-4 ${loading || capturingShot ? 'animate-spin text-emerald-500' : ''}`} />
          </button>
        </div>

        {/* Action Error */}
        {actionError && (
          <div className="rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 dark:bg-rose-500/12 dark:border-rose-500/30 dark:text-rose-200 px-3.5 py-2.5 text-[13px] flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <span>{actionError}</span>
          </div>
        )}

        {/* Waiting for Reply Highlight */}
        {output?.waitingPrompt && (
          <div className="rounded-[18px] bg-amber-50 border border-amber-300/80 dark:bg-amber-500/[0.09] dark:border-amber-500/28 px-4 py-3.5 space-y-1">
            <div className="text-[12px] font-semibold text-amber-700 dark:text-amber-400">
              Waiting for your reply
            </div>
            <div className="text-[14.5px] text-slate-950 dark:text-[#f4f6fa] leading-relaxed">
              {output.waitingPrompt}
            </div>
          </div>
        )}

        {/* Error Highlight */}
        {output?.errorSummary && (
          <div className="rounded-[18px] bg-rose-50 border border-rose-200 dark:bg-rose-500/12 dark:border-rose-500/30 px-4 py-3.5 space-y-1">
            <div className="text-[12px] font-semibold text-rose-700 dark:text-rose-400">
              Error detected
            </div>
            <div className="text-[14.5px] text-rose-950 dark:text-rose-100 leading-relaxed">
              {output.errorSummary}
            </div>
          </div>
        )}

        {/* Structured Conversation Output */}
        <section className="min-w-0 max-w-full space-y-2.5">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4] truncate">
                {isTerminalOutput ? 'Terminal Output' : 'Latest Output'}
              </span>
              {liveReplyWatch && (
                <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-emerald-700 dark:text-emerald-400 shrink-0">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  <span>Live</span>
                </span>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {messageCount >= 3 && (
                <button
                  type="button"
                  onClick={handleJumpToLatest}
                  className="min-h-[44px] -my-2 px-2 text-[12.5px] font-medium text-slate-500 active:text-slate-900 dark:text-[#9ba3b4] dark:active:text-white flex items-center gap-1"
                >
                  <ArrowDown className="w-3.5 h-3.5" />
                  <span>Latest</span>
                </button>
              )}

              {(copyableText || (output?.markdown && !output.markdown.startsWith('_'))) && (
                <button
                  type="button"
                  onClick={handleCopyOutput}
                  className="min-h-[44px] -my-2 px-2 text-[13px] font-medium text-slate-500 active:text-slate-900 dark:text-[#9ba3b4] dark:active:text-white flex items-center gap-1.5"
                >
                  {copiedOutput ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      <span className="text-emerald-700 dark:text-emerald-400">Copied</span>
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
          </div>

          <WindowConversationView
            output={output}
            loading={loading}
            appName={windowEntry.app}
            onRefresh={handleRefreshOutputOnly}
          />
          <div ref={outputBottomRef} />
        </section>

        {/* Recent Relayed Messages */}
        {messages.length > 0 && (
          <section className="pt-4 border-t border-slate-200/70 dark:border-white/[0.06] space-y-3">
            <div className="text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
              Recent Replies
            </div>
            {messages.map((m) => {
              const isUser = m.role === 'user';
              return (
                <div key={m.id} className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}>
                  {isUser ? (
                    <div className="max-w-[85%] space-y-2">
                      {m.attachments && m.attachments.length > 0 && (
                        <MessageAttachmentsGrid
                          attachments={m.attachments}
                          isUser
                          onPreviewImage={onPreviewImage}
                        />
                      )}
                      {m.markdown.trim() && (
                        <div className="rounded-[18px] rounded-br-[4px] bg-[#e6f7f0] text-[#064e3b] dark:bg-[#182722] dark:text-[#ecfdf5] px-3.5 py-2.5">
                          <MarkdownView content={m.markdown} />
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="w-full px-0.5 py-1 text-slate-900 dark:text-[#f4f6fa]">
                      <div className="flex items-start gap-2">
                        {m.deliveryConfirmed && (
                          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-1" />
                        )}
                        <div className="min-w-0 flex-1">
                          <MarkdownView content={m.markdown} />
                        </div>
                      </div>

                      {m.attachments && m.attachments.length > 0 && (
                        <div className="mt-2.5">
                          <MessageAttachmentsGrid attachments={m.attachments} onPreviewImage={onPreviewImage} />
                        </div>
                      )}

                      {m.screenshotUrl && (
                        <button
                          type="button"
                          onClick={() => onPreviewImage(m.screenshotUrl!, `${windowEntry.app} Snapshot`)}
                          className="mt-2.5 block w-full overflow-hidden rounded-xl border border-slate-200/80 dark:border-white/[0.08] text-left active:opacity-90"
                        >
                          <img
                            src={m.screenshotUrl}
                            alt="Window screenshot"
                            loading="lazy"
                            decoding="async"
                            className="w-full block"
                          />
                          <div className="px-3 py-1.5 bg-[#f5f6f8] text-slate-500 dark:bg-[#12151c] dark:text-[#9ba3b4] text-[12px]">
                            Tap to zoom
                          </div>
                        </button>
                      )}
                    </div>
                  )}
                  <span className="text-[11.5px] text-slate-400 dark:text-[#687182] mt-1 px-1 tabular-nums">
                    {relativeTimeAgo(m.timestamp)}
                  </span>
                </div>
              );
            })}
          </section>
        )}
      </div>

      {/* Thumb-Zone Bottom Composer */}
      <div className="shrink-0 bg-white/92 dark:bg-[#0b0d12]/92 backdrop-blur-xl border-t border-slate-200/70 dark:border-white/[0.06] safe-bottom">
        {isPaused && (
          <div className="px-4 py-2 bg-amber-50 border-b border-amber-200/80 dark:bg-amber-500/10 dark:border-amber-500/20 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[13px] text-amber-900 dark:text-amber-200 min-w-0">
              <PauseCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span className="truncate">Paused (read-only)</span>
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

        {/* Contextual quick replies only when waiting or error */}
        {quickReplies.length > 0 && !isPaused && (
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar px-3.5 pt-2.5 pb-0.5">
            {quickReplies.map((chip) => (
              <button
                key={chip}
                type="button"
                disabled={sending || Boolean(ideBusy)}
                onClick={() => void sendMessage(chip, false)}
                className="min-h-[44px] px-3.5 rounded-full bg-[#f5f6f8] border border-slate-200/80 active:bg-slate-200 text-slate-800 dark:bg-[#12151c] dark:border-white/[0.08] dark:active:bg-[#181c26] dark:text-[#f4f6fa] text-[13px] font-medium shrink-0 disabled:opacity-40 transition"
              >
                {chip}
              </button>
            ))}
          </div>
        )}

        {handsFreeMode ? (
          <div className="px-3 py-2.5">
            <HandsFreeVoiceDock
              handsFree={handsFree}
              voiceEnabled={voiceEnabled}
              isPaused={isPaused}
              onOpenVoiceSetup={onOpenVoiceSetup}
            />
          </div>
        ) : (
          <>
            {media.items.length > 0 && (
              <div className="px-3.5 pt-2">
                <PendingAttachmentsBar
                  items={media.items}
                  onRemove={media.removeItem}
                  onRetry={media.retryItem}
                  onPreviewImage={onPreviewImage}
                />
              </div>
            )}

            <VoiceRecordingPill voice={voice} />

            <form onSubmit={handleRelay} className="px-3 py-2.5 flex items-end gap-1.5">
              <button
                type="button"
                onClick={() => router.openSheet({ kind: 'window-actions' })}
                aria-label="More window actions"
                className="w-11 h-11 rounded-full bg-[#f5f6f8] border border-slate-200/80 active:bg-slate-200 text-slate-600 dark:bg-[#12151c] dark:border-white/[0.08] dark:active:bg-[#181c26] dark:text-slate-300 flex items-center justify-center shrink-0 transition active:scale-95"
              >
                <Plus className="w-5 h-5" />
              </button>

              <button
                type="button"
                onClick={() => router.openSheet({ kind: 'attach' })}
                disabled={sending || Boolean(ideBusy) || isPaused}
                aria-label="Attach media to inject"
                className={`w-11 h-11 rounded-full border flex items-center justify-center shrink-0 transition active:scale-95 disabled:opacity-40 ${
                  media.items.length > 0
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-500/15 dark:border-emerald-500/30 dark:text-emerald-400'
                    : 'bg-[#f5f6f8] border-slate-200/80 active:bg-slate-200 text-slate-600 dark:bg-[#12151c] dark:border-white/[0.08] dark:active:bg-[#181c26] dark:text-slate-300'
                }`}
              >
                <Paperclip className="w-4 h-4" />
              </button>

              <textarea
                ref={textareaRef}
                rows={1}
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  resizeTextarea();
                }}
                onPaste={media.handlePaste}
                enterKeyHint="enter"
                placeholder={media.items.length > 0 ? `Add note for ${windowEntry.app}…` : `Message ${windowEntry.app}…`}
                className="flex-1 min-h-[44px] max-h-[120px] rounded-[22px] bg-[#f5f6f8] border border-slate-200/90 px-3.5 py-2.5 text-[16px] leading-snug text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#12151c] dark:border-white/[0.08] dark:text-white dark:placeholder:text-[#687182] dark:focus:border-emerald-500 resize-none"
              />

              <VoiceMicButton
                voice={voice}
                enabled={voiceEnabled}
                disabled={media.isUploading || isPaused}
                variant="bordered"
              />

              <button
                type="submit"
                disabled={sending || Boolean(ideBusy) || media.isUploading || voice.state === 'transcribing' || (!draft.trim() && media.readyIds.length === 0) || isPaused}
                aria-label="Send to window"
                className="w-11 h-11 rounded-full bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-95 disabled:opacity-35 flex items-center justify-center shrink-0 transition"
              >
                {sending || media.isUploading ? <Loader2 className="w-5 h-5 animate-spin" /> : <ArrowUp className="w-5 h-5" />}
              </button>
            </form>
          </>
        )}
      </div>

      {/* Attach Media Bottom Sheet for direct window injection */}
      <AttachMediaSheet
        open={attachSheetOpen}
        onClose={() => router.closeSheet()}
        onFilesSelected={media.addFiles}
        subtitle={`Inject screenshots, photos, or files directly into ${windowEntry.app}`}
      />

      {/* Window Actions Bottom Sheet (IDE Quick Actions + Info + Safely Separated Close) */}
      <BottomSheet
        open={showActionsSheet}
        onClose={() => router.closeSheet()}
        title={`${windowEntry.app} Actions`}
        subtitle={windowEntry.projectPath || windowEntry.title}
      >
        <div className="space-y-4">
          {supportsIdeActions && windowEntry.agentKind === 'vscode' && (
            <div className="space-y-1.5">
              <div className="text-[12.5px] font-medium text-slate-500 dark:text-[#9ba3b4]">Target Panel</div>
              <div className="grid grid-cols-3 gap-1 p-1 rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26]">
                {(
                  [
                    { id: 'auto', label: 'Auto' },
                    { id: 'claude', label: 'Claude' },
                    { id: 'codex', label: 'Codex' },
                  ] as const
                ).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => selectVsCodePanel(p.id)}
                    className={`min-h-[44px] rounded-xl text-[13px] font-semibold transition ${
                      vsCodePanel === p.id
                        ? 'bg-white text-slate-950 shadow-xs dark:bg-[#252b3b] dark:text-white dark:shadow-none'
                        : 'text-slate-600 dark:text-[#9ba3b4]'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="rounded-[18px] bg-[#f5f6f8] dark:bg-[#181c26] divide-y divide-slate-200/70 dark:divide-white/[0.06] overflow-hidden">
            {supportsIdeActions && (
              <>
                <button
                  type="button"
                  disabled={Boolean(ideBusy) || isPaused}
                  onClick={() => void handleIdeNewChat()}
                  className="w-full min-h-[52px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-200/70 dark:active:bg-[#222836] disabled:opacity-45"
                >
                  <MessageSquarePlus className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa] flex-1">
                    New Chat in {windowEntry.app}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={Boolean(ideBusy) || isPaused}
                  onClick={() => void handleIdeListChats()}
                  className="w-full min-h-[52px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-200/70 dark:active:bg-[#222836] disabled:opacity-45"
                >
                  <History className="w-5 h-5 text-slate-600 dark:text-slate-300 shrink-0" />
                  <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa] flex-1">
                    Switch Past Chat
                  </span>
                  <ChevronRight className="w-4 h-4 text-slate-400" />
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => {
                setLiveReplyWatch((v) => !v);
                router.closeSheet();
                void handleRefreshAll();
              }}
              className="w-full min-h-[52px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-200/70 dark:active:bg-[#222836]"
            >
              <Radio className={`w-5 h-5 shrink-0 ${liveReplyWatch ? 'text-emerald-500 animate-pulse' : 'text-slate-600 dark:text-slate-300'}`} />
              <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa] flex-1">
                {liveReplyWatch ? 'Stop Watching Live Reply' : 'Watch for Live Reply'}
              </span>
            </button>

            <button
              type="button"
              disabled={capturingShot || switching}
              onClick={() => {
                router.closeSheet();
                void handleScreenshot(true);
              }}
              className="w-full min-h-[52px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-200/70 dark:active:bg-[#222836] disabled:opacity-45"
            >
              <Camera className="w-5 h-5 text-slate-600 dark:text-slate-300 shrink-0" />
              <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa] flex-1">
                Capture Full Screenshot
              </span>
            </button>
          </div>

          {windowEntry.projectPath && (
            <div className="px-2 flex items-center gap-2 text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
              <Folder className="w-4 h-4 shrink-0" />
              <span className="font-mono truncate">{windowEntry.projectPath}</span>
            </div>
          )}

          {/* Safely separated destructive action */}
          <button
            type="button"
            onClick={() => {
              router.openSheet({ kind: 'close-window' }, { replace: true });
            }}
            className="w-full h-12 rounded-2xl bg-rose-50 active:bg-rose-100 text-rose-700 dark:bg-rose-500/12 dark:active:bg-rose-500/20 dark:text-rose-300 font-semibold text-[15px] transition"
          >
            Close {windowEntry.app} Window…
          </button>
        </div>
      </BottomSheet>

      {/* Window Switcher Bottom Sheet */}
      <BottomSheet
        open={showWindowSwitcher}
        onClose={() => router.closeSheet()}
        title="Switch Window"
        subtitle="Focuses the selected window on your Mac"
      >
        <div className="rounded-[18px] bg-[#f5f6f8] dark:bg-[#181c26] divide-y divide-slate-200/70 dark:divide-white/[0.06] overflow-hidden">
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
                    router.closeSheet();
                    const seq = ++requestSeqRef.current;
                    void switchAndCaptureWindow(w, seq);
                  }
                }}
                className="w-full min-h-[56px] px-4 py-3 flex items-center justify-between gap-3 text-left active:bg-slate-200/70 dark:active:bg-[#222836] transition"
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <span className={`w-2 h-2 rounded-full shrink-0 ${statusDotColor(w.status)}`} />
                  {smallWindowIcon(w)}
                  <div className="min-w-0 flex-1">
                    <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
                      {w.app}
                    </div>
                    <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] truncate">
                      {w.projectName || w.title}
                      {w.onCurrentSpace === false ? ' · Other Desktop' : ''}
                    </div>
                  </div>
                </div>
                {selected && <Check className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />}
              </button>
            );
          })}
        </div>
      </BottomSheet>

      {/* Past Chats Bottom Sheet */}
      <BottomSheet
        open={showHistorySheet}
        onClose={() => router.closeSheet()}
        title={`${windowEntry.app} Past Chats`}
        subtitle="Tap a conversation to switch directly in this window"
      >
        <div className="space-y-3">
          {historyShotUrl && (
            <button
              type="button"
              onClick={() => onPreviewImage(historyShotUrl, `${windowEntry.app} Chat History`)}
              className="block w-full overflow-hidden rounded-xl border border-slate-200 dark:border-white/[0.08] text-left active:opacity-90"
            >
              <img src={historyShotUrl} alt="Chat history panel" className="w-full max-h-40 object-cover object-top block" />
              <div className="px-3 py-1.5 bg-[#f5f6f8] dark:bg-[#181c26] text-[12px] text-slate-500 dark:text-[#9ba3b4]">
                Live history view · tap to zoom
              </div>
            </button>
          )}

          {chatHistory.length > 0 ? (
            <div className="rounded-[18px] bg-[#f5f6f8] dark:bg-[#181c26] divide-y divide-slate-200/70 dark:divide-white/[0.06] overflow-hidden">
              {chatHistory.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={Boolean(ideBusy)}
                  onClick={() => void handleIdeSwitchChat({ title: item.title, index: item.index })}
                  className="w-full min-h-[52px] px-4 py-3 flex items-center justify-between gap-3 text-left active:bg-slate-200/70 dark:active:bg-[#222836] disabled:opacity-50"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[14.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">{item.title}</div>
                    {item.subtitle && (
                      <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4] truncate mt-0.5">{item.subtitle}</div>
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
            <div className="rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] p-4 text-center text-[13px] text-slate-600 dark:text-[#9ba3b4]">
              History opened on your Mac, but no chat items were readable automatically. Type a chat title below to switch.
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
              className="flex-1 h-12 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white dark:placeholder:text-slate-500"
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
            onClick={() => void handleIdeListChats(false)}
            className="w-full min-h-[44px] rounded-xl bg-[#f5f6f8] text-slate-700 dark:bg-[#181c26] dark:text-slate-300 text-[13px] font-semibold flex items-center justify-center gap-1.5"
          >
            <RefreshCw className={`w-4 h-4 ${ideBusy === 'list-chats' ? 'animate-spin' : ''}`} />
            <span>Refresh Chat List</span>
          </button>
        </div>
      </BottomSheet>

      {/* Destructive Close Confirmation */}
      <ConfirmSheet
        open={showCloseConfirm}
        onClose={() => router.closeSheet()}
        onConfirm={() => void handleCloseConfirmed()}
        title={`Close ${windowEntry.app}?`}
        description={`Steward will quit or close "${windowEntry.title || windowEntry.app}" on your Mac. Any unsaved work in that app may be lost.`}
        confirmLabel={`Close ${windowEntry.app}`}
        destructive
        busy={closing}
      />
    </div>
  );
});
WindowDetail.displayName = 'WindowDetail';
