import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  AudioLines,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Hash,
  ListChecks,
  Loader2,
  Paperclip,
  PauseCircle,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquarePen,
  X,
} from 'lucide-react';
import { api, relativeTimeAgo } from '../api';
import { useAppRoute, useRouter } from '../router';
import {
  DEFAULT_LIVE_CONFIG,
  type AgentTask,
  type ChatMessage,
  type ChatRunState,
  type ClientViewportContext,
  type ConfirmationRequest,
  type ControlStatus,
  type LiveConfig,
  type MediaAttachment,
  type PendingRecheckRequest,
  type QueuedChatItem,
  type SuggestedAction,
} from '../types';
import { BottomSheet, ConfirmSheet } from './BottomSheet';
import { ChatQueueBar } from './ChatQueueBar';
import { formatLiveSpeedBadge } from './LiveSpeedSheet';
import {
  LiveActivityCard,
  MessageTraceDrawer,
  TraceDetailSheet,
  findTraceItemInChannel,
} from './ChatTraceView';
import {
  InteractiveQuestionCard,
  ProactiveAlertsBlock,
  SuggestedActionsBar,
  TaskUpdatesBlock,
} from './InteractiveCards';
import { MarkdownView } from './MarkdownView';
import {
  AttachMediaSheet,
  MessageAttachmentsGrid,
  PendingAttachmentsBar,
  useMediaAttachments,
} from './MediaAttachments';
import {
  HandsFreeVoiceDock,
  matchInteractivePromptOption,
  parseHandsFreeConfirmationIntent,
  unlockHandsFreeAudioGesture,
  useHandsFreeVoice,
} from './HandsFreeVoiceDock';
import {
  isVoiceStopCommand,
  useVoiceInput,
  VoiceMicButton,
  VoiceRecordingPill,
} from './VoiceInputButton';

interface Props {
  messages: ChatMessage[];
  chatLoaded: boolean;
  showStarters: boolean;
  activeRun: ChatRunState | null;
  queue: QueuedChatItem[];
  connected: boolean;
  confirmations: ConfirmationRequest[];
  control: ControlStatus | null;
  tasks: AgentTask[];
  activeTaskContext: AgentTask | null;
  onSelectTaskContext: (task: AgentTask | null) => void;
  onOpenTask: (taskId: string) => void;
  onFocusWindow?: (windowId: string) => void;
  clientContext?: ClientViewportContext;
  onSyncChat: (messages: ChatMessage[], activeRun: ChatRunState | null, queue?: QueuedChatItem[]) => void;
  onQueueChanged: (queue: QueuedChatItem[]) => void;
  onResumeControl: () => void;
  onResolveConfirmation: (id: string, approve: boolean) => void;
  onRecheckPending?: (req?: PendingRecheckRequest) => void;
  onPreviewImage: (url: string, caption: string) => void;
  voiceEnabled?: boolean;
  liveConfig?: LiveConfig;
  handsFreeMuted?: boolean;
  onHandsFreeMutedChange?: (muted: boolean) => void;
  onToggleHandsFree?: () => void;
  onOpenVoiceSetup?: () => void;
  onResetSession?: () => void;
}

interface PromptOptions {
  taskContextId?: string;
  replyToMessageId?: string;
  selectedOptionIds?: string[];
  customAnswer?: string;
  useComposerAttachments?: boolean;
  recoveryAction?: 'continue' | 'retry';
  skipBusyGuard?: boolean;
  autoSteerIfQueued?: boolean;
}

const STARTER_PROMPTS = [
  {
    icon: ListChecks,
    label: 'Finish open tasks and tests',
    prompt: 'Keep working on my current project until the open tasks and tests are complete — ask me any quick clarifying questions first',
  },
  {
    icon: Sparkles,
    label: 'Catch me up',
    prompt: 'Summarize everything since I left',
  },
  {
    icon: Cpu,
    label: 'Check for blockers',
    prompt: 'Check all open coding agent windows and active tasks, identify any blockers, and suggest next steps',
  },
  {
    icon: Camera,
    label: 'Take a screenshot',
    prompt: 'Take a screenshot of my desktop',
  },
];

export const GeneralChat: React.FC<Props> = React.memo(({
  messages,
  chatLoaded,
  showStarters,
  activeRun,
  queue,
  connected,
  confirmations,
  control,
  tasks,
  activeTaskContext,
  onSelectTaskContext,
  onOpenTask,
  onFocusWindow,
  clientContext,
  onSyncChat,
  onQueueChanged,
  onResumeControl,
  onResolveConfirmation,
  onRecheckPending,
  onPreviewImage,
  voiceEnabled = false,
  liveConfig = DEFAULT_LIVE_CONFIG,
  handsFreeMuted,
  onHandsFreeMutedChange,
  onToggleHandsFree,
  onOpenVoiceSetup,
  onResetSession,
}) => {
  const router = useRouter();
  const route = useAppRoute();
  const live = route.page.kind === 'live';
  const showComposerMenu = route.sheet?.kind === 'composer-menu';
  const showTaskPicker = route.sheet?.kind === 'task-picker';
  const attachSheetOpen = route.sheet?.kind === 'attach';
  const traceSheetId = route.sheet?.kind === 'trace' ? route.sheet.traceId ?? null : null;
  const traceSheetMsgId = route.sheet?.kind === 'trace' ? route.sheet.traceMsgId : undefined;

  const [confirmReset, setConfirmReset] = useState(false);
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [awaitingReplySince, setAwaitingReplySince] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [pendingUserAttachments, setPendingUserAttachments] = useState<MediaAttachment[]>([]);
  const [queueBusyIds, setQueueBusyIds] = useState<Record<string, 'send' | 'delete'>>({});
  const [sendError, setSendError] = useState<string | null>(null);
  const [localHandsFreeMuted, setLocalHandsFreeMuted] = useState(false);

  const isHandsFree = Boolean(liveConfig.handsFreeVoice);
  const effectiveHandsFreeMuted = handsFreeMuted ?? localHandsFreeMuted;
  const setEffectiveHandsFreeMuted = onHandsFreeMutedChange ?? setLocalHandsFreeMuted;
  const handsFreeChainRef = useRef<Promise<void>>(Promise.resolve());

  const voiceActionRef = useRef<{
    isRunning: boolean;
    handsFree: boolean;
    stop: () => Promise<void>;
    submitHandsFree: (t: string) => Promise<void>;
  }>({
    isRunning: false,
    handsFree: false,
    stop: async () => undefined,
    submitHandsFree: async () => undefined,
  });

  const media = useMediaAttachments((err) => setSendError(err));
  const voice = useVoiceInput({
    enabled: voiceEnabled && !isHandsFree,
    autoFinishOnSilence: false,
    onTranscript: (text) => {
      setSendError(null);
      if (voiceActionRef.current.isRunning && isVoiceStopCommand(text)) {
        void voiceActionRef.current.stop();
        return;
      }
      setDraft((prev) => {
        const trimmed = prev.trimEnd();
        return trimmed ? `${trimmed} ${text}` : text;
      });
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    },
    onError: (err) => setSendError(err),
  });

  const isPaused = Boolean(control && control.state !== 'active');
  const handsFree = useHandsFreeVoice({
    active: isHandsFree && voiceEnabled && !isPaused,
    muted: effectiveHandsFreeMuted,
    onMutedChange: setEffectiveHandsFreeMuted,
    onUtterance: (text) => {
      handsFreeChainRef.current = handsFreeChainRef.current
        .then(() => voiceActionRef.current.submitHandsFree(text))
        .catch(() => undefined);
    },
    onError: (err) => setSendError(err),
  });

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const stickToBottomRef = useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  const jumpToLatest = () => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    stickToBottomRef.current = true;
    setShowLatest(false);
    scroller.scrollTop = scroller.scrollHeight;
  };

  const isRunning = Boolean(activeRun && activeRun.status === 'running');
  const busy = submitting || isRunning || awaitingReplySince !== null;
  const hasComposerContent = draft.trim().length > 0 || media.readyIds.length > 0;
  const showStopInComposer = isRunning && !hasComposerContent;

  const pendingChatKey = useMemo(() => {
    const promptIds = messages
      .filter((m) => m.interactivePrompt && !m.interactivePrompt.answered)
      .map((m) => m.id)
      .join(',');
    const confIds = confirmations
      .filter((c) => c.status === 'pending')
      .map((c) => c.id)
      .join(',');
    return `${promptIds}|${confIds}`;
  }, [messages, confirmations]);

  const recheckRef = useRef(onRecheckPending);
  recheckRef.current = onRecheckPending;
  useEffect(() => {
    if (!recheckRef.current || pendingChatKey === '|') return;
    recheckRef.current({ scope: 'all', channels: ['general'] });
  }, [pendingChatKey]);

  useEffect(() => {
    if (isRunning && awaitingReplySince !== null) {
      setAwaitingReplySince(null);
      setPendingUserText(null);
      setPendingUserAttachments([]);
    }
  }, [isRunning, awaitingReplySince]);

  useEffect(() => {
    if (awaitingReplySince === null) return;
    const latestSteward = [...messages].reverse().find((m) => m.role === 'steward');
    if (latestSteward && new Date(latestSteward.timestamp).getTime() >= awaitingReplySince - 2000) {
      setAwaitingReplySince(null);
      setPendingUserText(null);
      setPendingUserAttachments([]);
    }
  }, [messages, awaitingReplySince]);

  const onSyncChatRef = useRef(onSyncChat);
  onSyncChatRef.current = onSyncChat;

  useEffect(() => {
    if (awaitingReplySince === null) return;
    const timer = window.setTimeout(() => {
      void api
        .getChat('general')
        .then((res) => {
          onSyncChatRef.current(res.messages, res.activeRun ?? null, res.queue);
          if (!res.activeRun) {
            setAwaitingReplySince(null);
            setPendingUserText(null);
            setPendingUserAttachments([]);
          }
        })
        .catch(() => undefined);
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [awaitingReplySince]);

  useEffect(() => {
    if (connected || (!isRunning && awaitingReplySince === null)) return;
    const id = window.setInterval(() => {
      void api
        .getChat('general')
        .then((res) => {
          onSyncChatRef.current(res.messages, res.activeRun ?? null, res.queue);
          if (!res.activeRun) {
            setAwaitingReplySince(null);
            setPendingUserText(null);
            setPendingUserAttachments([]);
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(id);
  }, [connected, isRunning, awaitingReplySince]);

  useEffect(() => {
    if (!isRunning) setStopping(false);
  }, [isRunning]);

  // Apply route layout changes before the browser fires scroll events for the old viewport.
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [live, isHandsFree, messages.length, busy]);

  // Follow the last reply as it streams or the keyboard changes height. Never move a reader up-thread.
  useLayoutEffect(() => {
    const scroller = scrollContainerRef.current;
    const thread = threadRef.current;
    if (!scroller || !thread) return;
    const follow = () => {
      if (stickToBottomRef.current) scroller.scrollTop = scroller.scrollHeight;
    };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(scroller);
    observer.observe(thread);
    return () => observer.disconnect();
  }, []);

  const liveInspectedItem = useMemo(() => {
    if (!traceSheetId) return null;
    return findTraceItemInChannel(messages, activeRun, traceSheetId, traceSheetMsgId);
  }, [traceSheetId, traceSheetMsgId, messages, activeRun]);

  useEffect(() => {
    if (chatLoaded && traceSheetId && !liveInspectedItem) {
      router.closeSheet({ replace: true });
    }
  }, [chatLoaded, traceSheetId, liveInspectedItem, router]);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 32;
    el.toggleAttribute('data-earlier', el.scrollTop > 8);
    setShowLatest(!stickToBottomRef.current);
  };

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(120, el.scrollHeight)}px`;
  }, [draft, isHandsFree]);

  const submitPrompt = async (
    text: string,
    extra?: PromptOptions,
  ) => {
    const trimmed = text.trim();
    const attachNow = extra?.useComposerAttachments !== false && !extra?.replyToMessageId;
    const attached = attachNow ? media.readyAttachments : [];
    const attachmentIds = attached.map((a) => a.id);
    if (
      (!trimmed && attachmentIds.length === 0) ||
      (!extra?.skipBusyGuard && submitting) ||
      (attachNow && media.isUploading)
    ) {
      return;
    }
    const effectiveTaskId = extra?.taskContextId ?? activeTaskContext?.id;
    const messagePayload =
      trimmed &&
      activeTaskContext &&
      !trimmed.toUpperCase().includes(activeTaskContext.shortId.toUpperCase()) &&
      !extra?.replyToMessageId
        ? `[#${activeTaskContext.shortId}] ${trimmed}`
        : trimmed;

    const willQueue = isRunning || awaitingReplySince !== null;
    setSubmitting(true);
    setSendError(null);
    jumpToLatest();
    if (!willQueue) {
      setPendingUserText(messagePayload);
      setPendingUserAttachments(attached);
    }
    if (attachNow) setDraft('');
    if (attachNow && attached.length > 0) media.clearAll();

    const sentAt = Date.now();
    try {
      const res = await api.sendChat(messagePayload, 'general', live, true, {
        taskContextId: effectiveTaskId,
        replyToMessageId: extra?.replyToMessageId,
        selectedOptionIds: extra?.selectedOptionIds,
        customAnswer: extra?.customAnswer,
        attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        recoveryAction: extra?.recoveryAction,
        clientContext,
      });
      if ('queue' in res && Array.isArray(res.queue)) {
        onQueueChanged(res.queue);
      }
      if ('queued' in res && res.queued) {
        setPendingUserText(null);
        setPendingUserAttachments([]);
        if (
          extra?.autoSteerIfQueued &&
          res.queueItem?.id &&
          Array.isArray(res.queue) &&
          res.queue.length === 1
        ) {
          const steerRes = await api.sendQueuedChatNow(res.queueItem.id, 'general').catch(() => null);
          if (steerRes && Array.isArray(steerRes.queue)) {
            onQueueChanged(steerRes.queue);
          }
          if (steerRes?.action === 'started') {
            setAwaitingReplySince(Date.now());
          }
        }
      } else if ('accepted' in res && res.accepted) {
        setAwaitingReplySince(sentAt);
      } else {
        setPendingUserText(null);
        setPendingUserAttachments([]);
      }
    } catch (err) {
      setDraft((current) => current || trimmed);
      if (!willQueue) {
        setPendingUserText(null);
        setPendingUserAttachments([]);
        setAwaitingReplySince(null);
      }
      setSendError(err instanceof Error ? err.message : 'Failed to send message to Steward');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteQueued = async (id: string) => {
    setQueueBusyIds((prev) => ({ ...prev, [id]: 'delete' }));
    setSendError(null);
    try {
      const res = await api.deleteQueuedChat(id, 'general');
      onQueueChanged(res.queue);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Could not delete queued message');
    } finally {
      setQueueBusyIds((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const handleSendQueuedNow = async (id: string) => {
    setQueueBusyIds((prev) => ({ ...prev, [id]: 'send' }));
    setSendError(null);
    try {
      const res = await api.sendQueuedChatNow(id, 'general');
      onQueueChanged(res.queue);
      if (res.action === 'started') {
        setAwaitingReplySince(Date.now());
      }
      jumpToLatest();
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Could not send queued message now');
    } finally {
      setQueueBusyIds((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const handleSuggestedAction = (action: SuggestedAction) => {
    if (action.kind === 'view_task' && action.taskId) {
      onOpenTask(action.taskId);
      return;
    }
    if (action.kind === 'focus_window' && action.windowId) {
      if (onFocusWindow) {
        onFocusWindow(action.windowId);
      } else {
        void api.focusWindow(action.windowId).catch(() => undefined);
      }
      return;
    }
    if (action.kind === 'run_task' && action.taskId) {
      void api.runTaskNow(action.taskId).catch(() => undefined);
      onOpenTask(action.taskId);
      return;
    }
    if (action.kind === 'continue_run') {
      void submitPrompt(action.prompt || 'Continue where you stopped', {
        taskContextId: action.taskId,
        useComposerAttachments: false,
        recoveryAction: 'continue',
      });
      return;
    }
    if (action.kind === 'retry_run') {
      void submitPrompt(action.prompt || 'Retry from scratch', {
        taskContextId: action.taskId,
        useComposerAttachments: false,
        recoveryAction: 'retry',
      });
      return;
    }
    if (action.prompt) {
      void submitPrompt(action.prompt, { taskContextId: action.taskId });
    }
  };

  const handleStop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await api.cancelChat('general');
    } catch (err) {
      setStopping(false);
      setSendError(err instanceof Error ? err.message : 'Could not stop current run');
    }
  };

  const handleHandsFreeUtterance = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    setSendError(null);

    if (isRunning && isVoiceStopCommand(trimmed)) {
      await handleStop();
      return;
    }

    const pendingConfs = confirmations.filter((c) => c.status === 'pending');
    const confIntent =
      pendingConfs.length === 1 ? parseHandsFreeConfirmationIntent(trimmed) : null;
    if (confIntent && pendingConfs[0]) {
      onResolveConfirmation(pendingConfs[0].id, confIntent === 'approve');
      return;
    }

    const latestPromptMsg = !isRunning
      ? [...messages].reverse().find((m) => m.interactivePrompt && !m.interactivePrompt.answered)
      : undefined;
    if (latestPromptMsg?.interactivePrompt) {
      const matched = matchInteractivePromptOption(latestPromptMsg.interactivePrompt.options, trimmed);
      if (matched) {
        await submitPrompt(matched.value || matched.label, {
          replyToMessageId: latestPromptMsg.id,
          taskContextId: latestPromptMsg.interactivePrompt.taskId,
          selectedOptionIds: [matched.id],
          useComposerAttachments: false,
          skipBusyGuard: true,
          autoSteerIfQueued: true,
        });
      } else {
        await submitPrompt(trimmed, {
          replyToMessageId: latestPromptMsg.id,
          taskContextId: latestPromptMsg.interactivePrompt.taskId,
          selectedOptionIds: [],
          customAnswer: trimmed,
          useComposerAttachments: false,
          skipBusyGuard: true,
          autoSteerIfQueued: true,
        });
      }
      return;
    }

    await submitPrompt(trimmed, {
      useComposerAttachments: false,
      skipBusyGuard: true,
      autoSteerIfQueued: true,
    });
  };

  voiceActionRef.current = {
    isRunning,
    handsFree: isHandsFree,
    stop: handleStop,
    submitHandsFree: handleHandsFreeUtterance,
  };

  const rowActions = useRef({ submitPrompt, handleSuggestedAction });
  rowActions.current = { submitPrompt, handleSuggestedAction };

  const hasPendingTurn = pendingUserText !== null || pendingUserAttachments.length > 0;
  const showPendingBubble =
    hasPendingTurn &&
    !messages.some(
      (m) =>
        m.role === 'user' &&
        m.markdown.trim() === (pendingUserText ?? '') &&
        (m.attachments?.length ?? 0) === pendingUserAttachments.length &&
        Date.now() - new Date(m.timestamp).getTime() < 20_000,
    );

  const empty = messages.length === 0 && !showPendingBubble && !busy && !sendError;
  const showHandsFreeButton =
    onToggleHandsFree && !hasComposerContent && !busy && media.items.length === 0 && voice.state === 'idle';

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-(--surface-canvas) antialiased">
      {!isHandsFree && <VoiceRecordingPill voice={voice} />}

      {!live && (
        <div className="flex shrink-0 items-center justify-between px-2 text-[0.8125rem] font-medium text-slate-600 dark:text-slate-300">
          <button
            type="button"
            onClick={() => router.openSheet({ kind: 'live-speed' })}
            aria-label="Co-pilot speed and live controls"
            className="flex h-11 items-center gap-2 rounded-full px-3 active:bg-slate-900/5 dark:active:bg-white/10"
          >
            <SlidersHorizontal className="size-4 shrink-0" />
            {formatLiveSpeedBadge(liveConfig)}
            <ChevronDown className="size-4 shrink-0 opacity-65" />
          </button>
          {onResetSession && (
            <button
              type="button"
              onClick={() => setConfirmReset(true)}
              disabled={busy || !chatLoaded}
              aria-label="Start new clean session"
              className="flex h-11 items-center gap-2 rounded-full px-3 active:bg-slate-900/5 disabled:opacity-40 dark:active:bg-white/10"
            >
              <SquarePen className="size-4 shrink-0" />
              New session
            </button>
          )}
        </div>
      )}

      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        role="log"
        aria-label="Conversation with Steward"
        className="scroll-y-touch min-h-0 flex-1 [overflow-anchor:none] data-[earlier]:[mask-image:linear-gradient(transparent,black_22px)]"
      >
        <div
          ref={threadRef}
          className={`flex min-h-full flex-col px-4 py-3 [&>*]:shrink-0 ${live ? 'justify-end gap-4' : 'gap-6'}`}
        >
          {empty && chatLoaded && live && (
            <div className="my-auto flex flex-col items-center gap-2 text-center">
              <img src="/icon.svg" alt="" className="size-9" />
              <h2 className="text-base font-semibold text-slate-950 dark:text-white">Steward</h2>
              <p className="max-w-[30ch] text-sm text-slate-600 dark:text-slate-400">
                {isHandsFree && handsFree.isListening
                  ? 'Speak naturally. I’ll send your message when you pause.'
                  : 'Ask me to do something on your Mac. My replies will appear here.'}
              </p>
            </div>
          )}
          {empty && !chatLoaded && (
            <div role="status" aria-label="Loading conversation" className="space-y-6 pt-6 motion-safe:animate-pulse">
              <div className="ml-auto h-11 w-3/5 rounded-3xl bg-slate-500/10" />
              <div className="h-3 w-5/6 rounded-full bg-slate-500/10" />
              <div className="h-3 w-1/2 rounded-full bg-slate-500/10" />
            </div>
          )}

          {empty && chatLoaded && !live && (showStarters || isHandsFree) && (
            <div className="my-auto flex flex-col items-center justify-center gap-6 py-4">
              <div
                aria-hidden="true"
                className={`steward-orb ${isHandsFree ? 'size-[min(36vw,20dvh)]' : 'size-16'}`}
                data-muted={isHandsFree && !handsFree.isListening}
                style={{ '--level': isHandsFree ? handsFree.audioLevel : 0 } as React.CSSProperties}
              />
              <div className="space-y-2 text-center">
                <h2 className="text-balance text-lg font-semibold text-slate-950 dark:text-white">
                  {isHandsFree ? 'Hands-free voice' : 'How can I help?'}
                </h2>
                {isHandsFree && (
                  <p className="max-w-[28ch] text-pretty text-sm text-slate-600 dark:text-slate-400">
                    {!voiceEnabled ? 'Enable Voice-to-Text on your Mac to get started.'
                      : isPaused ? 'Resume Steward to use voice.'
                      : handsFree.muted ? 'Tap the mic to start listening.'
                      : 'Speak naturally. Steward sends your message when you pause.'}
                  </p>
                )}
              </div>
              {!isHandsFree && (
                <div className="w-full max-w-xs divide-y divide-slate-950/7 dark:divide-white/8">
                  {STARTER_PROMPTS.map(({ icon: Icon, label, prompt }) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => void submitPrompt(prompt)}
                      className="flex min-h-13 w-full items-center gap-3 px-2 text-left text-[0.9375rem] font-medium text-slate-800 active:bg-slate-900/5 dark:text-slate-100 dark:active:bg-white/5"
                    >
                      <Icon className="size-4 shrink-0 stroke-emerald-700 dark:stroke-emerald-400" />
                      <span className="min-w-0 flex-1">{label}</span>
                      <ChevronRight className="size-4 shrink-0 stroke-slate-400 dark:stroke-slate-500" />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <ConversationRows
            messages={messages}
            confirmations={confirmations}
            tasks={tasks}
            live={live}
            busy={busy}
            actions={rowActions}
            onOpenTask={onOpenTask}
            onResolveConfirmation={onResolveConfirmation}
            onPreviewImage={onPreviewImage}
          />

          {showPendingBubble && (
            <div className="flex flex-col items-end">
              <div className="max-w-[85%] space-y-2 opacity-80">
                {pendingUserAttachments.length > 0 && (
                  <MessageAttachmentsGrid
                    attachments={pendingUserAttachments}
                    isUser
                    onPreviewImage={onPreviewImage}
                  />
                )}
                {pendingUserText && (
                  <div className="rounded-[20px] rounded-br-md bg-(--surface-2) px-3.5 py-2.5 text-[0.90625rem] text-slate-900 [overflow-wrap:anywhere] dark:text-slate-100">
                    {pendingUserText}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Compact Live Run Status + Immediate Streaming Text */}
          {live && isRunning && activeRun && (
            <div className="space-y-2">
              <div className="flex min-h-6 items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
                <Loader2 className="size-4 shrink-0 animate-spin text-emerald-500" />
                <span className="min-w-0 flex-1 truncate">{activeRun.statusText || 'Working on your Mac…'}</span>
                {!isHandsFree && !showStopInComposer && (
                  <button type="button" disabled={stopping} onClick={handleStop}
                    className="min-h-11 min-w-11 rounded-xl px-2 active:bg-slate-500/10">Stop</button>
                )}
              </div>
              {activeRun.streamingMarkdown && <MarkdownView content={activeRun.streamingMarkdown} />}
            </div>
          )}
          {!live && isRunning && activeRun && (
            <LiveActivityCard
              run={activeRun}
              onStop={isHandsFree || showStopInComposer ? undefined : handleStop}
              stopping={stopping}
              onInspectItem={(item) =>
                router.openSheet({ kind: 'trace', traceId: item.id, traceMsgId: 'live' })
              }
            />
          )}

          {!isRunning && (submitting || awaitingReplySince !== null) && (
            <div role="status" className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
              <Loader2 className="w-4 h-4 animate-spin text-emerald-500" />
              <span>Thinking…</span>
            </div>
          )}

          {sendError && (
            <div className="rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 dark:bg-rose-500/12 dark:border-rose-500/30 dark:text-rose-200 px-3.5 py-3 flex items-start justify-between gap-2 text-[13px]">
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <span>{sendError}</span>
              </div>
              <button
                type="button"
                onClick={() => setSendError(null)}
                aria-label="Dismiss error"
                className="w-11 h-11 -mr-2 -my-2 rounded-xl flex items-center justify-center shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="relative shrink-0 space-y-2 px-3.5 pt-2 pb-3">
        {showLatest && (
          <button type="button" aria-label="Jump to latest message" onClick={jumpToLatest}
            className="absolute right-4 bottom-full flex size-11 items-center justify-center rounded-full bg-(--surface-1) text-slate-800 ring-1 ring-slate-900/10 active:scale-95 dark:text-white dark:ring-white/15">
            <ArrowDown className="size-5" />
          </button>
        )}
        {isPaused && (
          <div className="px-3.5 py-2 rounded-2xl bg-amber-50 border border-amber-200/90 dark:bg-amber-500/10 dark:border-amber-500/25 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[12.5px] text-amber-900 dark:text-amber-200 min-w-0">
              <PauseCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span className="truncate">Paused · Resume to run actions</span>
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

        {activeTaskContext && (
          <div className="flex items-center justify-between gap-2 pl-2">
            <button
              type="button"
              onClick={() => onOpenTask(activeTaskContext.id)}
              className="flex min-h-11 min-w-0 items-center gap-2 text-left active:opacity-60"
            >
              <span className="text-[12px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums shrink-0">
                #{activeTaskContext.shortId}
              </span>
              <span className="text-[13px] font-medium text-slate-900 dark:text-[#f4f6fa] truncate">
                {activeTaskContext.title}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onSelectTaskContext(null)}
              aria-label="Clear task context"
              className="size-11 rounded-full flex items-center justify-center text-slate-400 active:bg-slate-100 dark:active:bg-white/[0.06] shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        <ChatQueueBar
          items={queue}
          busyIds={queueBusyIds}
          onSendNow={(id) => void handleSendQueuedNow(id)}
          onDelete={(id) => void handleDeleteQueued(id)}
        />

        {isHandsFree ? (
          <HandsFreeVoiceDock
            handsFree={handsFree}
            voiceEnabled={voiceEnabled}
            isRunning={isRunning}
            stopping={stopping}
            onStop={() => void handleStop()}
            isPaused={isPaused}
            onOpenVoiceSetup={onOpenVoiceSetup}
            onExit={onToggleHandsFree}
          />
        ) : (
          <>
            <PendingAttachmentsBar
              items={media.items}
              onRemove={media.removeItem}
              onRetry={media.retryItem}
              onPreviewImage={onPreviewImage}
            />

            <div className="relative">
              <BottomSheet
                open={showComposerMenu && tasks.length > 0}
                onClose={() => router.closeSheet()}
                title="Add to message"
              >
                <button
                  type="button"
                  onClick={() => {
                    router.openSheet({ kind: 'attach' }, { replace: true });
                  }}
                  disabled={submitting}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl flex items-center justify-between gap-2.5 text-left text-[14px] font-medium text-slate-800 active:bg-slate-100 dark:text-[#f4f6fa] dark:active:bg-white/[0.08] disabled:opacity-40 transition"
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Paperclip className="w-4 h-4 text-slate-500 dark:text-[#9ba3b4] shrink-0" />
                    <span className="truncate">Attach media</span>
                  </span>
                  {media.items.length > 0 && (
                    <span className="px-1.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400 text-[12px] font-semibold tabular-nums shrink-0">
                      {media.items.length}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    router.openSheet({ kind: 'task-picker' }, { replace: true });
                  }}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl flex items-center justify-between gap-2.5 text-left text-[14px] font-medium text-slate-800 active:bg-slate-100 dark:text-[#f4f6fa] dark:active:bg-white/[0.08] transition"
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Hash className="w-4 h-4 text-slate-500 dark:text-[#9ba3b4] shrink-0" />
                    <span className="truncate">Reference a task</span>
                  </span>
                  {activeTaskContext && (
                    <span className="px-1.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400 text-[12px] font-semibold tabular-nums shrink-0">
                      #{activeTaskContext.shortId}
                    </span>
                  )}
                </button>
              </BottomSheet>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (hasComposerContent) {
                    if (showComposerMenu) router.closeSheet();
                    if (live && isRunning && isVoiceStopCommand(draft.trim())) {
                      setDraft('');
                      void handleStop();
                    } else {
                      void submitPrompt(draft);
                    }
                  }
                }}
                className="flex items-end rounded-[1.75rem] bg-white p-1.5 ring-1 ring-slate-950/10 focus-within:ring-emerald-600/45 dark:bg-[#1a1e25] dark:ring-white/10 dark:focus-within:ring-emerald-400/50"
              >
                {!live && (
                  <button
                    type="button"
                    onClick={() => {
                      if (tasks.length > 0) {
                        if (showComposerMenu) {
                          router.closeSheet();
                        } else {
                          router.openSheet({ kind: 'composer-menu' });
                        }
                      } else {
                        router.openSheet({ kind: 'attach' });
                      }
                    }}
                    disabled={submitting && tasks.length === 0}
                    aria-label={tasks.length > 0 ? 'Add to message' : 'Attach media'}
                    aria-haspopup="dialog"
                    aria-expanded={tasks.length > 0 ? showComposerMenu : undefined}
                    className={`w-11 h-11 rounded-full flex items-center justify-center shrink-0 transition active:scale-95 disabled:opacity-40 ${
                      showComposerMenu
                        ? 'bg-slate-100 text-slate-900 dark:bg-white/[0.1] dark:text-white'
                        : media.items.length > 0 || activeTaskContext
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400'
                          : 'text-slate-500 active:bg-slate-100 dark:text-[#687182] dark:active:bg-white/[0.06]'
                    }`}
                  >
                    <Plus className={`w-[18px] h-[18px] transition-transform duration-150 ${showComposerMenu ? 'rotate-45' : ''}`} />
                  </button>
                )}

                <textarea
                  ref={textareaRef}
                  name="message"
                  aria-label="Message Steward"
                  autoComplete="off"
                  inputMode="text"
                  rows={1}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onFocus={() => {
                    if (showComposerMenu) router.closeSheet();
                  }}
                  onPaste={live ? undefined : media.handlePaste}
                  enterKeyHint="enter"
                  placeholder={
                    isRunning
                      ? 'Queue a follow-up…'
                      : media.items.length > 0
                        ? 'Add a note…'
                        : activeTaskContext
                          ? `Message #${activeTaskContext.shortId}…`
                          : live ? 'Message Steward' : 'Ask Steward'
                  }
                  className={`min-h-11 max-h-[120px] min-w-0 flex-1 resize-none bg-transparent py-2.5 text-base text-slate-950 placeholder:text-slate-500 focus:outline-none dark:text-[#f4f6fa] dark:placeholder:text-slate-400 ${live ? 'px-3' : 'px-1'}`}
                />

                <VoiceMicButton voice={voice} enabled={voiceEnabled} disabled={media.isUploading} />

                {showStopInComposer ? (
                  <button
                    type="button"
                    onClick={() => void handleStop()}
                    disabled={stopping}
                    aria-label="Stop Steward"
                    className="w-11 h-11 rounded-full bg-rose-600 active:bg-rose-700 dark:bg-rose-500 dark:active:bg-rose-400 active:scale-95 disabled:opacity-40 text-white flex items-center justify-center shrink-0 transition"
                  >
                    {stopping ? <Loader2 className="w-4 h-4 animate-spin" /> : <Square className="w-3.5 h-3.5 fill-current" />}
                  </button>
                ) : showHandsFreeButton ? (
                  <button
                    type="button"
                    aria-label={voiceEnabled ? 'Enable Hands-Free mode' : 'Set up hands-free voice'}
                    onClick={() => {
                      if (!voiceEnabled && onOpenVoiceSetup) return onOpenVoiceSetup();
                      if (!isPaused && !effectiveHandsFreeMuted) unlockHandsFreeAudioGesture();
                      onToggleHandsFree();
                    }}
                    className="flex h-11 shrink-0 items-center gap-1.5 rounded-full bg-emerald-700 pl-2.5 pr-3 text-sm font-semibold text-white active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500 dark:bg-[#57e5b2] dark:text-[#0d251c]"
                  >
                    <AudioLines className="size-4 shrink-0" />
                    Hands-free
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={submitting || media.isUploading || voice.state === 'transcribing' || !hasComposerContent}
                    aria-label={isRunning ? 'Queue message' : 'Send message'}
                    className="w-11 h-11 rounded-full bg-emerald-700 text-white dark:bg-[#57e5b2] dark:text-slate-950 active:scale-95 disabled:opacity-30 flex items-center justify-center shrink-0 transition"
                  >
                    {submitting || media.isUploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowUp className="w-5 h-5" />}
                  </button>
                )}
              </form>
            </div>
          </>
        )}
      </div>

      <ConfirmSheet
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        title="Start a new session?"
        description="Start with a blank chat. Your previous messages will stay saved on your Mac."
        confirmLabel="Start new session"
        busy={busy}
        onConfirm={() => {
          setConfirmReset(false);
          onResetSession?.();
        }}
      />

      {/* Attach Media Bottom Sheet */}
      <AttachMediaSheet
        open={attachSheetOpen}
        onClose={() => router.closeSheet()}
        onFilesSelected={media.addFiles}
        subtitle="Steward downloads your media to your Mac, inspects it, and can inject it into coding agents"
      />

      {/* Activity Detail Bottom Sheet */}
      <TraceDetailSheet item={liveInspectedItem} onClose={() => router.closeSheet()} />

      {/* Reference Task Sheet */}
      <BottomSheet
        open={showTaskPicker}
        onClose={() => router.closeSheet()}
        title="Reference a Task"
        subtitle="Attach task context so Steward updates or discusses it directly"
      >
        <div className="space-y-2.5">
          {activeTaskContext && (
            <button
              type="button"
              onClick={() => {
                onSelectTaskContext(null);
              }}
              className="w-full min-h-[46px] px-4 py-2.5 rounded-2xl bg-[#f5f6f8] active:bg-slate-200 text-slate-700 dark:bg-[#181c26] dark:text-slate-300 text-[14px] font-medium text-left"
            >
              Clear attached task
            </button>
          )}
          <div className="rounded-[18px] bg-[#f5f6f8] dark:bg-[#181c26] divide-y divide-slate-200/70 dark:divide-white/[0.06] overflow-hidden">
            {tasks.map((t) => {
              const selected = activeTaskContext?.id === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    onSelectTaskContext(t);
                  }}
                  className="w-full min-h-[54px] px-4 py-3 text-left flex items-center justify-between gap-2 active:bg-slate-200/70 dark:active:bg-[#222836] transition"
                >
                  <div className="min-w-0">
                    <div className="text-[14.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
                      {t.title}
                    </div>
                    <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4] mt-0.5 truncate tabular-nums">
                      {t.shortId} · {t.status === 'stale' ? 'Stale · ' : ''}{t.progress}%{t.windowApp ? ` · ${t.windowApp}` : ''}
                    </div>
                  </div>
                  {selected && <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />}
                </button>
              );
            })}
          </div>
        </div>
      </BottomSheet>
    </div>
  );
});
GeneralChat.displayName = 'GeneralChat';

type RowProps = Pick<Props, 'messages' | 'confirmations' | 'tasks' | 'onOpenTask' | 'onResolveConfirmation' | 'onPreviewImage'> & {
  live: boolean;
  busy: boolean;
  actions: React.RefObject<{
    submitPrompt: (text: string, extra?: PromptOptions) => Promise<void>;
    handleSuggestedAction: (action: SuggestedAction) => void;
  }>;
};

// Keep recording ticks, draft edits and streaming updates out of the message history.
const ConversationRows = React.memo(function ConversationRows({
  messages, confirmations, tasks, onOpenTask, onResolveConfirmation, onPreviewImage, live, busy, actions,
}: RowProps) {
  const router = useRouter();
  return (
    <>
      {messages.map((m) => {
        const linkedConf = m.confirmationId
          ? confirmations.find((c) => c.id === m.confirmationId)
          : undefined;
        const isUser = m.role === 'user';

        if (isUser) {
          return (
            <div key={m.id} className="flex flex-col items-end">
              <div className="max-w-[85%] space-y-2">
                {m.attachments && m.attachments.length > 0 && (
                  <MessageAttachmentsGrid
                    attachments={m.attachments}
                    isUser
                    onPreviewImage={onPreviewImage}
                  />
                )}
                {m.markdown.trim() && (
                  <div className="rounded-[20px] rounded-br-md bg-(--surface-2) px-3.5 py-2.5">
                    <MarkdownView content={m.markdown} variant={live ? 'default' : 'user'} />
                  </div>
                )}
              </div>
              {!live && <span className="text-xs text-slate-500 dark:text-slate-400 mt-1 px-1 tabular-nums">
                {relativeTimeAgo(m.timestamp)}
              </span>}
            </div>
          );
        }

        return (
          <div key={m.id} className="flex flex-col items-start">
            <div className="w-full min-w-0">
              {live ? (
                <div className="mb-1.5 flex items-center gap-2 text-sm font-semibold text-slate-950 dark:text-white">
                  <img src="/icon.svg" alt="" className="size-5" />
                  Steward
                  <time dateTime={m.timestamp} className="text-xs font-normal tabular-nums text-slate-500 dark:text-slate-400">
                    {relativeTimeAgo(m.timestamp)}
                  </time>
                </div>
              ) : (
                <MessageTraceDrawer
                  trace={m.trace}
                  steps={m.steps}
                  durationMs={m.durationMs}
                  model={m.model}
                  onInspectItem={(item) =>
                    router.openSheet({ kind: 'trace', traceId: item.id, traceMsgId: m.id })
                  }
                />
              )}

              <MarkdownView content={m.markdown} />

              {m.attachments && m.attachments.length > 0 && (
                <div className="mt-3">
                  <MessageAttachmentsGrid attachments={m.attachments} onPreviewImage={onPreviewImage} />
                </div>
              )}

              {m.proactiveAlerts && m.proactiveAlerts.length > 0 && (
                <ProactiveAlertsBlock
                  alerts={m.proactiveAlerts}
                  onTriggerPrompt={(p, tid) => void actions.current.submitPrompt(p, { taskContextId: tid })}
                  onOpenTask={onOpenTask}
                />
              )}

              {m.taskUpdates && m.taskUpdates.length > 0 && (
                <TaskUpdatesBlock updates={m.taskUpdates} liveTasks={tasks} onOpenTask={onOpenTask} />
              )}

              {m.interactivePrompt && (
                <InteractiveQuestionCard
                  prompt={m.interactivePrompt}
                  disabled={busy}
                  onSubmitAnswer={(ans) =>
                    void actions.current.submitPrompt(ans.displayText, {
                      replyToMessageId: m.id,
                      taskContextId: m.interactivePrompt?.taskId,
                      selectedOptionIds: ans.selectedOptionIds,
                      customAnswer: ans.customAnswer,
                    })
                  }
                />
              )}

              {m.suggestedActions &&
                m.suggestedActions.length > 0 &&
                m.id === messages[messages.length - 1]?.id && (
                  <SuggestedActionsBar
                    actions={m.suggestedActions}
                    disabled={busy}
                    onSelect={(action) => actions.current.handleSuggestedAction(action)}
                  />
                )}

              {m.screenshotUrl && (
                <button
                  type="button"
                  onClick={() => onPreviewImage(m.screenshotUrl!, 'Host Screenshot')}
                  className="mt-3 block w-full overflow-hidden rounded-2xl border border-slate-200/80 dark:border-white/[0.08] text-left active:opacity-90"
                >
                  <img
                    src={m.screenshotUrl}
                    alt="Host screenshot"
                    loading="lazy"
                    decoding="async"
                    className="w-full block"
                  />
                  <div className="px-3 py-1.5 bg-white text-slate-500 dark:bg-[#12151c] dark:text-[#9ba3b4] text-[12px]">
                    Tap to zoom
                  </div>
                </button>
              )}

              {m.screenshots && (m.screenshots.beforeUrl || m.screenshots.afterUrl) && (
                <div
                  className={`grid gap-2 mt-3 ${
                    m.screenshots.beforeUrl && m.screenshots.afterUrl ? 'grid-cols-2' : 'grid-cols-1'
                  }`}
                >
                  {m.screenshots.beforeUrl && (
                    <button
                      type="button"
                      onClick={() => onPreviewImage(m.screenshots!.beforeUrl!, 'Before Action')}
                      className="text-left active:opacity-90"
                    >
                      <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4] mb-1 font-medium">Before</div>
                      <img
                        src={m.screenshots.beforeUrl}
                        alt="Before"
                        loading="lazy"
                        decoding="async"
                        className="rounded-xl border border-slate-200/80 dark:border-white/[0.08] w-full"
                      />
                    </button>
                  )}
                  {m.screenshots.afterUrl && (
                    <button
                      type="button"
                      onClick={() => onPreviewImage(m.screenshots!.afterUrl!, 'After Action')}
                      className="text-left active:opacity-90"
                    >
                      <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4] mb-1 font-medium">After</div>
                      <img
                        src={m.screenshots.afterUrl}
                        alt="After"
                        loading="lazy"
                        decoding="async"
                        className="rounded-xl border border-slate-200/80 dark:border-white/[0.08] w-full"
                      />
                    </button>
                  )}
                </div>
              )}

              {linkedConf && linkedConf.status === 'pending' && (
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => onResolveConfirmation(linkedConf.id, false)}
                    className="h-11 rounded-xl bg-white border border-slate-200/80 active:bg-slate-100 text-slate-800 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-slate-100 font-semibold text-[14px] flex items-center justify-center gap-1.5"
                  >
                    <X className="w-4 h-4" />
                    <span>Deny</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onResolveConfirmation(linkedConf.id, true)}
                    className="h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[14px] flex items-center justify-center gap-1.5"
                  >
                    <Check className="w-4 h-4" />
                    <span>Approve</span>
                  </button>
                </div>
              )}
            </div>

            {!live && <span className="text-xs text-slate-500 dark:text-slate-400 mt-1.5 px-0.5 tabular-nums">
              {relativeTimeAgo(m.timestamp)}
            </span>}
          </div>
        );
      })}
    </>
  );
});
