import { z } from 'zod';
import { LiveConfigSchema, OverlayAnnotationSchema } from './live-types.js';

export const ControlStateSchema = z.enum(['active', 'paused', 'quit']);
export type ControlState = z.infer<typeof ControlStateSchema>;

export const WindowStatusSchema = z.enum([
  'working',
  'idle',
  'waiting_for_input',
  'error',
  'unknown',
]);
export type WindowStatus = z.infer<typeof WindowStatusSchema>;

export const ReaderSourceSchema = z.enum([
  'accessibility',
  'dom',
  'transcript',
  'terminal',
  'ocr',
  'none',
]);
export type ReaderSource = z.infer<typeof ReaderSourceSchema>;

export const GuardianLevelSchema = z.enum([
  'normal',
  'watch',
  'warn',
  'act',
  'protect',
]);
export type GuardianLevel = z.infer<typeof GuardianLevelSchema>;

export const ThermalStateSchema = z.enum([
  'nominal',
  'fair',
  'serious',
  'critical',
  'unknown',
]);
export type ThermalState = z.infer<typeof ThermalStateSchema>;

export const KeepAwakeModeSchema = z.enum([
  'off',
  'idle_only',
  'full',
  'safety_released',
]);
export type KeepAwakeMode = z.infer<typeof KeepAwakeModeSchema>;

export const KeepAwakeWhenSchema = z.enum(['tunnel', 'always', 'control']);
export type KeepAwakeWhen = z.infer<typeof KeepAwakeWhenSchema>;

export const KeepAwakeSafetyReasonSchema = z.enum([
  'low_battery',
  'thermal_lid_closed',
  'thermal_critical',
]);
export type KeepAwakeSafetyReason = z.infer<typeof KeepAwakeSafetyReasonSchema>;

export const KeepAwakeStatusSchema = z.object({
  enabled: z.boolean(),
  when: KeepAwakeWhenSchema.default('tunnel'),
  tunnelActive: z.boolean().default(false),
  allowLidClosed: z.boolean(),
  active: z.boolean(),
  mode: KeepAwakeModeSchema,
  idleAssertionActive: z.boolean(),
  lidClosedAssertionActive: z.boolean(),
  clamshellHelperInstalled: z.boolean(),
  lidClosed: z.boolean().nullable(),
  thermalState: ThermalStateSchema,
  powerSource: z.enum(['ac', 'battery', 'unknown']),
  batteryPercent: z.number().nullable(),
  minBatteryPercent: z.number(),
  safetyReason: KeepAwakeSafetyReasonSchema.nullable(),
  safetyMessage: z.string().nullable(),
  lastChangedAt: z.string(),
  lastError: z.string().nullable().optional(),
});
export type KeepAwakeStatus = z.infer<typeof KeepAwakeStatusSchema>;

export const SttEngineSchema = z.enum(['parakeet', 'whisperkit']);
export type SttEngine = z.infer<typeof SttEngineSchema>;

export const SttModelStateSchema = z.enum([
  'available',
  'downloading',
  'ready',
  'active',
  'error',
]);
export type SttModelState = z.infer<typeof SttModelStateSchema>;

export const SttModelSourceSchema = z.enum([
  'steward',
  'hex',
  'fluidaudio',
  'typewhisper',
  'macparakeet',
  'superwhisper',
  'huggingface',
  'custom',
]);
export type SttModelSource = z.infer<typeof SttModelSourceSchema>;

export const SttModelEntrySchema = z.object({
  id: z.string(),
  engine: SttEngineSchema,
  name: z.string(),
  description: z.string(),
  languages: z.string(),
  sizeLabel: z.string(),
  recommended: z.boolean().default(false),
  state: SttModelStateSchema,
  installed: z.boolean(),
  active: z.boolean(),
  source: SttModelSourceSchema.nullable().default(null),
  sourceLabel: z.string().nullable().default(null),
  localPath: z.string().nullable().default(null),
  downloadProgress: z.number().min(0).max(1).nullable().default(null),
  downloadMessage: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  canDelete: z.boolean().default(false),
});
export type SttModelEntry = z.infer<typeof SttModelEntrySchema>;

export const SttStatusSchema = z.object({
  supported: z.boolean(),
  enabled: z.boolean(),
  active: z.boolean(),
  activeModelId: z.string().nullable(),
  activeModelName: z.string().nullable(),
  activeModelSource: SttModelSourceSchema.nullable(),
  activeModelSourceLabel: z.string().nullable(),
  downloadingModelId: z.string().nullable(),
  downloadProgress: z.number().min(0).max(1).nullable(),
  downloadMessage: z.string().nullable(),
  lastError: z.string().nullable(),
  removeFillerWords: z.boolean().default(true),
  models: z.array(SttModelEntrySchema),
});
export type SttStatus = z.infer<typeof SttStatusSchema>;

export const WindowBoundsSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type WindowBounds = z.infer<typeof WindowBoundsSchema>;

export const ActiveProcessInfoSchema = z.object({
  pid: z.number(),
  name: z.string(),
  command: z.string(),
  projectPath: z.string().optional(),
  cpuPercent: z.number().optional(),
  elapsed: z.string().optional(),
  kind: z.enum(['agent', 'test_runner', 'build', 'dev_server', 'other']).default('other'),
});
export type ActiveProcessInfo = z.infer<typeof ActiveProcessInfoSchema>;

export const ClientViewportContextSchema = z.object({
  activeTab: z.enum(['now', 'tasks', 'chat', 'host']).optional(),
  route: z.string().optional(),
  lastViewedWindowId: z.string().optional(),
  lastViewedTaskId: z.string().optional(),
  liveViewWindowId: z.string().optional(),
  vsCodePanel: z.string().optional(),
});
export type ClientViewportContext = z.infer<typeof ClientViewportContextSchema>;

export const WindowEntrySchema = z.object({
  id: z.string(),
  app: z.string(),
  bundleId: z.string().optional(),
  pid: z.number(),
  title: z.string(),
  bounds: WindowBoundsSchema,
  focused: z.boolean(),
  onCurrentSpace: z.boolean().optional(),
  minimized: z.boolean().optional(),
  hidden: z.boolean().optional(),
  fullscreen: z.boolean().optional(),
  spaceIndex: z.number().int().positive().optional(),
  activeSpaceIndex: z.number().int().positive().optional(),
  displayId: z.number().int().optional(),
  documentPath: z.string().optional(),
  projectPath: z.string().optional(),
  projectName: z.string().optional(),
  gitBranch: z.string().optional(),
  gitDirtyCount: z.number().int().min(0).optional(),
  gitAheadCount: z.number().int().min(0).optional(),
  gitBehindCount: z.number().int().min(0).optional(),
  rootEntries: z.array(z.string()).optional(),
  activeWorkspaces: z.array(z.string()).optional(),
  activeUrl: z.string().optional(),
  availableChats: z.array(z.string()).optional(),
  activeChildProcesses: z.array(ActiveProcessInfoSchema).optional(),
  axTruncated: z.boolean().optional(),
  isAgentApp: z.boolean(),
  agentKind: z
    .enum(['antigravity', 'claude', 'codex', 'chatgpt', 'cursor', 'vscode', 'conductor', 'terminal', 'other'])
    .default('other'),
  status: WindowStatusSchema,
  oneLineStatus: z.string(),
  activeChatTitle: z.string().optional(),
  workspaceMismatch: z.boolean().optional(),
  workspaceMismatchReason: z.string().optional(),
  conversationWorkspace: z.string().optional(),
  lastChangedAt: z.string(),
  readerSource: ReaderSourceSchema.default('none'),
  needsAttention: z.boolean().default(false),
  attentionReason: z.string().optional(),
});
export type WindowEntry = z.infer<typeof WindowEntrySchema>;

export const ConversationBlockSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('markdown'),
    content: z.string(),
  }),
  z.object({
    kind: z.literal('code'),
    label: z.string(),
    language: z.string().optional(),
    code: z.string(),
    lineCount: z.number().int().min(1),
    defaultCollapsed: z.boolean().default(true),
  }),
  z.object({
    kind: z.literal('tool'),
    toolName: z.string(),
    label: z.string(),
    input: z.string().optional(),
    output: z.string().optional(),
    summary: z.string().optional(),
    defaultCollapsed: z.boolean().default(true),
  }),
  z.object({
    kind: z.literal('status'),
    label: z.string(),
    detail: z.string().optional(),
    duration: z.string().optional(),
  }),
]);
export type ConversationBlock = z.infer<typeof ConversationBlockSchema>;

export const ConversationMessageSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant', 'terminal', 'system']),
  speaker: z.string().optional(),
  timestamp: z.string().optional(),
  duration: z.string().optional(),
  blocks: z.array(ConversationBlockSchema),
});
export type ConversationMessage = z.infer<typeof ConversationMessageSchema>;

export const WindowConversationSchema = z.object({
  mode: z.enum(['chat', 'terminal', 'document']),
  chatTitle: z.string().optional(),
  conversationWorkspace: z.string().optional(),
  workspaceMismatch: z.boolean().optional(),
  workspaceMismatchReason: z.string().optional(),
  messages: z.array(ConversationMessageSchema),
  cleanText: z.string(),
  strippedChromeLines: z.number().int().nonnegative().default(0),
});
export type WindowConversation = z.infer<typeof WindowConversationSchema>;

export const StructuredOutputSchema = z.object({
  windowId: z.string(),
  app: z.string(),
  title: z.string(),
  markdown: z.string(),
  rawText: z.string(),
  cleanText: z.string().optional(),
  conversation: WindowConversationSchema.optional(),
  source: ReaderSourceSchema,
  capturedAt: z.string(),
  status: WindowStatusSchema,
  oneLineStatus: z.string(),
  chatTitle: z.string().optional(),
  conversationWorkspace: z.string().optional(),
  workspaceMismatch: z.boolean().optional(),
  workspaceMismatchReason: z.string().optional(),
  waitingPrompt: z.string().optional(),
  errorSummary: z.string().optional(),
  contentHash: z.string(),
});
export type StructuredOutput = z.infer<typeof StructuredOutputSchema>;

export const WindowFocusVerificationSchema = z.object({
  focused: z.boolean(),
  verified: z.boolean(),
  frontmostPid: z.number().optional(),
  frontmostApp: z.string().optional(),
  targetPid: z.number().optional(),
  targetWindowId: z.string().nullable().optional(),
  windowExists: z.boolean().optional(),
  onCurrentSpace: z.boolean().optional(),
  minimized: z.boolean().optional(),
  windowTitle: z.string().optional(),
  reason: z.string().nullable().optional(),
});
export type WindowFocusVerification = z.infer<typeof WindowFocusVerificationSchema>;

export const WindowFocusResponseSchema = z.object({
  ok: z.boolean(),
  focused: z.boolean(),
  verified: z.boolean(),
  window: WindowEntrySchema.optional(),
  screenshotUrl: z.string().optional(),
  screenshotError: z.string().optional(),
  output: StructuredOutputSchema.nullable().optional(),
  focus: WindowFocusVerificationSchema.optional(),
  error: z.string().optional(),
});
export type WindowFocusResponse = z.infer<typeof WindowFocusResponseSchema>;

export const IdeChatItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  active: z.boolean().optional(),
  index: z.number().int().min(0),
  role: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
});
export type IdeChatItem = z.infer<typeof IdeChatItemSchema>;

export const IdeActionKindSchema = z.enum([
  'new-chat',
  'list-chats',
  'switch-chat',
  'send-message',
  'read-reply',
]);
export type IdeActionKind = z.infer<typeof IdeActionKindSchema>;

export const IdeDeliveryVerificationSchema = z.object({
  verified: z.boolean(),
  messageCount: z.number().int().nonnegative(),
  occurrencesAdded: z.number().int().nonnegative(),
  messageAppearedOnce: z.boolean(),
  duplicateDetected: z.boolean(),
  agentStatus: z.enum(['working', 'idle', 'unknown']),
  agentWorking: z.boolean(),
  agentSignals: z.array(z.string()).default([]),
  chatTail: z.string().default(''),
});
export type IdeDeliveryVerification = z.infer<typeof IdeDeliveryVerificationSchema>;

export const IdeActionResultSchema = z.object({
  ok: z.boolean(),
  verified: z.boolean(),
  action: IdeActionKindSchema,
  adapter: z.string(),
  panel: z.string().optional(),
  windowId: z.string(),
  app: z.string(),
  detail: z.string().optional(),
  error: z.string().optional(),
  buttonClicked: z.string().optional(),
  method: z.string().optional(),
  historyVisible: z.boolean().optional(),
  chats: z.array(IdeChatItemSchema).optional(),
  selectedChat: z.string().optional(),
  expectedChat: z.string().optional(),
  actualChat: z.string().optional(),
  availableChats: z.array(z.string()).optional(),
  delivered: z.boolean().optional(),
  refused: z.boolean().optional(),
  reason: z.string().optional(),
  expectedRepo: z.string().optional(),
  expectedApp: z.string().optional(),
  actualProjectPath: z.string().nullable().optional(),
  workspaceMismatch: z.boolean().optional(),
  workspaceMismatchReason: z.string().optional(),
  conversationWorkspace: z.string().optional(),
  alreadyDelivered: z.boolean().optional(),
  queued: z.boolean().optional(),
  messageCount: z.number().int().nonnegative().optional(),
  messageAppearedOnce: z.boolean().optional(),
  duplicateDetected: z.boolean().optional(),
  agentStatus: z.enum(['working', 'idle', 'unknown']).optional(),
  agentWorking: z.boolean().optional(),
  chatTail: z.string().optional(),
  deliveryCheck: IdeDeliveryVerificationSchema.optional(),
  replyText: z.string().optional(),
  screenshotUrl: z.string().optional(),
  output: StructuredOutputSchema.nullable().optional(),
  focus: WindowFocusVerificationSchema.optional(),
});
export type IdeActionResult = z.infer<typeof IdeActionResultSchema>;

export const ProcessMemInfoSchema = z.object({
  pid: z.number(),
  ppid: z.number().optional(),
  name: z.string(),
  command: z.string(),
  rssMb: z.number(),
  cpuPercent: z.number(),
  protected: z.boolean().default(false),
  category: z.enum(['steward', 'system', 'agent', 'dev-server', 'browser', 'build', 'other']).default('other'),
});
export type ProcessMemInfo = z.infer<typeof ProcessMemInfoSchema>;

export const HostHealthSchema = z.object({
  timestamp: z.string(),
  platform: z.enum(['darwin', 'linux']),
  hostname: z.string(),
  memoryTotalMb: z.number(),
  memoryFreeMb: z.number(),
  memoryFreePercent: z.number(),
  memoryPressure: z.enum(['green', 'yellow', 'red']),
  swapUsedMb: z.number(),
  swapTotalMb: z.number(),
  swapThrashing: z.boolean(),
  cpuPercent: z.number(),
  powerSource: z.enum(['ac', 'battery', 'unknown']),
  batteryPercent: z.number().nullable(),
  thermalState: ThermalStateSchema.optional(),
  lidClosed: z.boolean().nullable().optional(),
  guardianLevel: GuardianLevelSchema,
  guardianNote: z.string().optional(),
  topProcesses: z.array(ProcessMemInfoSchema),
  stewardRssMb: z.number(),
  watchdogRssMb: z.number(),
});
export type HostHealth = z.infer<typeof HostHealthSchema>;

export const ControlStatusSchema = z.object({
  state: ControlStateSchema,
  humanActive: z.boolean(),
  humanIdleSeconds: z.number(),
  effectiveActing: z.boolean(),
  updatedAt: z.string(),
  updatedBy: z.enum(['host', 'phone', 'system', 'idle']),
  startupState: z.enum(['active', 'paused']),
  autoYieldOnHumanInput: z.boolean().default(false).transform(() => false),
});
export type ControlStatus = z.infer<typeof ControlStatusSchema>;

export const ScreenshotPairSchema = z.object({
  beforeUrl: z.string().optional(),
  afterUrl: z.string().optional(),
  capturedAt: z.string(),
});
export type ScreenshotPair = z.infer<typeof ScreenshotPairSchema>;

export const MediaKindSchema = z.enum(['image', 'video', 'audio', 'file']);
export type MediaKind = z.infer<typeof MediaKindSchema>;

export const MediaAttachmentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  originalName: z.string(),
  mimeType: z.string(),
  kind: MediaKindSchema,
  sizeBytes: z.number().int().min(0),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  url: z.string(),
  localPath: z.string().optional(),
  caption: z.string().optional(),
  source: z.enum(['user', 'steward']).default('user'),
  createdAt: z.string(),
});
export type MediaAttachment = z.infer<typeof MediaAttachmentSchema>;

export const AuditEntrySchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  actor: z.enum(['phone', 'agent', 'watchdog', 'scheduler', 'evolution', 'host']),
  action: z.string(),
  target: z.string().optional(),
  summary: z.string(),
  details: z.record(z.unknown()).optional(),
  outcome: z.enum(['ok', 'blocked', 'error', 'pending_confirmation', 'denied']),
  controlState: ControlStateSchema,
  screenshots: ScreenshotPairSchema.optional(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const ConfirmationRequestSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  kind: z.enum(['destructive_action', 'risky_skill', 'system_change']),
  title: z.string(),
  description: z.string(),
  commandOrTarget: z.string(),
  riskReasons: z.array(z.string()),
  status: z.enum(['pending', 'approved', 'denied', 'expired']),
  resolvedAt: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
});
export type ConfirmationRequest = z.infer<typeof ConfirmationRequestSchema>;

export const ChatTraceItemSchema = z.object({
  id: z.string(),
  kind: z.enum(['status', 'thinking', 'tool', 'text', 'error']),
  title: z.string(),
  detail: z.string().optional(),
  toolName: z.string().optional(),
  toolUseId: z.string().optional(),
  output: z.string().optional(),
  status: z.enum(['running', 'done', 'error']).default('done'),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
});
export type ChatTraceItem = z.infer<typeof ChatTraceItemSchema>;

export const ChatRunStateSchema = z.object({
  runId: z.string(),
  channel: z.string(),
  status: z.enum(['running', 'done', 'error']),
  phase: z.enum(['starting', 'thinking', 'tool', 'responding', 'capturing', 'done', 'error']),
  statusText: z.string(),
  model: z.string().optional(),
  startedAt: z.string(),
  lastActivityAt: z.string().optional(),
  finishedAt: z.string().optional(),
  durationMs: z.number().optional(),
  trace: z.array(ChatTraceItemSchema),
  streamingMarkdown: z.string().default(''),
});
export type ChatRunState = z.infer<typeof ChatRunStateSchema>;

export const QueuedChatItemSchema = z.object({
  id: z.string(),
  channel: z.string(),
  message: z.string(),
  createdAt: z.string(),
  taskContextId: z.string().optional(),
  replyToMessageId: z.string().optional(),
  selectedOptionIds: z.array(z.string()).optional(),
  customAnswer: z.string().optional(),
  attachments: z.array(MediaAttachmentSchema).optional(),
  attachmentIds: z.array(z.string()).optional(),
  liveViewActive: z.boolean().optional(),
  recoveryAction: z.enum(['continue', 'retry']).optional(),
  clientContext: ClientViewportContextSchema.optional(),
});
export type QueuedChatItem = z.infer<typeof QueuedChatItemSchema>;

export const InteractiveOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
  value: z.string().optional(),
});
export type InteractiveOption = z.infer<typeof InteractiveOptionSchema>;

export const InteractivePromptSchema = z.object({
  id: z.string(),
  question: z.string(),
  context: z.string().optional(),
  multiSelect: z.boolean().default(false),
  allowCustom: z.boolean().default(true),
  submitLabel: z.string().optional(),
  taskId: z.string().optional(),
  options: z.array(InteractiveOptionSchema).min(1),
  answered: z.boolean().optional(),
  selectedOptionIds: z.array(z.string()).optional(),
  customAnswer: z.string().optional(),
  askedAt: z.string().optional(),
  answeredAt: z.string().optional(),
});
export type InteractivePrompt = z.infer<typeof InteractivePromptSchema>;

export const SuggestedActionSchema = z.object({
  id: z.string(),
  label: z.string(),
  prompt: z.string().optional(),
  kind: z.enum(['prompt', 'delegate', 'view_task', 'run_task', 'focus_window', 'continue_run', 'retry_run']).default('prompt'),
  taskId: z.string().optional(),
  windowId: z.string().optional(),
});
export type SuggestedAction = z.infer<typeof SuggestedActionSchema>;

export const ProactiveAlertSchema = z.object({
  id: z.string(),
  severity: z.enum(['info', 'warning', 'blocker']).default('info'),
  title: z.string(),
  detail: z.string(),
  taskId: z.string().optional(),
  windowId: z.string().optional(),
  suggestedPrompt: z.string().optional(),
  suggestedLabel: z.string().optional(),
});
export type ProactiveAlert = z.infer<typeof ProactiveAlertSchema>;

export const TaskStatusSchema = z.enum([
  'active',
  'waiting_user',
  'blocked',
  'paused',
  'stale',
  'completed',
  'failed',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskStaleReasonSchema = z.enum([
  'schedule_paused',
  'window_closed',
  'high_progress_inactive',
  'inactive',
  'project_missing',
  'abandoned',
]);
export type TaskStaleReason = z.infer<typeof TaskStaleReasonSchema>;

export const TaskPrioritySchema = z.enum(['low', 'normal', 'high']);
export type TaskPriority = z.infer<typeof TaskPrioritySchema>;

export const TaskMilestoneSchema = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean().default(false),
  completedAt: z.string().optional(),
});
export type TaskMilestone = z.infer<typeof TaskMilestoneSchema>;

export const TaskScheduleSchema = z.object({
  enabled: z.boolean().default(true),
  mode: z.enum(['interval', 'cron', 'once']).default('interval'),
  intervalMinutes: z.number().int().min(1).max(1440).optional(),
  cron: z.string().optional(),
  runAt: z.string().optional(),
  nextCheckAt: z.string().optional(),
  lastCheckAt: z.string().optional(),
  checkCount: z.number().int().min(0).default(0),
  maxChecks: z.number().int().min(1).optional(),
});
export type TaskSchedule = z.infer<typeof TaskScheduleSchema>;

export const TaskActivityKindSchema = z.enum([
  'created',
  'check_started',
  'observation',
  'decision',
  'instructed_window',
  'review_result',
  'blocker',
  'question_asked',
  'user_answered',
  'user_updated',
  'schedule_updated',
  'milestone_done',
  'paused',
  'resumed',
  'stale',
  'completed',
  'error',
]);
export type TaskActivityKind = z.infer<typeof TaskActivityKindSchema>;

export const TaskActivityEntrySchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  kind: TaskActivityKindSchema,
  summary: z.string(),
  detail: z.string().optional(),
  decision: z.string().optional(),
  actionTaken: z.string().optional(),
  blocker: z.string().optional(),
  windowId: z.string().optional(),
  windowApp: z.string().optional(),
  screenshotUrl: z.string().optional(),
});
export type TaskActivityEntry = z.infer<typeof TaskActivityEntrySchema>;

export const AgentTaskSchema = z.object({
  id: z.string(),
  shortId: z.string(), // e.g. T1, T2
  title: z.string(),
  objective: z.string(),
  instructions: z.string(),
  acceptanceCriteria: z.array(z.string()).default([]),
  status: TaskStatusSchema.default('active'),
  priority: TaskPrioritySchema.default('normal'),
  progress: z.number().min(0).max(100).default(0),
  milestones: z.array(TaskMilestoneSchema).default([]),
  windowId: z.string().optional(),
  windowApp: z.string().optional(),
  windowTitle: z.string().optional(),
  chatTitle: z.string().optional(),
  chatPanel: z.string().optional(),
  projectPath: z.string().optional(),
  queuePosition: z.number().int().min(1).optional(),
  isChecking: z.boolean().default(false),
  schedule: TaskScheduleSchema,
  currentBlocker: z.string().optional(),
  nextPlannedAction: z.string().optional(),
  lastSummary: z.string().optional(),
  lastDecision: z.string().optional(),
  waitingOnTaskId: z.string().optional(),
  waitingOnTaskShortId: z.string().optional(),
  waitingOnReason: z.string().optional(),
  handoffNote: z.string().optional(),
  staleNote: z.string().optional(),
  staleReason: TaskStaleReasonSchema.optional(),
  staleAt: z.string().optional(),
  pendingQuestion: InteractivePromptSchema.optional(),
  activity: z.array(TaskActivityEntrySchema).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
});
export type AgentTask = z.infer<typeof AgentTaskSchema>;

export const TaskUpdateSummarySchema = z.object({
  taskId: z.string(),
  shortId: z.string(),
  title: z.string(),
  action: z.enum(['created', 'updated', 'paused', 'resumed', 'stale', 'completed', 'deleted', 'checked']),
  status: TaskStatusSchema,
  progress: z.number().min(0).max(100),
  nextCheckAt: z.string().optional(),
  windowApp: z.string().optional(),
  summary: z.string().optional(),
});
export type TaskUpdateSummary = z.infer<typeof TaskUpdateSummarySchema>;

export const ChatMessageSchema = z.object({
  id: z.string(),
  channel: z.string(), // 'general' or `window:${windowId}`
  role: z.enum(['user', 'steward', 'system']),
  markdown: z.string(),
  timestamp: z.string(),
  screenshots: ScreenshotPairSchema.optional(),
  screenshotUrl: z.string().optional(),
  attachments: z.array(MediaAttachmentSchema).optional(),
  confirmationId: z.string().optional(),
  deliveryConfirmed: z.boolean().optional(),
  steps: z.array(z.string()).optional(),
  trace: z.array(ChatTraceItemSchema).optional(),
  durationMs: z.number().optional(),
  model: z.string().optional(),
  interactivePrompt: InteractivePromptSchema.optional(),
  suggestedActions: z.array(SuggestedActionSchema).optional(),
  proactiveAlerts: z.array(ProactiveAlertSchema).optional(),
  taskUpdates: z.array(TaskUpdateSummarySchema).optional(),
  referencedTaskIds: z.array(z.string()).optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const ScheduleItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  prompt: z.string(),
  kind: z.enum(['once', 'cron']),
  runAt: z.string().optional(),
  cron: z.string().optional(),
  enabled: z.boolean(),
  createdAt: z.string(),
  lastRunAt: z.string().optional(),
  nextRunAt: z.string().optional(),
  lastResult: z.string().optional(),
  taskId: z.string().optional(),
});
export type ScheduleItem = z.infer<typeof ScheduleItemSchema>;

export const SkillMetadataSchema = z.object({
  name: z.string(),
  description: z.string(),
  status: z.enum(['active', 'pending_review', 'disabled']),
  riskFlags: z.array(z.string()).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.string().optional(),
  useCount: z.number().default(0),
  failureCount: z.number().default(0),
  path: z.string(),
});
export type SkillMetadata = z.infer<typeof SkillMetadataSchema>;

export const ReviewReportSchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  windowDays: z.number(),
  skillsAdded: z.array(z.string()),
  skillsUpdated: z.array(z.string()),
  skillsPendingReview: z.array(z.string()),
  skillsRemoved: z.array(z.string()),
  workingEntriesPruned: z.number(),
  projectEntriesPruned: z.number(),
  journalDaysRolledUp: z.number(),
  screenshotsPruned: z.number().default(0),
  kbFreed: z.number().default(0),
  gitCommitHash: z.string().optional(),
  summary: z.string(),
});
export type ReviewReport = z.infer<typeof ReviewReportSchema>;

export const WebrtcConfigSchema = z.object({
  enabled: z.boolean().default(true),
  stunUrls: z.array(z.string()).default([
    'stun:stun.cloudflare.com:3478',
    'stun:stun.l.google.com:19302',
  ]),
  turnUrls: z.array(z.string()).default([]),
  turnUsername: z.string().optional(),
  turnCredential: z.string().optional(),
  iceFallbackTimeoutMs: z.number().int().min(1500).max(15000).default(4000),
});
export type WebrtcConfig = z.infer<typeof WebrtcConfigSchema>;

export const StewardConfigSchema = z.object({
  host: z.string().default('127.0.0.1'),
  port: z.number().default(8443),
  allowedCidrs: z.array(z.string()).default([
    '127.0.0.0/8',
    '::1/128',
    '100.64.0.0/10', // Tailscale CGNAT
    'fd7a:115c:a1e0::/48', // Tailscale IPv6 ULA
    '10.0.0.0/8',
    '192.168.0.0/16',
    '172.16.0.0/12',
  ]),
  tlsCertPath: z.string().optional(),
  tlsKeyPath: z.string().optional(),
  startupState: z.enum(['active', 'paused']).default('paused'),
  autoYieldOnHumanInput: z.boolean().default(false).transform(() => false),
  humanIdleResumeSeconds: z.number().default(60),
  pollIntervalMs: z.number().default(2500),
  vncHost: z.string().default('127.0.0.1'),
  vncPort: z.number().default(5900),
  vncPassword: z.string().optional(),
  claude: z.object({
    binary: z.string().default('claude'),
    provider: z.enum(['anthropic', 'bedrock', 'vertex', 'custom']).default('anthropic'),
    model: z.string().default('opus').transform((m) => (m === 'opus-5.5' ? 'opus' : m)),
    baseUrl: z.string().optional(),
    skipPermissions: z.boolean().default(true),
    extraArgs: z.array(z.string()).default([]),
    env: z.record(z.string()).default({}),
    timeoutMs: z.number().default(180000),
    maxRunMs: z.number().default(1800000),
    inputFormat: z.enum(['auto', 'stream-json', 'text']).default('auto'),
  }).default({}),
  guardian: z.object({
    pollIntervalMs: z.number().default(3000),
    watchFreePercent: z.number().default(15),
    watchProcessMb: z.number().default(4096),
    warnFreePercent: z.number().default(8),
    actFreePercent: z.number().default(5),
    protectFreePercent: z.number().default(3),
    recoveryFreePercent: z.number().default(20),
    recoveryStableMs: z.number().default(120000),
    protectedProcessPatterns: z.array(z.string()).default([
      'steward',
      'tailscaled',
      'cloudflared',
      'WindowServer',
      'loginwindow',
      'launchd',
      'Xorg',
      'systemd',
      'sshd',
      'screensharingd',
      'x11vnc',
    ]),
  }).default({}),
  evolution: z.object({
    cadenceDays: z.number().default(3),
    lookbackDays: z.number().default(7),
    reviewHour: z.number().default(4),
    unusedSkillPruneDays: z.number().default(14),
    maxSkillFailures: z.number().default(3),
    workingMemoryHours: z.number().default(24),
  }).default({}),
  projectRoots: z.array(z.string()).default(['~/code', '~/coding', '~/projects', '~/Developer']),
  globalSkillDirs: z.array(z.string()).default([
    '~/.claude/skills',
    '~/.gemini/antigravity/skills',
    '~/.agents/skills',
    '~/.codex/skills',
  ]),
  remoteAccess: z.object({
    mode: z.enum(['cloudflare_named', 'cloudflare_quick', 'tailscale']).default('cloudflare_quick'),
    allowCloudflareTunnel: z.boolean().default(false),
    cloudflareHostname: z.string().default(''),
    cloudflareTunnelId: z.string().default(''),
  }).default({}),
  screenshots: z.object({
    format: z.enum(['auto', 'webp', 'jpeg', 'png']).default('auto'),
    maxDimension: z.number().int().min(640).max(3840).default(1600),
    quality: z.number().int().min(40).max(95).default(80),
  }).default({}),
  keepAwake: z.object({
    enabled: z.boolean().default(true),
    when: KeepAwakeWhenSchema.default('tunnel'),
    allowLidClosed: z.boolean().default(true),
    minBatteryPercent: z.number().int().min(5).max(50).default(10),
    releaseOnThermalSeriousLidClosed: z.boolean().default(true),
  }).default({}),
  stt: z.object({
    enabled: z.boolean().default(true),
    activeModelId: z.string().nullable().default(null),
    autoDetectExternal: z.boolean().default(true),
    removeFillerWords: z.boolean().default(true),
  }).default({}),
  live: LiveConfigSchema.default({}),
  webrtc: WebrtcConfigSchema.default({}),
  rpId: z.string().default('localhost'),
  rpOrigin: z.string().default('http://localhost:8443'),
});
export type StewardConfig = z.infer<typeof StewardConfigSchema>;

export const TaskDeltaSchema = z.object({
  updated: z.array(AgentTaskSchema).default([]),
  deletedIds: z.array(z.string()).default([]),
});
export type TaskDelta = z.infer<typeof TaskDeltaSchema>;

export const LatencyStatusSchema = z.enum(['good', 'elevated', 'slow']);
export type LatencyStatus = z.infer<typeof LatencyStatusSchema>;

export const LatencyBottleneckSchema = z.enum(['none', 'network', 'host', 'both']);
export type LatencyBottleneck = z.infer<typeof LatencyBottleneckSchema>;

export const TunnelLatencySchema = z.object({
  active: z.boolean(),
  tunnelClients: z.number().int().nonnegative(),
  rttMs: z.number().int().nonnegative().nullable(),
  networkMs: z.number().int().nonnegative().nullable(),
  hostMs: z.number().int().nonnegative().nullable(),
  status: LatencyStatusSchema.nullable(),
  bottleneck: LatencyBottleneckSchema.nullable(),
  measuredAt: z.string().nullable(),
});
export type TunnelLatency = z.infer<typeof TunnelLatencySchema>;

export const WsEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('snapshot'), payload: z.object({
    control: ControlStatusSchema,
    health: HostHealthSchema,
    keepAwake: KeepAwakeStatusSchema.optional(),
    stt: SttStatusSchema.optional(),
    viaTunnel: z.boolean().optional(),
    latency: TunnelLatencySchema.optional(),
    windows: z.array(WindowEntrySchema),
    confirmations: z.array(ConfirmationRequestSchema),
    activeRuns: z.array(ChatRunStateSchema).optional(),
    chatQueues: z.record(z.string(), z.array(QueuedChatItemSchema)).optional(),
    tasks: z.array(AgentTaskSchema).optional(),
    schedules: z.array(ScheduleItemSchema).optional(),
    overlays: z.array(OverlayAnnotationSchema).optional(),
    live: LiveConfigSchema.optional(),
  }) }),
  z.object({ type: z.literal('ping'), payload: z.object({
    id: z.string(),
  }) }),
  z.object({ type: z.literal('latency'), payload: TunnelLatencySchema }),
  z.object({ type: z.literal('windows'), payload: z.array(WindowEntrySchema) }),
  z.object({ type: z.literal('health'), payload: HostHealthSchema }),
  z.object({ type: z.literal('control'), payload: ControlStatusSchema }),
  z.object({ type: z.literal('keep_awake'), payload: KeepAwakeStatusSchema }),
  z.object({ type: z.literal('stt'), payload: SttStatusSchema }),
  z.object({ type: z.literal('chat_message'), payload: ChatMessageSchema }),
  z.object({ type: z.literal('chat_progress'), payload: ChatRunStateSchema }),
  z.object({
    type: z.literal('chat_queue'),
    payload: z.object({
      channel: z.string(),
      items: z.array(QueuedChatItemSchema),
    }),
  }),
  z.object({ type: z.literal('tasks'), payload: z.array(AgentTaskSchema) }),
  z.object({ type: z.literal('task_updated'), payload: AgentTaskSchema }),
  z.object({ type: z.literal('tasks_delta'), payload: TaskDeltaSchema }),
  z.object({ type: z.literal('schedules'), payload: z.array(ScheduleItemSchema) }),
  z.object({ type: z.literal('audit_entry'), payload: AuditEntrySchema }),
  z.object({ type: z.literal('confirmation'), payload: ConfirmationRequestSchema }),
  z.object({ type: z.literal('overlay_updated'), payload: z.array(OverlayAnnotationSchema) }),
  z.object({ type: z.literal('live_config'), payload: LiveConfigSchema }),
  z.object({ type: z.literal('notification'), payload: z.object({
    kind: z.enum([
      'agent_waiting',
      'agent_finished',
      'agent_error',
      'memory_alert',
      'keep_awake_safety',
      'confirmation',
      'reminder',
      'review',
      'task_progress',
      'task_blocked',
      'task_waiting',
      'task_completed',
    ]),
    title: z.string(),
    body: z.string(),
    windowId: z.string().optional(),
    taskId: z.string().optional(),
    timestamp: z.string(),
  }) }),
]);
export type WsEvent = z.infer<typeof WsEventSchema>;
