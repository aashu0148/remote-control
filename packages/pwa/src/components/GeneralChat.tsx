import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Camera,
  Check,
  ChevronRight,
  Cpu,
  Hash,
  ListChecks,
  Loader2,
  Paperclip,
  PauseCircle,
  Plus,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { api, relativeTimeAgo } from '../api';
import { useAppRoute, useRouter } from '../router';
import type {
  AgentTask,
  ChatMessage,
  ChatRunState,
  ConfirmationRequest,
  ControlStatus,
  MediaAttachment,
  PendingRecheckRequest,
  QueuedChatItem,
  SuggestedAction,
} from '../types';
import { BottomSheet } from './BottomSheet';
import { ChatQueueBar } from './ChatQueueBar';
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
import { useVoiceInput, VoiceMicButton, VoiceRecordingPill } from './VoiceInputButton';

interface Props {
  messages: ChatMessage[];
  chatLoaded: boolean;
  activeRun: ChatRunState | null;
  queue: QueuedChatItem[];
  connected: boolean;
  confirmations: ConfirmationRequest[];
  control: ControlStatus | null;
  tasks: AgentTask[];
  activeTaskContext: AgentTask | null;
  onSelectTaskContext: (task: AgentTask | null) => void;
  onOpenTask: (taskId: string) => void;
  onSyncChat: (messages: ChatMessage[], activeRun: ChatRunState | null, queue?: QueuedChatItem[]) => void;
  onQueueChanged: (queue: QueuedChatItem[]) => void;
  onResumeControl: () => void;
  onResolveConfirmation: (id: string, approve: boolean) => void;
  onRecheckPending?: (req?: PendingRecheckRequest) => void;
  onPreviewImage: (url: string, caption: string) => void;
  voiceEnabled?: boolean;
}

const STARTER_PROMPTS = [
  {
    icon: ListChecks,
    label: 'Delegate an ongoing objective',
    prompt: 'Keep working on my current project until the open tasks and tests are complete — ask me any quick clarifying questions first',
  },
  {
    icon: Sparkles,
    label: 'Catch me up and spot blockers',
    prompt: 'Summarize everything since I left',
  },
  {
    icon: Cpu,
    label: 'Check coding windows and tasks',
    prompt: 'Check all open coding agent windows and active tasks, identify any blockers, and suggest next steps',
  },
  {
    icon: Camera,
    label: 'Take a desktop screenshot',
    prompt: 'Take a screenshot of my desktop',
  },
];

export const GeneralChat: React.FC<Props> = ({
  messages,
  chatLoaded,
  activeRun,
  queue,
  connected,
  confirmations,
  control,
  tasks,
  activeTaskContext,
  onSelectTaskContext,
  onOpenTask,
  onSyncChat,
  onQueueChanged,
  onResumeControl,
  onResolveConfirmation,
  onRecheckPending,
  onPreviewImage,
  voiceEnabled = false,
}) => {
  const router = useRouter();
  const route = useAppRoute();
  const showComposerMenu = route.sheet?.kind === 'composer-menu';
  const showTaskPicker = route.sheet?.kind === 'task-picker';
  const attachSheetOpen = route.sheet?.kind === 'attach';
  const traceSheetId = route.sheet?.kind === 'trace' ? route.sheet.traceId ?? null : null;
  const traceSheetMsgId = route.sheet?.kind === 'trace' ? route.sheet.traceMsgId : undefined;

  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [awaitingReplySince, setAwaitingReplySince] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [pendingUserAttachments, setPendingUserAttachments] = useState<MediaAttachment[]>([]);
  const [queueBusyIds, setQueueBusyIds] = useState<Record<string, 'send' | 'delete'>>({});
  const [sendError, setSendError] = useState<string | null>(null);

  useEffect(() => {
    if (!showComposerMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') router.closeSheet();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showComposerMenu, router]);

  const media = useMediaAttachments((err) => setSendError(err));
  const voice = useVoiceInput({
    enabled: voiceEnabled,
    onTranscript: (text) => {
      setSendError(null);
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
    onError: (err) => setSendError(err),
  });

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const stickToBottomRef = useRef(true);
  const hasInitialScrolledRef = useRef(false);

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

  useEffect(() => {
    if (!onRecheckPending || pendingChatKey === '|') return;
    onRecheckPending({ scope: 'all', channels: ['general'] });
  }, [onRecheckPending, pendingChatKey]);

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

  useEffect(() => {
    if (awaitingReplySince === null) return;
    const timer = window.setTimeout(() => {
      void api
        .getChat('general')
        .then((res) => {
          onSyncChat(res.messages, res.activeRun ?? null, res.queue);
          if (!res.activeRun) {
            setAwaitingReplySince(null);
            setPendingUserText(null);
            setPendingUserAttachments([]);
          }
        })
        .catch(() => undefined);
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [awaitingReplySince, onSyncChat]);

  useEffect(() => {
    if (connected || (!isRunning && awaitingReplySince === null)) return;
    const id = window.setInterval(() => {
      void api
        .getChat('general')
        .then((res) => {
          onSyncChat(res.messages, res.activeRun ?? null, res.queue);
          if (!res.activeRun) {
            setAwaitingReplySince(null);
            setPendingUserText(null);
            setPendingUserAttachments([]);
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(id);
  }, [connected, isRunning, awaitingReplySince, onSyncChat]);

  useEffect(() => {
    if (!isRunning) setStopping(false);
  }, [isRunning]);

  useLayoutEffect(() => {
    if (!stickToBottomRef.current) return;
    if (!hasInitialScrolledRef.current) {
      if (messages.length > 0 || isRunning) {
        const el = scrollContainerRef.current;
        if (el) {
          el.scrollTop = el.scrollHeight;
        } else {
          bottomRef.current?.scrollIntoView({ behavior: 'auto' });
        }
        hasInitialScrolledRef.current = true;
      }
      return;
    }
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [
    messages.length,
    isRunning,
    activeRun?.trace.length,
    activeRun?.streamingMarkdown.length,
    awaitingReplySince,
    pendingUserText,
  ]);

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
    stickToBottomRef.current = distanceFromBottom < 120;
  };

  const resizeTextarea = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(120, Math.max(40, el.scrollHeight))}px`;
  };

  const submitPrompt = async (
    text: string,
    extra?: {
      taskContextId?: string;
      replyToMessageId?: string;
      selectedOptionIds?: string[];
      customAnswer?: string;
      useComposerAttachments?: boolean;
      recoveryAction?: 'continue' | 'retry';
    },
  ) => {
    const trimmed = text.trim();
    const attachNow = extra?.useComposerAttachments !== false && !extra?.replyToMessageId;
    const attached = attachNow ? media.readyAttachments : [];
    const attachmentIds = attached.map((a) => a.id);
    if ((!trimmed && attachmentIds.length === 0) || submitting || (attachNow && media.isUploading)) return;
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
    if (!willQueue) {
      setPendingUserText(messagePayload);
      setPendingUserAttachments(attached);
      hasInitialScrolledRef.current = true;
      stickToBottomRef.current = true;
    }
    setDraft('');
    if (attachNow && attached.length > 0) media.clearAll();
    if (textareaRef.current) textareaRef.current.style.height = '40px';

    const sentAt = Date.now();
    try {
      const res = await api.sendChat(messagePayload, 'general', false, true, {
        taskContextId: effectiveTaskId,
        replyToMessageId: extra?.replyToMessageId,
        selectedOptionIds: extra?.selectedOptionIds,
        customAnswer: extra?.customAnswer,
        attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        recoveryAction: extra?.recoveryAction,
      });
      if ('queue' in res && Array.isArray(res.queue)) {
        onQueueChanged(res.queue);
      }
      if ('queued' in res && res.queued) {
        setPendingUserText(null);
        setPendingUserAttachments([]);
      } else if ('accepted' in res && res.accepted) {
        setAwaitingReplySince(sentAt);
      } else {
        setPendingUserText(null);
        setPendingUserAttachments([]);
      }
    } catch (err) {
      setDraft(trimmed);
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
      stickToBottomRef.current = true;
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

  const isPaused = control && control.state !== 'active';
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

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#f5f6f8] dark:bg-[#090b0f]">
      {/* Compact Top Floating Voice Pill (only renders while recording) */}
      <VoiceRecordingPill voice={voice} />

      {/* Scrollable Open Editorial Message Stream */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 scroll-y-touch px-4 py-4 space-y-5"
      >
        {messages.length === 0 && !showPendingBubble && !isRunning && (
          <div className="pt-6 space-y-6">
            <div className="text-center space-y-1.5 px-3">
              <div className="w-12 h-12 rounded-2xl bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.08] text-emerald-600 dark:text-emerald-400 mx-auto flex items-center justify-center mb-3">
                <Sparkles className="w-5 h-5" />
              </div>
              <h2 className="text-[20px] font-bold tracking-tight text-slate-950 dark:text-[#f4f6fa]">
                Steward
              </h2>
              <p className="text-[14px] text-slate-500 dark:text-[#9ba3b4] leading-relaxed max-w-[290px] mx-auto">
                Delegate work across your coding windows, review blockers, or ask anything about your Mac.
              </p>
            </div>

            <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
              {STARTER_PROMPTS.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.prompt}
                    type="button"
                    onClick={() => void submitPrompt(item.prompt)}
                    className="w-full min-h-[54px] px-4 py-3 active:bg-slate-100/80 dark:active:bg-[#1a1f2b] flex items-center gap-3 text-left transition"
                  >
                    <Icon className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span className="text-[14.5px] font-medium text-slate-900 dark:text-[#f4f6fa] flex-1 leading-snug">
                      {item.label}
                    </span>
                    <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
                  </button>
                );
              })}
            </div>
          </div>
        )}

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
                    <div className="rounded-[20px] rounded-br-[4px] bg-[#e6f7f0] text-[#064e3b] dark:bg-[#182722] dark:text-[#ecfdf5] px-4 py-2.5">
                      <MarkdownView content={m.markdown} />
                    </div>
                  )}
                </div>
                <span className="text-[11.5px] text-slate-400 dark:text-[#687182] mt-1 px-1 tabular-nums">
                  {relativeTimeAgo(m.timestamp)}
                </span>
              </div>
            );
          }

          return (
            <div key={m.id} className="flex flex-col items-start">
              <div className="w-full px-0.5">
                <MessageTraceDrawer
                  trace={m.trace}
                  steps={m.steps}
                  durationMs={m.durationMs}
                  model={m.model}
                  onInspectItem={(item) =>
                    router.openSheet({ kind: 'trace', traceId: item.id, traceMsgId: m.id })
                  }
                />

                <MarkdownView content={m.markdown} />

                {m.attachments && m.attachments.length > 0 && (
                  <div className="mt-3">
                    <MessageAttachmentsGrid attachments={m.attachments} onPreviewImage={onPreviewImage} />
                  </div>
                )}

                {m.proactiveAlerts && m.proactiveAlerts.length > 0 && (
                  <ProactiveAlertsBlock
                    alerts={m.proactiveAlerts}
                    onTriggerPrompt={(p, tid) => void submitPrompt(p, { taskContextId: tid })}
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
                      void submitPrompt(ans.displayText, {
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
                      onSelect={handleSuggestedAction}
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

              <span className="text-[11.5px] text-slate-400 dark:text-[#687182] mt-1.5 px-0.5 tabular-nums">
                {relativeTimeAgo(m.timestamp)}
              </span>
            </div>
          );
        })}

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
                <div className="rounded-[20px] rounded-br-[4px] px-4 py-2.5 bg-[#e6f7f0] text-[#064e3b] dark:bg-[#182722] dark:text-[#ecfdf5] text-[15px]">
                  {pendingUserText}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Compact Live Run Status + Immediate Streaming Text */}
        {isRunning && activeRun && (
          <LiveActivityCard
            run={activeRun}
            onStop={() => void handleStop()}
            stopping={stopping}
            onInspectItem={(item) =>
              router.openSheet({ kind: 'trace', traceId: item.id, traceMsgId: 'live' })
            }
          />
        )}

        {!isRunning && (submitting || awaitingReplySince !== null) && (
          <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-full bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] text-[13px] text-slate-600 dark:text-[#9ba3b4]">
            <Loader2 className="w-4 h-4 animate-spin text-emerald-500" />
            <span>Starting Steward…</span>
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

        <div ref={bottomRef} />
      </div>

      {/* Floating Clean Pill Composer */}
      <div className="shrink-0 px-3 pt-2 pb-2.5 bg-[#f5f6f8] dark:bg-[#090b0f] space-y-2">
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
          <div className="px-3 py-1.5 rounded-full bg-white border border-emerald-500/30 dark:bg-[#12151c] dark:border-emerald-500/30 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => onOpenTask(activeTaskContext.id)}
              className="flex items-center gap-2 min-w-0 text-left pl-1"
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
              className="w-9 h-9 rounded-full flex items-center justify-center text-slate-400 active:bg-slate-100 dark:active:bg-white/[0.06] shrink-0"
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

        <PendingAttachmentsBar
          items={media.items}
          onRemove={media.removeItem}
          onRetry={media.retryItem}
          onPreviewImage={onPreviewImage}
        />

        <div className="relative">
          {showComposerMenu && tasks.length > 0 && (
            <>
              <div
                className="fixed inset-0 z-30"
                aria-hidden="true"
                onClick={() => router.closeSheet()}
              />
              <div
                role="menu"
                aria-label="Add to message"
                className="absolute left-0 bottom-[calc(100%+8px)] z-40 w-[216px] rounded-2xl bg-white/95 dark:bg-[#161a23]/95 backdrop-blur-xl border border-slate-200/90 dark:border-white/[0.1] shadow-[0_10px_30px_rgba(15,23,42,0.14)] dark:shadow-[0_12px_32px_rgba(0,0,0,0.5)] p-1.5 space-y-0.5 animate-fade-in"
              >
                <button
                  type="button"
                  role="menuitem"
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
                  role="menuitem"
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
              </div>
            </>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (hasComposerContent) {
                if (showComposerMenu) router.closeSheet();
                void submitPrompt(draft);
              }
            }}
            className="flex items-end gap-0.5 rounded-[26px] bg-white border border-slate-200/80 dark:bg-[#12151c] dark:border-white/[0.08] p-1"
          >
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
              aria-haspopup={tasks.length > 0 ? 'menu' : 'dialog'}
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

            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                resizeTextarea();
              }}
              onFocus={() => {
                if (showComposerMenu) router.closeSheet();
              }}
              onPaste={media.handlePaste}
              enterKeyHint="enter"
              placeholder={
                isRunning
                  ? 'Queue a follow-up…'
                  : media.items.length > 0
                    ? 'Add a note…'
                    : activeTaskContext
                      ? `Message #${activeTaskContext.shortId}…`
                      : 'Ask Steward…'
              }
              className="flex-1 min-w-0 min-h-[44px] max-h-[120px] bg-transparent pl-1.5 pr-1 py-2.5 text-[16px] leading-snug text-slate-950 placeholder:text-slate-400 focus:outline-none dark:text-[#f4f6fa] dark:placeholder:text-[#687182] resize-none"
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
            ) : (
              <button
                type="submit"
                disabled={submitting || media.isUploading || voice.state === 'transcribing' || !hasComposerContent}
                aria-label={isRunning ? 'Queue message' : 'Send message'}
                className="w-11 h-11 rounded-full bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-95 disabled:opacity-30 flex items-center justify-center shrink-0 transition"
              >
                {submitting || media.isUploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowUp className="w-5 h-5" />}
              </button>
            )}
          </form>
        </div>
      </div>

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
                      {t.shortId} · {t.progress}%{t.windowApp ? ` · ${t.windowApp}` : ''}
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
};
