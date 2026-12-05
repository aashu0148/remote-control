import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  Cpu,
  Hash,
  ListChecks,
  Loader2,
  PauseCircle,
  Send,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { api, relativeTimeAgo } from '../api';
import type {
  AgentTask,
  ChatMessage,
  ChatRunState,
  ChatTraceItem,
  ConfirmationRequest,
  ControlStatus,
  SuggestedAction,
} from '../types';
import { BottomSheet } from './BottomSheet';
import { LiveActivityCard, MessageTraceDrawer, TraceDetailSheet } from './ChatTraceView';
import {
  InteractiveQuestionCard,
  ProactiveAlertsBlock,
  SuggestedActionsBar,
  TaskUpdatesBlock,
} from './InteractiveCards';
import { MarkdownView } from './MarkdownView';

interface Props {
  messages: ChatMessage[];
  activeRun: ChatRunState | null;
  connected: boolean;
  confirmations: ConfirmationRequest[];
  control: ControlStatus | null;
  tasks: AgentTask[];
  activeTaskContext: AgentTask | null;
  onSelectTaskContext: (task: AgentTask | null) => void;
  onOpenTask: (taskId: string) => void;
  onSyncChat: (messages: ChatMessage[], activeRun: ChatRunState | null) => void;
  onResumeControl: () => void;
  onResolveConfirmation: (id: string, approve: boolean) => void;
  onPreviewImage: (url: string, caption: string) => void;
}

const STARTER_PROMPTS = [
  {
    icon: ListChecks,
    label: 'Delegate an ongoing objective',
    prompt: 'Keep working on my current project until the open tasks and tests are complete — ask me any quick clarifying questions first',
  },
  {
    icon: Sparkles,
    label: 'Catch me up & spot blockers',
    prompt: 'Summarize everything since I left',
  },
  {
    icon: Cpu,
    label: 'Check coding agents & active tasks',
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
  activeRun,
  connected,
  confirmations,
  control,
  tasks,
  activeTaskContext,
  onSelectTaskContext,
  onOpenTask,
  onSyncChat,
  onResumeControl,
  onResolveConfirmation,
  onPreviewImage,
}) => {
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [awaitingReplySince, setAwaitingReplySince] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [inspectedTrace, setInspectedTrace] = useState<ChatTraceItem | null>(null);
  const [showTaskPicker, setShowTaskPicker] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const stickToBottomRef = useRef(true);
  const hasInitialScrolledRef = useRef(false);

  const isRunning = Boolean(activeRun && activeRun.status === 'running');
  const busy = submitting || isRunning || awaitingReplySince !== null;

  // Clear awaitingReplySince once activeRun begins or a new Steward reply arrives
  useEffect(() => {
    if (isRunning && awaitingReplySince !== null) {
      setAwaitingReplySince(null);
      setPendingUserText(null);
    }
  }, [isRunning, awaitingReplySince]);

  useEffect(() => {
    if (awaitingReplySince === null) return;
    const latestSteward = [...messages].reverse().find((m) => m.role === 'steward');
    if (latestSteward && new Date(latestSteward.timestamp).getTime() >= awaitingReplySince - 2000) {
      setAwaitingReplySince(null);
      setPendingUserText(null);
    }
  }, [messages, awaitingReplySince]);

  // Safety timeout for fast-path awaiting state if connection drops right after accept
  useEffect(() => {
    if (awaitingReplySince === null) return;
    const timer = window.setTimeout(() => {
      void api
        .getChat('general')
        .then((res) => {
          onSyncChat(res.messages, res.activeRun ?? null);
          if (!res.activeRun) {
            setAwaitingReplySince(null);
            setPendingUserText(null);
          }
        })
        .catch(() => undefined);
    }, 3500);
    return () => window.clearTimeout(timer);
  }, [awaitingReplySince, onSyncChat]);

  // Fallback polling if WS is temporarily offline while Claude is running
  useEffect(() => {
    if (connected || (!isRunning && awaitingReplySince === null)) return;
    const id = window.setInterval(() => {
      void api
        .getChat('general')
        .then((res) => {
          onSyncChat(res.messages, res.activeRun ?? null);
          if (!res.activeRun) {
            setAwaitingReplySince(null);
            setPendingUserText(null);
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(id);
  }, [connected, isRunning, awaitingReplySince, onSyncChat]);

  useEffect(() => {
    if (!isRunning) {
      setStopping(false);
    }
  }, [isRunning]);

  // Jump to the bottom instantly before paint when opening the chat (or when initial history loads),
  // and keep smooth scrolling only for new messages/activity arriving while the chat is already open.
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

  // If the user is inspecting a live trace item in the BottomSheet, keep it updated live
  const liveInspectedItem = useMemo(() => {
    if (!inspectedTrace) return null;
    if (activeRun) {
      const fresh = activeRun.trace.find((t) => t.id === inspectedTrace.id);
      if (fresh) return fresh;
    }
    return inspectedTrace;
  }, [inspectedTrace, activeRun]);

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
    el.style.height = `${Math.min(120, Math.max(44, el.scrollHeight))}px`;
  };

  const submitPrompt = async (
    text: string,
    extra?: {
      taskContextId?: string;
      replyToMessageId?: string;
      selectedOptionIds?: string[];
      customAnswer?: string;
    },
  ) => {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    const effectiveTaskId = extra?.taskContextId ?? activeTaskContext?.id;
    const messagePayload =
      activeTaskContext && !trimmed.toUpperCase().includes(activeTaskContext.shortId.toUpperCase()) && !extra?.replyToMessageId
        ? `[#${activeTaskContext.shortId}] ${trimmed}`
        : trimmed;

    setSubmitting(true);
    setSendError(null);
    setPendingUserText(messagePayload);
    setDraft('');
    hasInitialScrolledRef.current = true;
    stickToBottomRef.current = true;
    if (textareaRef.current) textareaRef.current.style.height = '44px';

    const sentAt = Date.now();
    try {
      const res = await api.sendChat(messagePayload, 'general', false, true, {
        taskContextId: effectiveTaskId,
        replyToMessageId: extra?.replyToMessageId,
        selectedOptionIds: extra?.selectedOptionIds,
        customAnswer: extra?.customAnswer,
      });
      if ('accepted' in res && res.accepted) {
        setAwaitingReplySince(sentAt);
      } else {
        setPendingUserText(null);
      }
    } catch (err) {
      setDraft(trimmed);
      setPendingUserText(null);
      setAwaitingReplySince(null);
      setSendError(err instanceof Error ? err.message : 'Failed to send message to Steward');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSuggestedAction = (action: SuggestedAction) => {
    if (action.kind === 'view_task' && action.taskId) {
      onOpenTask(action.taskId);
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

  const isPaused = control && (control.state !== 'active' || control.humanActive);
  const showPendingBubble =
    pendingUserText &&
    !messages.some(
      (m) =>
        m.role === 'user' &&
        m.markdown.trim() === pendingUserText &&
        Date.now() - new Date(m.timestamp).getTime() < 20_000,
    );

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#f4f6f9] dark:bg-[#06080c]">
      {/* Scrollable Message List */}
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 scroll-y-touch px-4 py-4 space-y-3.5"
      >
        {messages.length === 0 && !showPendingBubble && !isRunning && (
          <div className="pt-4 space-y-5">
            <div className="text-center space-y-2 px-2">
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-300/80 text-emerald-700 dark:bg-emerald-500/12 dark:border-emerald-500/30 dark:text-emerald-400 mx-auto flex items-center justify-center">
                <Sparkles className="w-6 h-6" />
              </div>
              <h2 className="text-[19px] font-bold tracking-tight text-slate-950 dark:text-white">Steward Project Owner</h2>
              <p className="text-[14px] text-slate-600 dark:text-slate-400 leading-relaxed">
                Delegate full objectives across your coding agent windows, review decisions & blockers, or collaborate with selectable next steps.
              </p>
            </div>

            <div className="space-y-2">
              {STARTER_PROMPTS.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.prompt}
                    type="button"
                    onClick={() => void submitPrompt(item.prompt)}
                    className="w-full min-h-[52px] px-4 py-3 rounded-2xl bg-white border border-slate-200/90 shadow-xs active:bg-slate-50 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:active:bg-[#161b24] active:scale-[0.985] flex items-center gap-3 text-left transition"
                  >
                    <div className="w-9 h-9 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 dark:bg-emerald-500/10 dark:border-emerald-500/20 dark:text-emerald-400 flex items-center justify-center shrink-0">
                      <Icon className="w-4 h-4" />
                    </div>
                    <span className="text-[14px] font-medium text-slate-900 dark:text-slate-200 leading-snug">
                      {item.label}
                    </span>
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

          return (
            <div key={m.id} className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}>
              <div
                className={`rounded-2xl px-4 py-3 ${
                  isUser
                    ? 'max-w-[90%] bg-emerald-50 border border-emerald-300/90 text-slate-900 dark:bg-emerald-500/18 dark:border-emerald-500/35 dark:text-emerald-50 rounded-br-md'
                    : 'bg-white border border-slate-200/90 shadow-[0_1px_2px_rgba(15,23,42,0.04)] text-slate-900 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:text-slate-200 rounded-bl-md w-full max-w-[96%]'
                }`}
              >
                {!isUser && (
                  <MessageTraceDrawer
                    trace={m.trace}
                    steps={m.steps}
                    durationMs={m.durationMs}
                    model={m.model}
                    onInspectItem={(item) => setInspectedTrace(item)}
                  />
                )}

                <MarkdownView content={m.markdown} />

                {!isUser && m.proactiveAlerts && m.proactiveAlerts.length > 0 && (
                  <ProactiveAlertsBlock
                    alerts={m.proactiveAlerts}
                    onTriggerPrompt={(p, tid) => void submitPrompt(p, { taskContextId: tid })}
                    onOpenTask={onOpenTask}
                  />
                )}

                {!isUser && m.taskUpdates && m.taskUpdates.length > 0 && (
                  <TaskUpdatesBlock updates={m.taskUpdates} onOpenTask={onOpenTask} />
                )}

                {!isUser && m.interactivePrompt && (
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

                {!isUser &&
                  m.suggestedActions &&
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
                    className="mt-2.5 block w-full overflow-hidden rounded-xl border border-slate-200 dark:border-white/[0.1] text-left active:opacity-90"
                  >
                    <img
                      src={m.screenshotUrl}
                      alt="Host screenshot"
                      loading="lazy"
                      decoding="async"
                      className="w-full block"
                    />
                    <div className="px-2.5 py-1.5 bg-slate-100 text-slate-600 dark:bg-[#0b0f16]/90 dark:text-slate-400 text-[12px]">
                      Screenshot · tap to zoom
                    </div>
                  </button>
                )}

                {m.screenshots && (m.screenshots.beforeUrl || m.screenshots.afterUrl) && (
                  <div
                    className={`grid gap-2 mt-2.5 ${
                      m.screenshots.beforeUrl && m.screenshots.afterUrl ? 'grid-cols-2' : 'grid-cols-1'
                    }`}
                  >
                    {m.screenshots.beforeUrl && (
                      <button
                        type="button"
                        onClick={() => onPreviewImage(m.screenshots!.beforeUrl!, 'Before Action')}
                        className="text-left active:opacity-90"
                      >
                        <div className="text-[12px] text-slate-600 dark:text-slate-400 mb-1 font-medium">Before</div>
                        <img
                          src={m.screenshots.beforeUrl}
                          alt="Before"
                          loading="lazy"
                          decoding="async"
                          className="rounded-lg border border-slate-200 dark:border-white/[0.1] w-full"
                        />
                      </button>
                    )}
                    {m.screenshots.afterUrl && (
                      <button
                        type="button"
                        onClick={() => onPreviewImage(m.screenshots!.afterUrl!, 'After Action')}
                        className="text-left active:opacity-90"
                      >
                        <div className="text-[12px] text-slate-600 dark:text-slate-400 mb-1 font-medium">After</div>
                        <img
                          src={m.screenshots.afterUrl}
                          alt="After"
                          loading="lazy"
                          decoding="async"
                          className="rounded-lg border border-slate-200 dark:border-white/[0.1] w-full"
                        />
                      </button>
                    )}
                  </div>
                )}

                {linkedConf && linkedConf.status === 'pending' && (
                  <div className="mt-3 pt-3 border-t border-slate-200 dark:border-white/[0.08] grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => onResolveConfirmation(linkedConf.id, false)}
                      className="h-11 rounded-xl bg-slate-100 border border-slate-300 active:bg-slate-200 text-slate-800 dark:bg-white/[0.08] dark:border-transparent dark:active:bg-white/[0.14] dark:text-slate-100 font-semibold text-[14px] flex items-center justify-center gap-1.5"
                    >
                      <X className="w-4 h-4" /> Deny
                    </button>
                    <button
                      type="button"
                      onClick={() => onResolveConfirmation(linkedConf.id, true)}
                      className="h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[14px] flex items-center justify-center gap-1.5"
                    >
                      <Check className="w-4 h-4" /> Approve
                    </button>
                  </div>
                )}
              </div>

              <span className="text-[12px] text-slate-500 mt-1 px-1 tabular-nums">
                {relativeTimeAgo(m.timestamp)}
              </span>
            </div>
          );
        })}

        {showPendingBubble && (
          <div className="flex flex-col items-end">
            <div className="max-w-[90%] rounded-2xl rounded-br-md px-4 py-3 bg-emerald-50 border border-emerald-300/90 text-slate-900 dark:bg-emerald-500/18 dark:border-emerald-500/35 dark:text-emerald-50 text-[15px] opacity-85">
              {pendingUserText}
            </div>
          </div>
        )}

        {/* Real-Time Claude Thinking & Tool Activity */}
        {isRunning && activeRun && (
          <LiveActivityCard
            run={activeRun}
            onStop={() => void handleStop()}
            stopping={stopping}
            onInspectItem={(item) => setInspectedTrace(item)}
          />
        )}

        {/* Brief initial handoff state before first WS progress frame arrives */}
        {!isRunning && (submitting || awaitingReplySince !== null) && (
          <div className="flex items-start">
            <div className="rounded-2xl rounded-bl-md bg-white border border-slate-200/90 shadow-xs text-slate-700 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:text-slate-300 px-4 py-3 flex items-center gap-2.5 text-[14px]">
              <Loader2 className="w-4 h-4 animate-spin text-emerald-600 dark:text-emerald-400" />
              <span>Starting Steward…</span>
            </div>
          </div>
        )}

        {sendError && (
          <div className="rounded-2xl bg-rose-50 border border-rose-300 text-rose-800 dark:bg-rose-500/15 dark:border-rose-500/35 dark:text-rose-200 px-4 py-3 flex items-start justify-between gap-2.5 text-[13px]">
            <div className="flex items-start gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <span>{sendError}</span>
            </div>
            <button
              type="button"
              onClick={() => setSendError(null)}
              aria-label="Dismiss error"
              className="w-11 h-11 -mr-2 -my-1.5 rounded-xl flex items-center justify-center text-rose-700 active:bg-rose-100 dark:text-rose-300 dark:active:bg-rose-500/20 shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {/* Bottom Composer */}
      <div className="shrink-0 bg-white/95 dark:bg-[#0b0f16]/95 backdrop-blur-xl border-t border-slate-200/90 dark:border-white/[0.08]">
        {isPaused && (
          <div className="px-4 py-2 bg-amber-50 border-b border-amber-200 dark:bg-amber-500/12 dark:border-amber-500/25 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[12px] text-amber-900 dark:text-amber-200 min-w-0">
              <PauseCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span className="truncate">
                {control?.state === 'active' && control?.humanActive
                  ? 'You are active on the Mac'
                  : 'Read-only mode · Resume to run actions'}
              </span>
            </div>
            <button
              type="button"
              onClick={onResumeControl}
              className="min-h-[44px] px-3.5 rounded-xl bg-amber-500 text-white dark:bg-amber-400 dark:text-slate-950 font-semibold text-[13px] shrink-0 active:scale-95"
            >
              {control?.state === 'active' && control?.humanActive ? 'Take Back' : 'Resume'}
            </button>
          </div>
        )}

        {activeTaskContext && (
          <div className="px-3.5 py-2 bg-emerald-50/90 border-b border-emerald-200 dark:bg-emerald-500/12 dark:border-emerald-500/25 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => onOpenTask(activeTaskContext.id)}
              className="flex items-center gap-1.5 min-w-0 text-left"
            >
              <span className="px-1.5 py-0.5 rounded-md bg-emerald-600 text-white dark:bg-emerald-500 dark:text-slate-950 text-[11px] font-bold tabular-nums shrink-0">
                #{activeTaskContext.shortId}
              </span>
              <span className="text-[12px] font-semibold text-emerald-950 dark:text-emerald-200 truncate">
                {activeTaskContext.title}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onSelectTaskContext(null)}
              aria-label="Clear task context"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-emerald-700 active:bg-emerald-100 dark:text-emerald-300 dark:active:bg-emerald-500/20 shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (isRunning) {
              void handleStop();
            } else {
              void submitPrompt(draft);
            }
          }}
          className="px-3.5 py-2.5 flex items-end gap-2"
        >
          {tasks.length > 0 && (
            <button
              type="button"
              onClick={() => setShowTaskPicker(true)}
              aria-label="Reference a task"
              className={`w-11 h-11 rounded-2xl border flex items-center justify-center shrink-0 transition active:scale-95 ${
                activeTaskContext
                  ? 'bg-emerald-50 border-emerald-400 text-emerald-700 dark:bg-emerald-500/18 dark:border-emerald-500/40 dark:text-emerald-300'
                  : 'bg-slate-100 border-slate-300/90 text-slate-600 active:bg-slate-200 dark:bg-[#161b24] dark:border-white/[0.1] dark:text-slate-300'
              }`}
            >
              <Hash className="w-4 h-4" />
            </button>
          )}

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
                if (!busy) void submitPrompt(draft);
              }
            }}
            enterKeyHint="send"
            placeholder={
              isRunning
                ? 'Steward is working…'
                : activeTaskContext
                  ? `Message about #${activeTaskContext.shortId}…`
                  : 'Delegate an objective or ask Steward…'
            }
            className="flex-1 min-h-[44px] max-h-[120px] rounded-2xl bg-slate-100 border border-slate-300/90 px-4 py-2.5 text-[16px] leading-snug text-slate-950 placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:bg-[#161b24] dark:border-white/[0.1] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500 resize-none"
          />

          {isRunning ? (
            <button
              type="button"
              onClick={() => void handleStop()}
              disabled={stopping}
              aria-label="Stop Claude"
              className="w-11 h-11 rounded-2xl bg-rose-600 active:bg-rose-700 dark:bg-rose-500 dark:active:bg-rose-400 active:scale-95 disabled:opacity-40 text-white flex items-center justify-center shrink-0 transition"
            >
              {stopping ? <Loader2 className="w-5 h-5 animate-spin" /> : <Square className="w-4 h-4 fill-current" />}
            </button>
          ) : (
            <button
              type="submit"
              disabled={busy || !draft.trim()}
              aria-label="Send message"
              className="w-11 h-11 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-95 disabled:opacity-35 flex items-center justify-center shrink-0 transition"
            >
              {busy ? <Loader2 className="w-5 h-5 animate-spin" /> : <Send className="w-5 h-5" />}
            </button>
          )}
        </form>
      </div>

      {/* Native Mobile Bottom Sheet to Inspect Full Thinking / Tool Command & Output */}
      <TraceDetailSheet item={liveInspectedItem} onClose={() => setInspectedTrace(null)} />

      {/* Slide-Up Bottom Sheet to Reference an Active Task in Conversation */}
      <BottomSheet
        open={showTaskPicker}
        onClose={() => setShowTaskPicker(false)}
        title="Reference a Task"
        subtitle="Attach task context so Steward updates or discusses it directly"
      >
        <div className="space-y-2">
          {activeTaskContext && (
            <button
              type="button"
              onClick={() => {
                onSelectTaskContext(null);
                setShowTaskPicker(false);
              }}
              className="w-full min-h-[48px] px-3.5 py-2.5 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-700 dark:bg-white/[0.06] dark:text-slate-300 text-[14px] font-medium text-left"
            >
              Clear attached task context
            </button>
          )}
          {tasks.map((t) => {
            const selected = activeTaskContext?.id === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  onSelectTaskContext(t);
                  setShowTaskPicker(false);
                }}
                className={`w-full min-h-[52px] px-3.5 py-2.5 rounded-xl border text-left flex items-center justify-between gap-2 transition ${
                  selected
                    ? 'bg-emerald-50 border-emerald-500 dark:bg-emerald-500/18 dark:border-emerald-400'
                    : 'bg-slate-50 border-slate-200/90 active:bg-slate-100 dark:bg-white/[0.04] dark:border-white/[0.08]'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300 text-[11px] font-bold tabular-nums">
                      #{t.shortId}
                    </span>
                    <span className="text-[14px] font-semibold text-slate-950 dark:text-white truncate">{t.title}</span>
                  </div>
                  <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5 truncate">
                    {t.status} · {t.progress}%{t.windowApp ? ` · ${t.windowApp}` : ''}
                  </div>
                </div>
                {selected && <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />}
              </button>
            );
          })}
        </div>
      </BottomSheet>
    </div>
  );
};
