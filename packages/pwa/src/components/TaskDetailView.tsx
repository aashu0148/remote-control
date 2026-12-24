import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  Bot,
  Check,
  CheckCircle2,
  ChevronRight,
  Circle,
  Clock,
  Edit3,
  Layers,
  Loader2,
  MoreHorizontal,
  Paperclip,
  Pause,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { api, relativeTimeAgo, relativeTimeUntil } from '../api';
import { type TaskWorkspaceTab, useAppRoute, useRouter } from '../router';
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
  TaskActivityEntry,
  TaskPriority,
  WindowEntry,
} from '../types';
import { BottomSheet, ConfirmSheet } from './BottomSheet';
import { ChatQueueBar } from './ChatQueueBar';
import { TaskPromptActionsSheet, formatStalePromptAge } from './TaskPromptActionsSheet';
import {
  LiveActivityCard,
  MessageTraceDrawer,
  TraceDetailSheet,
  findTraceItemInChannel,
} from './ChatTraceView';
import { InteractiveQuestionCard, ProactiveAlertsBlock, SuggestedActionsBar } from './InteractiveCards';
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
  useHandsFreeVoice,
} from './HandsFreeVoiceDock';
import {
  isVoiceStopCommand,
  useVoiceInput,
  VoiceMicButton,
  VoiceRecordingPill,
} from './VoiceInputButton';

interface Props {
  task: AgentTask;
  allTasks: AgentTask[];
  windows: WindowEntry[];
  messages: ChatMessage[];
  chatLoaded: boolean;
  activeRun: ChatRunState | null;
  queue: QueuedChatItem[];
  connected: boolean;
  control: ControlStatus | null;
  confirmations: ConfirmationRequest[];
  onSyncChat: (messages: ChatMessage[], activeRun: ChatRunState | null, queue?: QueuedChatItem[]) => void;
  onQueueChanged: (queue: QueuedChatItem[]) => void;
  onResumeControl: () => void;
  onResolveConfirmation: (id: string, approve: boolean) => void;
  onRecheckPending?: (req?: PendingRecheckRequest) => void;
  onBack: () => void;
  onDiscussInChat: (task: AgentTask) => void;
  onOpenWindow: (windowId: string) => void;
  onPreviewImage: (url: string, caption: string) => void;
  onTaskChanged: (task: AgentTask) => void;
  onTaskDeleted: (taskId: string) => void;
  onNotify: (title: string, body: string) => void;
  voiceEnabled?: boolean;
  handsFreeMode?: boolean;
  handsFreeMuted?: boolean;
  onHandsFreeMutedChange?: (muted: boolean) => void;
  onOpenVoiceSetup?: () => void;
}

  // TaskWorkspaceTab imported from ../router

function statusLabel(task: AgentTask): { label: string; dot: string } {
  if (task.isChecking) return { label: 'Checking…', dot: 'bg-emerald-500 live-pulse-dot' };
  if (task.waitingOnTaskShortId) return { label: `Waiting on ${task.waitingOnTaskShortId}`, dot: 'bg-amber-500' };
  switch (task.status) {
    case 'active':
      return { label: 'Running', dot: 'bg-emerald-500' };
    case 'waiting_user':
      return { label: 'Waiting on You', dot: 'bg-amber-500' };
    case 'blocked':
      return { label: 'Blocked', dot: 'bg-rose-500' };
    case 'paused':
      return { label: 'Paused', dot: 'bg-slate-400' };
    case 'stale':
      return { label: 'Stale', dot: 'bg-amber-500' };
    case 'completed':
      return { label: 'Completed', dot: 'bg-emerald-500' };
    default:
      return { label: 'Failed', dot: 'bg-rose-500' };
  }
}

function activityKindLabel(kind: TaskActivityEntry['kind']): { label: string; color: string } {
  switch (kind) {
    case 'instructed_window':
      return { label: 'Instructed Window', color: 'text-emerald-700 dark:text-emerald-400' };
    case 'decision':
      return { label: 'Decision', color: 'text-slate-700 dark:text-slate-300' };
    case 'blocker':
      return { label: 'Blocker', color: 'text-rose-600 dark:text-rose-400' };
    case 'question_asked':
      return { label: 'Question Asked', color: 'text-amber-700 dark:text-amber-400' };
    case 'user_answered':
      return { label: 'Your Answer', color: 'text-emerald-700 dark:text-emerald-400' };
    case 'milestone_done':
      return { label: 'Milestone Done', color: 'text-emerald-700 dark:text-emerald-400' };
    case 'completed':
      return { label: 'Completed', color: 'text-emerald-700 dark:text-emerald-400' };
    case 'paused':
      return { label: 'Paused', color: 'text-slate-500 dark:text-[#9ba3b4]' };
    case 'resumed':
      return { label: 'Resumed', color: 'text-emerald-700 dark:text-emerald-400' };
    case 'stale':
      return { label: 'Marked Stale', color: 'text-amber-700 dark:text-amber-400' };
    case 'schedule_updated':
      return { label: 'Schedule Changed', color: 'text-slate-600 dark:text-slate-300' };
    case 'user_updated':
      return { label: 'Updated', color: 'text-slate-600 dark:text-slate-300' };
    case 'error':
      return { label: 'Error', color: 'text-rose-600 dark:text-rose-400' };
    default:
      return { label: 'Observation', color: 'text-slate-500 dark:text-[#9ba3b4]' };
  }
}

function formatCadence(task: AgentTask): string {
  if (!task.schedule.enabled) return 'Paused';
  if (task.schedule.mode === 'interval') {
    const m = task.schedule.intervalMinutes ?? 10;
    return m >= 60 && m % 60 === 0 ? `Every ${m / 60}h` : `Every ${m}m`;
  }
  if (task.schedule.mode === 'cron' && task.schedule.cron) return `Cron (${task.schedule.cron})`;
  if (task.schedule.mode === 'once' && task.schedule.runAt) return `Once (${relativeTimeUntil(task.schedule.runAt)})`;
  return 'Scheduled';
}

export const TaskDetailView: React.FC<Props> = React.memo(({
  task,
  allTasks,
  windows,
  messages,
  chatLoaded,
  activeRun,
  queue,
  connected,
  control,
  confirmations,
  onSyncChat,
  onQueueChanged,
  onResumeControl,
  onResolveConfirmation,
  onRecheckPending,
  onBack,
  onOpenWindow,
  onPreviewImage,
  onTaskChanged,
  onTaskDeleted,
  onNotify,
  voiceEnabled = false,
  handsFreeMode = false,
  handsFreeMuted,
  onHandsFreeMutedChange,
  onOpenVoiceSetup,
}) => {
  const router = useRouter();
  const route = useAppRoute();
  const workspaceTab: TaskWorkspaceTab = route.page.kind === 'task' ? route.page.tab : 'thread';
  const showEditSheet = route.sheet?.kind === 'edit-task';
  const showDeleteConfirm = route.sheet?.kind === 'delete-task';
  const showPromptActions = route.sheet?.kind === 'prompt-actions';
  const attachSheetOpen = route.sheet?.kind === 'attach';
  const traceSheetId = route.sheet?.kind === 'trace' ? route.sheet.traceId ?? null : null;
  const traceSheetMsgId = route.sheet?.kind === 'trace' ? route.sheet.traceMsgId : undefined;
  const [busy, setBusy] = useState(false);
  const [newMilestone, setNewMilestone] = useState('');

  // Thread chat states
  const channel = `task:${task.id}`;
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [awaitingReplySince, setAwaitingReplySince] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [pendingUserAttachments, setPendingUserAttachments] = useState<MediaAttachment[]>([]);
  const [queueBusyIds, setQueueBusyIds] = useState<Record<string, 'send' | 'delete'>>({});
  const [sendError, setSendError] = useState<string | null>(null);
  const [localHandsFreeMuted, setLocalHandsFreeMuted] = useState(false);
  const effectiveHandsFreeMuted = handsFreeMuted ?? localHandsFreeMuted;
  const setEffectiveHandsFreeMuted = onHandsFreeMutedChange ?? setLocalHandsFreeMuted;
  const handsFreeChainRef = useRef<Promise<void>>(Promise.resolve());
  const taskHandsFreeHandlerRef = useRef<(t: string) => Promise<void>>(async () => undefined);

  const media = useMediaAttachments((err) => setSendError(err));
  const voice = useVoiceInput({
    enabled: voiceEnabled && !handsFreeMode,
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

  const isPausedControl = Boolean(control && control.state !== 'active');
  const handsFree = useHandsFreeVoice({
    active: handsFreeMode && workspaceTab === 'thread' && voiceEnabled && !isPausedControl,
    muted: effectiveHandsFreeMuted,
    onMutedChange: setEffectiveHandsFreeMuted,
    onUtterance: (text) => {
      handsFreeChainRef.current = handsFreeChainRef.current
        .then(() => taskHandsFreeHandlerRef.current(text))
        .catch(() => undefined);
    },
    onError: (err) => setSendError(err),
  });

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const stickToBottomRef = useRef(true);
  const hasInitialScrolledRef = useRef(false);

  // Edit form state
  const [editTitle, setEditTitle] = useState(task.title);
  const [editObjective, setEditObjective] = useState(task.objective);
  const [editInstructions, setEditInstructions] = useState(task.instructions);
  const [editCriteriaText, setEditCriteriaText] = useState(task.acceptanceCriteria.join('\n'));
  const [editPriority, setEditPriority] = useState<TaskPriority>(task.priority);
  const [editWindowId, setEditWindowId] = useState(task.windowId ?? '');
  const [editSchedMode, setEditSchedMode] = useState<'interval' | 'cron'>(
    task.schedule.mode === 'cron' ? 'cron' : 'interval',
  );
  const [editIntervalMin, setEditIntervalMin] = useState(task.schedule.intervalMinutes ?? 10);
  const [editCron, setEditCron] = useState(task.schedule.cron ?? '*/15 * * * *');

  const isRunning = Boolean(activeRun && activeRun.status === 'running');
  const chatBusy = submitting || isRunning || awaitingReplySince !== null;
  const hasComposerContent = draft.trim().length > 0 || media.readyIds.length > 0;
  const showStopInComposer = isRunning && !hasComposerContent;

  useEffect(() => {
    hasInitialScrolledRef.current = false;
    stickToBottomRef.current = true;
    setDraft('');
    setPendingUserText(null);
    setPendingUserAttachments([]);
    setAwaitingReplySince(null);
    setSendError(null);
    media.clearAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task.id]);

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
  const taskRef = useRef(task);
  taskRef.current = task;
  const seededEditTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (awaitingReplySince === null) return;
    const timer = window.setTimeout(() => {
      void api
        .getChat(channel)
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
  }, [awaitingReplySince, channel]);

  useEffect(() => {
    if (connected || (!isRunning && awaitingReplySince === null)) return;
    const id = window.setInterval(() => {
      void api
        .getChat(channel)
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
  }, [connected, isRunning, awaitingReplySince, channel]);

  useEffect(() => {
    if (!isRunning) setStopping(false);
  }, [isRunning]);

  useLayoutEffect(() => {
    if (workspaceTab !== 'thread' || !stickToBottomRef.current) return;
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
    workspaceTab,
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

  // Live task updates must preserve unsaved edits.
  useEffect(() => {
    if (!showEditSheet) {
      seededEditTaskIdRef.current = null;
      return;
    }
    if (seededEditTaskIdRef.current === task.id) return;
    seededEditTaskIdRef.current = task.id;
    const current = taskRef.current;
    setEditTitle(current.title);
    setEditObjective(current.objective);
    setEditInstructions(current.instructions);
    setEditCriteriaText(current.acceptanceCriteria.join('\n'));
    setEditPriority(current.priority);
    setEditWindowId(current.windowId ?? '');
    setEditSchedMode(current.schedule.mode === 'cron' ? 'cron' : 'interval');
    setEditIntervalMin(current.schedule.intervalMinutes ?? 10);
    setEditCron(current.schedule.cron ?? '*/15 * * * *');
  }, [showEditSheet, task.id]);

  const boundWindow = useMemo(
    () => (task.windowId ? windows.find((w) => w.id === task.windowId) ?? null : null),
    [windows, task.windowId],
  );

  const siblingWindowTasks = useMemo(() => {
    if (!task.windowId && !task.windowApp) return [];
    return allTasks.filter(
      (t) =>
        t.id !== task.id &&
        t.status !== 'completed' &&
        t.status !== 'failed' &&
        ((task.windowId && t.windowId === task.windowId) ||
          (!task.windowId && task.windowApp && t.windowApp === task.windowApp)),
    );
  }, [allTasks, task]);

  const meta = statusLabel(task);
  const reversedActivity = useMemo(() => [...task.activity].reverse(), [task.activity]);

  const hasUnansweredPromptInThread = useMemo(
    () => messages.some((m) => m.interactivePrompt && !m.interactivePrompt.answered),
    [messages],
  );

  const pendingRecheckNeeded =
    task.status === 'waiting_user' ||
    task.status === 'blocked' ||
    hasUnansweredPromptInThread ||
    confirmations.some((c) => c.status === 'pending');

  useEffect(() => {
    if (!onRecheckPending || !pendingRecheckNeeded) return;
    onRecheckPending({ scope: 'all', taskIds: [task.id], channels: [channel] });
  }, [onRecheckPending, pendingRecheckNeeded, task.id, channel]);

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

  const submitThreadPrompt = async (
    text: string,
    extra?: {
      replyToMessageId?: string;
      selectedOptionIds?: string[];
      customAnswer?: string;
      useComposerAttachments?: boolean;
      recoveryAction?: 'continue' | 'retry';
      skipBusyGuard?: boolean;
      autoSteerIfQueued?: boolean;
    },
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
    const willQueue = isRunning || awaitingReplySince !== null;
    setSubmitting(true);
    setSendError(null);
    if (!willQueue) {
      setPendingUserText(trimmed);
      setPendingUserAttachments(attached);
      hasInitialScrolledRef.current = true;
      stickToBottomRef.current = true;
    }
    setDraft('');
    if (attachNow && attached.length > 0) media.clearAll();
    if (textareaRef.current) textareaRef.current.style.height = '40px';

    const sentAt = Date.now();
    try {
      const res = await api.sendChat(trimmed, channel, false, true, {
        taskContextId: task.id,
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
        if (
          extra?.autoSteerIfQueued &&
          res.queueItem?.id &&
          Array.isArray(res.queue) &&
          res.queue.length === 1
        ) {
          const steerRes = await api.sendQueuedChatNow(res.queueItem.id, channel).catch(() => null);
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
      const res = await api.deleteQueuedChat(id, channel);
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
      const res = await api.sendQueuedChatNow(id, channel);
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

  const handleStopThread = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      await api.cancelChat(channel);
    } catch (err) {
      setStopping(false);
      setSendError(err instanceof Error ? err.message : 'Could not stop current run');
    }
  };

  taskHandsFreeHandlerRef.current = async (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    setSendError(null);

    if (isRunning && isVoiceStopCommand(trimmed)) {
      await handleStopThread();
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
        await submitThreadPrompt(matched.value || matched.label, {
          replyToMessageId: latestPromptMsg.id,
          selectedOptionIds: [matched.id],
          useComposerAttachments: false,
          skipBusyGuard: true,
          autoSteerIfQueued: true,
        });
      } else {
        await submitThreadPrompt(trimmed, {
          replyToMessageId: latestPromptMsg.id,
          selectedOptionIds: [],
          customAnswer: trimmed,
          useComposerAttachments: false,
          skipBusyGuard: true,
          autoSteerIfQueued: true,
        });
      }
      return;
    }

    await submitThreadPrompt(trimmed, {
      useComposerAttachments: false,
      skipBusyGuard: true,
      autoSteerIfQueued: true,
    });
  };

  const openEdit = () => {
    router.openSheet({ kind: 'edit-task' });
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const updated = await api.updateTask(task.id, {
        title: editTitle.trim(),
        objective: editObjective.trim(),
        instructions: editInstructions.trim(),
        acceptanceCriteria: editCriteriaText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean),
        priority: editPriority,
        windowId: editWindowId || null,
        schedule: {
          enabled:
            task.status !== 'paused' &&
            task.status !== 'stale' &&
            task.status !== 'completed' &&
            task.status !== 'failed',
          mode: editSchedMode,
          intervalMinutes: editSchedMode === 'interval' ? editIntervalMin : undefined,
          cron: editSchedMode === 'cron' ? editCron.trim() : undefined,
        },
      });
      onTaskChanged(updated);
      router.closeSheet();
      onNotify('Task Updated', `Saved changes to ${updated.title}`);
    } catch (err) {
      onNotify('Update Failed', err instanceof Error ? err.message : 'Could not update task');
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePause = async () => {
    setBusy(true);
    try {
      const shouldResume =
        task.status === 'paused' ||
        task.status === 'stale' ||
        task.status === 'completed' ||
        task.status === 'failed';
      const updated = shouldResume ? await api.resumeTask(task.id, false) : await api.pauseTask(task.id);
      onTaskChanged(updated);
      onNotify(
        updated.status === 'paused' ? 'Task Paused' : 'Task Resumed',
        updated.status === 'paused' ? 'Automatic checks paused.' : 'Back on schedule.',
      );
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Failed to update status');
    } finally {
      setBusy(false);
    }
  };

  const handleRunNow = async () => {
    setBusy(true);
    try {
      const res = await api.runTaskNow(task.id);
      onTaskChanged(res.task);
      onNotify('Check Started', `Inspecting ${task.title} now`);
    } catch (err) {
      onNotify('Check Failed', err instanceof Error ? err.message : 'Could not run check');
    } finally {
      setBusy(false);
    }
  };

  const handleComplete = async () => {
    setBusy(true);
    try {
      const updated = await api.completeTask(task.id);
      onTaskChanged(updated);
      onNotify('Task Completed', `${updated.title} marked complete`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not complete task');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    setBusy(true);
    try {
      await api.deleteTask(task.id);
      onTaskDeleted(task.id);
      onNotify('Task Deleted', `Removed ${task.title}`);
    } catch (err) {
      onNotify('Delete Failed', err instanceof Error ? err.message : 'Could not delete task');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleMilestone = async (milestoneId: string) => {
    const nextMilestones = task.milestones.map((m) => (m.id === milestoneId ? { ...m, done: !m.done } : m));
    try {
      const updated = await api.updateTask(task.id, { milestones: nextMilestones });
      onTaskChanged(updated);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not update milestone');
    }
  };

  const handleAddMilestone = async (e: React.FormEvent) => {
    e.preventDefault();
    const mTitle = newMilestone.trim();
    if (!mTitle) return;
    setNewMilestone('');
    try {
      const updated = await api.updateTask(task.id, {
        milestones: [...task.milestones, { title: mTitle, done: false }],
      });
      onTaskChanged(updated);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not add milestone');
    }
  };

  const handleAnswerQuestion = async (payload: {
    selectedOptionIds: string[];
    customAnswer?: string;
    displayText: string;
  }) => {
    setBusy(true);
    try {
      const updated = await api.answerTaskQuestion(task.id, {
        selectedOptionIds: payload.selectedOptionIds,
        customAnswer: payload.customAnswer,
        runImmediately: true,
      });
      onTaskChanged(updated);
      onNotify('Decision Sent', `Applying your choice on ${task.title}`);
    } catch (err) {
      onNotify('Error', err instanceof Error ? err.message : 'Could not submit answer');
    } finally {
      setBusy(false);
    }
  };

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
      {/* Single Clean Top Header + 2-Way Thread | Plan Segment */}
      <header className="safe-top shrink-0 px-3 pb-2.5 bg-[#f5f6f8]/92 dark:bg-[#090b0f]/92 backdrop-blur-xl border-b border-slate-200/70 dark:border-white/[0.06] space-y-2.5 relative">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to Tasks"
            className="w-11 h-11 -ml-1 rounded-xl active:bg-slate-200/70 dark:active:bg-white/[0.06] text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>

          <div className="min-w-0 flex-1">
            <h2 className="text-[15.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate leading-tight">
              {task.title}
            </h2>
            <div className="flex items-center gap-1.5 text-[12px] text-slate-500 dark:text-[#9ba3b4] mt-0.5">
              <span className={`w-2 h-2 rounded-full shrink-0 ${meta.dot}`} />
              <span className="font-semibold text-slate-600 dark:text-[#b4bccb] tabular-nums shrink-0">{task.shortId}</span>
              <span>·</span>
              <span className="truncate" data-task-detail-status={task.status}>{meta.label}</span>
              <span>·</span>
              <span className="tabular-nums shrink-0 font-semibold" data-task-detail-progress={task.progress}>{task.progress}%</span>
            </div>
          </div>

          <button
            type="button"
            onClick={openEdit}
            aria-label="Edit task"
            className="w-11 h-11 rounded-xl bg-white border border-slate-200/80 active:bg-slate-100 text-slate-700 dark:bg-[#12151c] dark:border-white/[0.08] dark:active:bg-[#181c26] dark:text-slate-300 flex items-center justify-center shrink-0"
          >
            <Edit3 className="w-4 h-4" />
          </button>
        </div>

        <div
          role="tablist"
          aria-label="Task workspace view"
          className="grid grid-cols-2 gap-1 p-1 rounded-[14px] bg-[#e8ecf1] dark:bg-[#151922]"
        >
          {(
            [
              { id: 'thread' as TaskWorkspaceTab, label: 'Thread' },
              { id: 'plan' as TaskWorkspaceTab, label: 'Plan' },
            ] as const
          ).map((item) => {
            const active = workspaceTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => router.navigatePage({ kind: 'task', taskId: task.id, tab: item.id })}
                className={`min-h-[44px] rounded-[10px] text-[13.5px] font-semibold transition ${
                  active
                    ? 'bg-white text-slate-950 shadow-xs dark:bg-[#232938] dark:text-[#f4f6fa] dark:shadow-none'
                    : 'text-slate-600 dark:text-[#9ba3b4]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {/* Ultra-thin integrated progress hairline (zero extra height) */}
        <div className="absolute bottom-0 left-0 right-0 h-[2px] bg-transparent overflow-hidden pointer-events-none">
          <div
            className={`h-full transition-all duration-300 ${
              task.status === 'blocked'
                ? 'bg-rose-500'
                : task.status === 'waiting_user' || task.status === 'stale' || task.waitingOnTaskShortId
                  ? 'bg-amber-500'
                  : 'bg-emerald-500'
            }`}
            style={{ width: `${Math.max(4, task.progress)}%` }}
          />
        </div>
      </header>

      {/* =================================================================
          THREAD VIEW (Dedicated Conversation with Steward for This Task)
         ================================================================= */}
      {workspaceTab === 'thread' ? (
        <div className="flex-1 min-h-0 flex flex-col">
          {!handsFreeMode && <VoiceRecordingPill voice={voice} />}
          {/* Minimal 1-Line Context Strip (live status / completion / bound window) */}
          {task.status === 'completed' ? (
            <div className="shrink-0 px-4 py-2.5 bg-emerald-50/90 border-b border-emerald-200/80 dark:bg-emerald-500/[0.1] dark:border-emerald-500/25 flex items-center gap-2 text-[13px] text-emerald-900 dark:text-emerald-200">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span className="truncate flex-1">
                <span className="font-semibold">Completed · 100%</span>
                {task.lastSummary ? ` — ${task.lastSummary}` : ''}
              </span>
            </div>
          ) : task.waitingOnTaskShortId ? (
            <div className="shrink-0 px-4 py-2.5 bg-amber-50/90 border-b border-amber-300/70 dark:bg-amber-500/[0.09] dark:border-amber-500/25 flex items-center gap-2.5 text-[13px]">
              <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <div className="min-w-0 flex-1 text-amber-900 dark:text-amber-200 leading-snug">
                <span className="font-semibold">Waiting on {task.waitingOnTaskShortId}</span>
                {task.waitingOnReason ? ` · ${task.waitingOnReason}` : ''} · Resumes automatically
              </div>
            </div>
          ) : task.status === 'stale' ? (
            <div className="shrink-0 px-4 py-2.5 bg-amber-50/90 border-b border-amber-300/70 dark:bg-amber-500/[0.09] dark:border-amber-500/25 space-y-2 text-[13px]">
              <div className="flex items-center gap-2 text-amber-900 dark:text-amber-200 leading-snug">
                <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-amber-200/80 text-amber-900 dark:bg-amber-500/25 dark:text-amber-200 font-semibold text-[11.5px] shrink-0">
                  Stale
                </span>
                <span className="truncate flex-1">{task.staleNote || 'Moved out of Active due to inactivity'}</span>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleComplete()}
                  className="h-11 px-2 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950 font-semibold text-[13px] disabled:opacity-50"
                >
                  Complete
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleTogglePause()}
                  className="h-11 px-2 rounded-xl bg-white border border-slate-200/80 active:bg-slate-100 text-slate-900 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-[#f4f6fa] font-semibold text-[13px] disabled:opacity-50"
                >
                  Resume
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => router.openSheet({ kind: 'delete-task' })}
                  className="h-11 px-2 rounded-xl bg-rose-50 active:bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300 font-semibold text-[13px] disabled:opacity-50"
                >
                  Delete
                </button>
              </div>
            </div>
          ) : task.staleNote ? (
            <div className="shrink-0 pl-4 pr-2 min-h-[44px] bg-amber-50/90 border-b border-amber-300/70 dark:bg-amber-500/[0.09] dark:border-amber-500/25 flex items-center justify-between gap-2 text-[13px]">
              <span className="truncate text-amber-900 dark:text-amber-200">{task.staleNote}</span>
              <button
                type="button"
                onClick={() => router.openSheet({ kind: 'prompt-actions' })}
                className="min-h-[44px] px-2.5 text-[12.5px] font-semibold text-amber-800 dark:text-amber-300 shrink-0 active:opacity-70"
              >
                Resolve
              </button>
            </div>
          ) : boundWindow ? (
            <div className="shrink-0 px-4 min-h-[44px] border-b border-slate-200/70 dark:border-white/[0.06] flex items-center justify-between gap-2 text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
              <span className="truncate tabular-nums">
                {boundWindow.app}
                {task.schedule.nextCheckAt
                  ? ` · Next ${relativeTimeUntil(task.schedule.nextCheckAt)}`
                  : ''}
              </span>
              <button
                type="button"
                onClick={() => onOpenWindow(boundWindow.id)}
                className="min-h-[44px] -mr-1 px-1.5 text-[12.5px] font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-0.5 shrink-0 active:opacity-70"
              >
                <span>Open Window</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : null}

          {/* Scrollable Dedicated Task Messages */}
          <div
            ref={scrollContainerRef}
            onScroll={handleScroll}
            className="flex-1 min-h-0 scroll-y-touch px-4 py-4 space-y-5"
          >
            {messages.length === 0 && !showPendingBubble && !isRunning && (
              <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-4 space-y-3">
                <div className="text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
                  Task Thread
                </div>
                <p className="text-[14.5px] text-slate-900 dark:text-[#f4f6fa] leading-relaxed">
                  {task.objective}
                </p>
                <p className="text-[13px] text-slate-500 dark:text-[#9ba3b4] leading-relaxed">
                  Steward posts autonomous check-ins, blockers, and decisions for this task here. Send a message below anytime to steer it.
                </p>
                {task.status !== 'completed' && (
                  <button
                    type="button"
                    disabled={busy || task.isChecking}
                    onClick={() => void handleRunNow()}
                    className="h-11 px-4 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950 font-semibold text-[13.5px] inline-flex items-center gap-1.5 disabled:opacity-45"
                  >
                    {task.isChecking ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                    <span>Check Progress Now</span>
                  </button>
                )}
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
                        onTriggerPrompt={(p) => void submitThreadPrompt(p)}
                      />
                    )}

                    {m.interactivePrompt && (
                      <InteractiveQuestionCard
                        prompt={m.interactivePrompt}
                        disabled={chatBusy || busy}
                        onSubmitAnswer={(ans) =>
                          void submitThreadPrompt(ans.displayText, {
                            replyToMessageId: m.id,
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
                          disabled={chatBusy || busy}
                          onSelect={(action: SuggestedAction) => {
                            if (action.kind === 'continue_run') {
                              void submitThreadPrompt(action.prompt || 'Continue where you stopped', {
                                useComposerAttachments: false,
                                recoveryAction: 'continue',
                              });
                            } else if (action.kind === 'retry_run') {
                              void submitThreadPrompt(action.prompt || 'Retry from scratch', {
                                useComposerAttachments: false,
                                recoveryAction: 'retry',
                              });
                            } else if (action.prompt) {
                              void submitThreadPrompt(action.prompt);
                            }
                          }}
                        />
                      )}

                    {m.screenshotUrl && (
                      <button
                        type="button"
                        onClick={() => onPreviewImage(m.screenshotUrl!, `${task.title} Screenshot`)}
                        className="mt-3 block w-full overflow-hidden rounded-2xl border border-slate-200/80 dark:border-white/[0.08] text-left active:opacity-90"
                      >
                        <img
                          src={m.screenshotUrl}
                          alt="Task screenshot"
                          loading="lazy"
                          decoding="async"
                          className="w-full block"
                        />
                        <div className="px-3 py-1.5 bg-white text-slate-500 dark:bg-[#12151c] dark:text-[#9ba3b4] text-[12px]">
                          Tap to zoom
                        </div>
                      </button>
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

            {/* Surface task-level pending question if not already shown inside a thread message */}
            {task.pendingQuestion && !task.pendingQuestion.answered && !hasUnansweredPromptInThread && (
              <div className="rounded-[18px] bg-amber-50/90 border border-amber-300/80 dark:bg-amber-500/[0.09] dark:border-amber-500/28 px-4 py-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[12.5px] font-semibold text-amber-700 dark:text-amber-400">
                    Decision Needed to Continue
                    {formatStalePromptAge(task.pendingQuestion.askedAt ?? task.updatedAt)
                      ? ` · ${formatStalePromptAge(task.pendingQuestion.askedAt ?? task.updatedAt)}`
                      : ''}
                  </div>
                  <button
                    type="button"
                    onClick={() => router.openSheet({ kind: 'prompt-actions' })}
                    aria-label="Prompt options"
                    className="w-11 h-11 -mr-2 -my-2.5 rounded-xl flex items-center justify-center text-amber-800/75 active:bg-amber-200/60 dark:text-amber-300/80 dark:active:bg-amber-500/20 shrink-0"
                  >
                    <MoreHorizontal className="w-4 h-4" />
                  </button>
                </div>
                <InteractiveQuestionCard
                  prompt={task.pendingQuestion}
                  disabled={busy}
                  embedded
                  onSubmitAnswer={(p) => void handleAnswerQuestion(p)}
                />
              </div>
            )}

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

            {isRunning && activeRun && (
              <LiveActivityCard
                run={activeRun}
                onStop={() => void handleStopThread()}
                stopping={stopping}
                onInspectItem={(item) =>
                  router.openSheet({ kind: 'trace', traceId: item.id, traceMsgId: 'live' })
                }
              />
            )}

            {!isRunning && (submitting || awaitingReplySince !== null) && (
              <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-full bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] text-[13px] text-slate-600 dark:text-[#9ba3b4]">
                <Loader2 className="w-4 h-4 animate-spin text-emerald-500" />
                <span>Updating task…</span>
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

          {/* Floating Pill Composer for Task Steering */}
          <div className="shrink-0 px-3.5 pt-2 pb-2.5 safe-bottom bg-[#f5f6f8] dark:bg-[#090b0f] space-y-2">
            {isPausedControl && (
              <div className="px-3.5 py-2 rounded-2xl bg-amber-50 border border-amber-200/90 dark:bg-amber-500/10 dark:border-amber-500/25 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[12.5px] text-amber-900 dark:text-amber-200 min-w-0">
                  <PauseCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                  <span className="truncate">Paused · Resume to act on Mac</span>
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

            <ChatQueueBar
              items={queue}
              busyIds={queueBusyIds}
              onSendNow={(id) => void handleSendQueuedNow(id)}
              onDelete={(id) => void handleDeleteQueued(id)}
            />

            {handsFreeMode ? (
              <HandsFreeVoiceDock
                handsFree={handsFree}
                voiceEnabled={voiceEnabled}
                isRunning={isRunning}
                stopping={stopping}
                onStop={() => void handleStopThread()}
                isPaused={isPausedControl}
                onOpenVoiceSetup={onOpenVoiceSetup}
              />
            ) : (
              <>
                <PendingAttachmentsBar
                  items={media.items}
                  onRemove={media.removeItem}
                  onRetry={media.retryItem}
                  onPreviewImage={onPreviewImage}
                />

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (hasComposerContent) {
                      void submitThreadPrompt(draft);
                    }
                  }}
                  className="flex items-end gap-1 rounded-[26px] bg-white border border-slate-200/80 dark:bg-[#12151c] dark:border-white/[0.08] p-1.5"
                >
                  <button
                    type="button"
                    onClick={() => router.openSheet({ kind: 'attach' })}
                    disabled={submitting}
                    aria-label="Attach media"
                    className={`w-11 h-11 rounded-full flex items-center justify-center shrink-0 transition active:scale-95 disabled:opacity-40 ${
                      media.items.length > 0
                        ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400'
                        : 'text-slate-500 active:bg-slate-100 dark:text-[#687182] dark:active:bg-white/[0.06]'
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
                    placeholder={
                      isRunning
                        ? 'Queue a follow-up…'
                        : media.items.length > 0
                          ? 'Add guidance…'
                          : 'Guide Steward…'
                    }
                    className="flex-1 min-h-[44px] max-h-[120px] bg-transparent px-2 py-2.5 text-[16px] leading-snug text-slate-950 placeholder:text-slate-400 focus:outline-none dark:text-[#f4f6fa] dark:placeholder:text-[#687182] resize-none"
                  />

                  <VoiceMicButton voice={voice} enabled={voiceEnabled} disabled={media.isUploading} />

                  {showStopInComposer ? (
                    <button
                      type="button"
                      onClick={() => void handleStopThread()}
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
                      aria-label={isRunning ? 'Queue guidance' : 'Send guidance'}
                      className="w-11 h-11 rounded-full bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-95 disabled:opacity-30 flex items-center justify-center shrink-0 transition"
                    >
                      {submitting || media.isUploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowUp className="w-5 h-5" />}
                    </button>
                  )}
                </form>
              </>
            )}
          </div>
          <AttachMediaSheet
            open={attachSheetOpen}
            onClose={() => router.closeSheet()}
            onFilesSelected={media.addFiles}
            subtitle={`Share reference screenshots or files for ${task.title}`}
          />
        </div>
      ) : (
        /* =================================================================
           PLAN VIEW (Progress, Milestones, Coding Window, Schedule, Controls)
           ================================================================= */
        <div className="flex-1 min-h-0 scroll-y-touch px-4 py-4 space-y-5 safe-bottom">
          {/* Resource Wait Banner */}
          {task.waitingOnTaskShortId && (
            <div className="rounded-[18px] bg-amber-50/90 border border-amber-300/80 dark:bg-amber-500/[0.09] dark:border-amber-500/28 p-3.5 flex items-start gap-2.5">
              <Clock className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold text-amber-800 dark:text-amber-300">
                  Waiting on {task.waitingOnTaskShortId}
                </div>
                <div className="text-[13px] text-amber-900 dark:text-amber-200/90 mt-0.5 leading-snug">
                  {task.waitingOnReason || 'Sharing a window or project folder'}. Steward will resume this task automatically when it frees up.
                </div>
              </div>
            </div>
          )}

          {/* Active Blocker */}
          {task.currentBlocker && (
            <div className="rounded-[18px] bg-rose-50 border border-rose-200 dark:bg-rose-500/12 dark:border-rose-500/30 p-3.5 flex items-start gap-2.5">
              <AlertTriangle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold text-rose-800 dark:text-rose-300">Current Blocker</div>
                <div className="text-[13.5px] text-rose-900 dark:text-rose-200 mt-0.5 leading-snug">
                  {task.currentBlocker}
                </div>
              </div>
            </div>
          )}

          {/* Progress + Controls */}
          <section className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-4 space-y-3.5">
            <div className="flex items-end justify-between gap-2">
              <div>
                <div className="text-[12.5px] font-medium text-slate-500 dark:text-[#9ba3b4]">Progress</div>
                <div className="text-[24px] font-bold text-slate-950 dark:text-[#f4f6fa] tabular-nums leading-tight">
                  {task.progress}%
                </div>
              </div>
              <div className="text-right">
                <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4]">{formatCadence(task)}</div>
                <div className="text-[13px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                  {task.isChecking
                    ? 'Checking now…'
                    : task.schedule.nextCheckAt
                      ? `Next check ${relativeTimeUntil(task.schedule.nextCheckAt)}`
                      : task.status === 'completed'
                        ? 'Finished'
                        : task.status === 'stale'
                          ? 'Stale'
                          : 'Not scheduled'}
                </div>
              </div>
            </div>

            <div className="h-2 w-full rounded-full bg-slate-100 dark:bg-[#1e2330] overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  task.status === 'blocked'
                    ? 'bg-rose-500'
                    : task.status === 'waiting_user' || task.status === 'stale' || task.waitingOnTaskShortId
                      ? 'bg-amber-500'
                      : 'bg-emerald-500'
                }`}
                style={{ width: `${Math.max(4, task.progress)}%` }}
              />
            </div>

            {task.lastSummary && (
              <div className="text-[13px] text-slate-600 dark:text-[#9ba3b4] leading-snug">
                {task.lastSummary}
              </div>
            )}

            {task.nextPlannedAction && task.status !== 'completed' && (
              <div className="rounded-xl bg-[#f5f6f8] dark:bg-[#181c26] px-3 py-2.5 text-[13px] text-slate-700 dark:text-[#9ba3b4]">
                <span className="font-semibold text-slate-950 dark:text-[#f4f6fa]">Next step: </span>
                {task.nextPlannedAction}
              </div>
            )}

            <div className="grid grid-cols-2 gap-2 pt-0.5">
              <button
                type="button"
                disabled={busy || task.isChecking || task.status === 'completed'}
                onClick={() => void handleRunNow()}
                className="h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[14px] flex items-center justify-center gap-1.5 disabled:opacity-45 transition active:scale-[0.98]"
              >
                {task.isChecking ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
                <span>Check Now</span>
              </button>

              {task.status !== 'completed' ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleTogglePause()}
                  className="h-11 rounded-xl bg-[#f5f6f8] active:bg-slate-200 text-slate-900 dark:bg-[#181c26] dark:active:bg-[#222836] dark:text-[#f4f6fa] font-semibold text-[14px] flex items-center justify-center gap-1.5"
                >
                  {task.status === 'paused' || task.status === 'stale' ? (
                    <Play className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Pause className="w-4 h-4" />
                  )}
                  <span>{task.status === 'paused' || task.status === 'stale' ? 'Resume' : 'Pause'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleTogglePause()}
                  className="h-11 rounded-xl bg-[#f5f6f8] active:bg-slate-200 text-slate-900 dark:bg-[#181c26] dark:text-slate-200 font-semibold text-[14px] flex items-center justify-center gap-1.5"
                >
                  <Play className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span>Reopen</span>
                </button>
              )}
            </div>

            {task.status !== 'completed' && (
              <div className="pt-2 border-t border-slate-200/60 dark:border-white/[0.06]">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleComplete()}
                  className="w-full min-h-[44px] -mb-1 rounded-xl active:bg-slate-100 dark:active:bg-[#181c26] text-emerald-700 dark:text-emerald-400 font-semibold text-[13.5px] flex items-center justify-center gap-1.5 transition"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>Mark Complete</span>
                </button>
              </div>
            )}
          </section>

          {/* Associated Coding Window */}
          <section className="space-y-2">
            <div className="px-1 text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
              Coding Window
            </div>

            <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-3.5 space-y-2.5">
              {boundWindow ? (
                <button
                  type="button"
                  onClick={() => onOpenWindow(boundWindow.id)}
                  className="w-full min-h-[44px] flex items-center justify-between gap-3 text-left"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-9 h-9 rounded-xl bg-[#f5f6f8] dark:bg-[#181c26] flex items-center justify-center shrink-0">
                      <Bot className="w-4 h-4 text-slate-700 dark:text-slate-300" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-[14.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
                        {boundWindow.app}
                        {task.queuePosition ? ` · Queue #${task.queuePosition}` : ''}
                      </div>
                      <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] truncate">
                        {boundWindow.projectName || boundWindow.title}
                      </div>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
                </button>
              ) : (
                <div className="text-[13.5px] text-slate-500 dark:text-[#9ba3b4]">
                  {task.windowApp ? `${task.windowApp} (currently closed)` : 'Auto-assigned across available windows'}
                </div>
              )}

              {siblingWindowTasks.length > 0 && (
                <div className="pt-2 border-t border-slate-200/60 dark:border-white/[0.06] flex items-start gap-2 text-[12.5px] text-slate-600 dark:text-[#9ba3b4]">
                  <Layers className="w-4 h-4 shrink-0 mt-0.5 text-slate-400" />
                  <div>
                    Taking turns with{' '}
                    <span className="font-medium text-slate-900 dark:text-[#f4f6fa]">
                      {siblingWindowTasks.map((s) => s.title).join(', ')}
                    </span>
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* Objective & Instructions */}
          <section className="space-y-2">
            <div className="px-1 text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
              Objective
            </div>

            <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-4 space-y-3">
              <p className="text-[14.5px] text-slate-900 dark:text-[#f4f6fa] leading-relaxed whitespace-pre-wrap">
                {task.objective}
              </p>
              {task.instructions && task.instructions !== task.objective && (
                <div className="pt-3 border-t border-slate-200/60 dark:border-white/[0.06] space-y-1">
                  <div className="text-[12.5px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
                    Living Instructions
                  </div>
                  <p className="text-[13.5px] text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-wrap">
                    {task.instructions}
                  </p>
                </div>
              )}
              {task.acceptanceCriteria.length > 0 && (
                <div className="pt-3 border-t border-slate-200/60 dark:border-white/[0.06] space-y-1.5">
                  <div className="text-[12.5px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
                    Acceptance Criteria
                  </div>
                  {task.acceptanceCriteria.map((c, idx) => (
                    <div key={idx} className="text-[13.5px] text-slate-700 dark:text-slate-300 flex items-start gap-2">
                      <span className="text-emerald-600 dark:text-emerald-400 mt-0.5">•</span>
                      <span>{c}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* Milestones */}
          <section className="space-y-2">
            <div className="px-1 text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">
              Milestones ({task.milestones.filter((m) => m.done).length}/{task.milestones.length})
            </div>
            <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-4 space-y-3">
              {task.milestones.length > 0 ? (
                <div className="divide-y divide-slate-200/60 dark:divide-white/[0.06] -mx-4">
                  {task.milestones.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => void handleToggleMilestone(m.id)}
                      className="w-full min-h-[46px] px-4 py-2.5 flex items-center gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b]"
                    >
                      {m.done ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      ) : (
                        <Circle className="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0" />
                      )}
                      <span
                        className={`text-[14.5px] leading-snug ${
                          m.done
                            ? 'line-through text-slate-400 dark:text-[#687182]'
                            : 'text-slate-900 dark:text-[#f4f6fa]'
                        }`}
                      >
                        {m.title}
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="text-[13px] text-slate-500 dark:text-[#9ba3b4]">
                  No milestones yet — Steward adds them automatically or add one below.
                </div>
              )}

              <form onSubmit={(e) => void handleAddMilestone(e)} className="flex items-center gap-2 pt-1">
                <input
                  type="text"
                  value={newMilestone}
                  onChange={(e) => setNewMilestone(e.target.value)}
                  placeholder="Add milestone…"
                  className="flex-1 h-11 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
                />
                <button
                  type="submit"
                  disabled={!newMilestone.trim()}
                  aria-label="Add milestone"
                  className="w-11 h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950 disabled:opacity-35 flex items-center justify-center shrink-0"
                >
                  <Plus className="w-5 h-5" />
                </button>
              </form>
            </div>
          </section>

          {/* Activity Timeline */}
          <section className="space-y-2">
            <div className="px-1 flex items-center justify-between text-[13px]">
              <span className="font-semibold text-slate-500 dark:text-[#9ba3b4]">
                Activity ({task.activity.length})
              </span>
              <span className="text-slate-400 dark:text-[#687182] tabular-nums">
                {task.schedule.checkCount} {task.schedule.checkCount === 1 ? 'check' : 'checks'}
              </span>
            </div>

            <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-4 space-y-3.5">
              {reversedActivity.length === 0 ? (
                <div className="text-[13px] text-slate-500 dark:text-[#9ba3b4]">No activity recorded yet.</div>
              ) : (
                reversedActivity.map((act) => {
                  const info = activityKindLabel(act.kind);
                  return (
                    <div
                      key={act.id}
                      className="pl-3 border-l-2 border-slate-200 dark:border-white/[0.09] space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className={`text-[12.5px] font-semibold ${info.color}`}>{info.label}</span>
                        <span className="text-[11.5px] text-slate-400 dark:text-[#687182] tabular-nums">
                          {relativeTimeAgo(act.timestamp)}
                        </span>
                      </div>
                      <div className="text-[13.5px] text-slate-900 dark:text-[#f4f6fa] leading-snug">
                        {act.summary}
                      </div>
                      {act.decision && act.decision !== act.summary && (
                        <div className="text-[12.5px] text-slate-600 dark:text-[#9ba3b4] leading-snug">
                          <span className="font-semibold">Decision:</span> {act.decision}
                        </div>
                      )}
                      {act.actionTaken && (
                        <div className="text-[12.5px] text-emerald-700 dark:text-emerald-400 leading-snug">
                          <span className="font-semibold">Action:</span> {act.actionTaken}
                        </div>
                      )}
                      {act.blocker && (
                        <div className="text-[12.5px] text-rose-700 dark:text-rose-400 leading-snug">
                          <span className="font-semibold">Blocker:</span> {act.blocker}
                        </div>
                      )}
                      {act.screenshotUrl && (
                        <button
                          type="button"
                          onClick={() => onPreviewImage(act.screenshotUrl!, `${task.title} Screenshot`)}
                          className="mt-1.5 block w-full overflow-hidden rounded-xl border border-slate-200/80 dark:border-white/[0.08]"
                        >
                          <img src={act.screenshotUrl} alt="Task screenshot" loading="lazy" className="w-full block" />
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </section>

          {/* Safely Separated Destructive Action */}
          <div className="pt-2 pb-4">
            <button
              type="button"
              onClick={() => router.openSheet({ kind: 'delete-task' })}
              className="w-full h-12 rounded-2xl bg-rose-50 active:bg-rose-100 text-rose-700 dark:bg-rose-500/12 dark:active:bg-rose-500/20 dark:text-rose-300 font-semibold text-[14.5px] flex items-center justify-center gap-2 transition"
            >
              <Trash2 className="w-4 h-4" />
              <span>Delete Task</span>
            </button>
          </div>
        </div>
      )}

      {/* Trace Detail Sheet */}
      <TraceDetailSheet item={liveInspectedItem} onClose={() => router.closeSheet()} />

      {/* Edit Task Bottom Sheet */}
      <BottomSheet
        open={showEditSheet}
        onClose={() => router.closeSheet()}
        title={`Edit ${task.shortId}`}
        subtitle="Update instructions, window assignment, or schedule"
      >
        <form onSubmit={(e) => void handleSaveEdit(e)} className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">Title</label>
            <input
              type="text"
              required
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              className="w-full h-12 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] text-slate-950 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">Objective</label>
            <textarea
              rows={2}
              value={editObjective}
              onChange={(e) => setEditObjective(e.target.value)}
              className="w-full rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 py-2.5 text-[16px] text-slate-950 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">Living Instructions</label>
            <textarea
              rows={3}
              value={editInstructions}
              onChange={(e) => setEditInstructions(e.target.value)}
              className="w-full rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 py-2.5 text-[16px] text-slate-950 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">
              Acceptance Criteria <span className="text-slate-400 font-normal">(One per line)</span>
            </label>
            <textarea
              rows={2}
              value={editCriteriaText}
              onChange={(e) => setEditCriteriaText(e.target.value)}
              className="w-full rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 py-2.5 text-[16px] text-slate-950 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">Priority</label>
            <div className="grid grid-cols-3 gap-2">
              {(['high', 'normal', 'low'] as TaskPriority[]).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setEditPriority(p)}
                  className={`h-11 rounded-xl border text-[13.5px] font-semibold capitalize ${
                    editPriority === p
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                      : 'bg-[#f5f6f8] border-slate-200/80 text-slate-700 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  {p}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">Associated Window</label>
            <div className="rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] divide-y divide-slate-200/70 dark:divide-white/[0.06] max-h-36 scroll-y-touch overflow-hidden">
              <button
                type="button"
                onClick={() => setEditWindowId('')}
                className="w-full min-h-[44px] px-3.5 py-2 text-left text-[13.5px] flex items-center justify-between text-slate-900 dark:text-slate-100"
              >
                <span>Auto-select</span>
                {editWindowId === '' && <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />}
              </button>
              {windows.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => setEditWindowId(w.id)}
                  className="w-full min-h-[44px] px-3.5 py-2 text-left text-[13.5px] flex items-center justify-between gap-2 text-slate-900 dark:text-slate-100"
                >
                  <span className="truncate">
                    <strong>{w.app}</strong> · {w.projectName || w.title}
                  </span>
                  {editWindowId === w.id && <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-[13px] font-medium text-slate-700 dark:text-slate-300">Check Cadence</label>
            <div className="flex flex-wrap gap-2">
              {[5, 10, 15, 30, 60].map((mins) => (
                <button
                  key={mins}
                  type="button"
                  onClick={() => {
                    setEditSchedMode('interval');
                    setEditIntervalMin(mins);
                  }}
                  className={`h-11 px-3.5 rounded-xl border text-[13px] font-semibold ${
                    editSchedMode === 'interval' && editIntervalMin === mins
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                      : 'bg-[#f5f6f8] border-slate-200/80 text-slate-700 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  {mins === 60 ? '1h' : `${mins}m`}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setEditSchedMode('cron')}
                className={`h-11 px-3.5 rounded-xl border text-[13px] font-semibold ${
                  editSchedMode === 'cron'
                    ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                    : 'bg-[#f5f6f8] border-slate-200/80 text-slate-700 dark:bg-[#181c26] dark:border-white/[0.08] dark:text-slate-300'
                }`}
              >
                Cron
              </button>
            </div>
            {editSchedMode === 'cron' && (
              <input
                type="text"
                value={editCron}
                onChange={(e) => setEditCron(e.target.value)}
                className="w-full h-11 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] font-mono text-slate-950 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
              />
            )}
          </div>

          <button
            type="submit"
            disabled={busy || !editTitle.trim()}
            className="w-full h-12 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[15px] disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Save Changes'}
          </button>
        </form>
      </BottomSheet>

      <ConfirmSheet
        open={showDeleteConfirm}
        onClose={() => router.closeSheet()}
        onConfirm={() => void handleDelete()}
        title={`Delete "${task.title}"?`}
        description="This removes the task and stops all scheduled autonomous checks for it."
        confirmLabel="Delete Task"
        destructive
        busy={busy}
      />

      <TaskPromptActionsSheet
        task={showPromptActions ? task : null}
        onClose={() => router.closeSheet()}
        onTaskUpdated={onTaskChanged}
        onNotify={onNotify}
      />
    </div>
  );
});
TaskDetailView.displayName = 'TaskDetailView';
