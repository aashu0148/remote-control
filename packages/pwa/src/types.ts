export type ControlState = 'active' | 'paused' | 'quit';
export type WindowStatus = 'working' | 'idle' | 'waiting_for_input' | 'error' | 'unknown';
export type ReaderSource = 'accessibility' | 'dom' | 'transcript' | 'terminal' | 'ocr' | 'none';
export type GuardianLevel = 'normal' | 'watch' | 'warn' | 'act' | 'protect';
export type ThermalState = 'nominal' | 'fair' | 'serious' | 'critical' | 'unknown';
export type KeepAwakeMode = 'off' | 'idle_only' | 'full' | 'safety_released';
export type KeepAwakeWhen = 'tunnel' | 'always' | 'control';
export type KeepAwakeSafetyReason = 'low_battery' | 'thermal_lid_closed' | 'thermal_critical';
export type LatencyStatus = 'good' | 'elevated' | 'slow';
export type LatencyBottleneck = 'none' | 'network' | 'host' | 'both';

export interface TunnelLatency {
  active: boolean;
  tunnelClients: number;
  rttMs: number | null;
  networkMs: number | null;
  hostMs: number | null;
  status: LatencyStatus | null;
  bottleneck: LatencyBottleneck | null;
  measuredAt: string | null;
}

export interface KeepAwakeStatus {
  enabled: boolean;
  when?: KeepAwakeWhen;
  tunnelActive?: boolean;
  allowLidClosed: boolean;
  active: boolean;
  mode: KeepAwakeMode;
  idleAssertionActive: boolean;
  lidClosedAssertionActive: boolean;
  clamshellHelperInstalled: boolean;
  lidClosed: boolean | null;
  thermalState: ThermalState;
  powerSource: 'ac' | 'battery' | 'unknown';
  batteryPercent: number | null;
  minBatteryPercent: number;
  safetyReason: KeepAwakeSafetyReason | null;
  safetyMessage: string | null;
  lastChangedAt: string;
  lastError?: string | null;
}

export type SttEngine = 'parakeet' | 'whisperkit';
export type SttModelState = 'available' | 'downloading' | 'ready' | 'active' | 'error';
export type SttModelSource =
  | 'steward'
  | 'hex'
  | 'fluidaudio'
  | 'typewhisper'
  | 'macparakeet'
  | 'superwhisper'
  | 'huggingface'
  | 'custom';

export interface SttModelEntry {
  id: string;
  engine: SttEngine;
  name: string;
  description: string;
  languages: string;
  sizeLabel: string;
  recommended: boolean;
  state: SttModelState;
  installed: boolean;
  active: boolean;
  source: SttModelSource | null;
  sourceLabel: string | null;
  localPath: string | null;
  downloadProgress: number | null;
  downloadMessage: string | null;
  error: string | null;
  canDelete: boolean;
}

export interface SttStatus {
  supported: boolean;
  enabled: boolean;
  active: boolean;
  activeModelId: string | null;
  activeModelName: string | null;
  activeModelSource: SttModelSource | null;
  activeModelSourceLabel: string | null;
  downloadingModelId: string | null;
  downloadProgress: number | null;
  downloadMessage: string | null;
  lastError: string | null;
  removeFillerWords?: boolean;
  models: SttModelEntry[];
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ActiveProcessInfo {
  pid: number;
  name: string;
  command: string;
  projectPath?: string;
  cpuPercent?: number;
  elapsed?: string;
  kind?: 'agent' | 'test_runner' | 'build' | 'dev_server' | 'other';
}

export interface ClientViewportContext {
  activeTab?: 'now' | 'tasks' | 'chat' | 'host';
  route?: string;
  lastViewedWindowId?: string;
  lastViewedTaskId?: string;
  liveViewWindowId?: string;
  vsCodePanel?: string;
}

export interface WindowEntry {
  id: string;
  app: string;
  bundleId?: string;
  pid: number;
  title: string;
  bounds: WindowBounds;
  focused: boolean;
  onCurrentSpace?: boolean;
  minimized?: boolean;
  hidden?: boolean;
  fullscreen?: boolean;
  spaceIndex?: number;
  activeSpaceIndex?: number;
  documentPath?: string;
  projectPath?: string;
  projectName?: string;
  gitBranch?: string;
  gitDirtyCount?: number;
  rootEntries?: string[];
  activeWorkspaces?: string[];
  availableChats?: string[];
  activeChildProcesses?: ActiveProcessInfo[];
  axTruncated?: boolean;
  isAgentApp: boolean;
  agentKind: 'antigravity' | 'claude' | 'codex' | 'chatgpt' | 'cursor' | 'vscode' | 'conductor' | 'terminal' | 'other';
  status: WindowStatus;
  oneLineStatus: string;
  activeChatTitle?: string;
  workspaceMismatch?: boolean;
  workspaceMismatchReason?: string;
  conversationWorkspace?: string;
  lastChangedAt: string;
  readerSource: ReaderSource;
  needsAttention: boolean;
  attentionReason?: string;
}

export type ConversationBlock =
  | {
      kind: 'markdown';
      content: string;
    }
  | {
      kind: 'code';
      label: string;
      language?: string;
      code: string;
      lineCount: number;
      defaultCollapsed?: boolean;
    }
  | {
      kind: 'tool';
      toolName: string;
      label: string;
      input?: string;
      output?: string;
      summary?: string;
      defaultCollapsed?: boolean;
    }
  | {
      kind: 'status';
      label: string;
      detail?: string;
      duration?: string;
    };

export interface ConversationMessage {
  id: string;
  role: 'user' | 'assistant' | 'terminal' | 'system';
  speaker?: string;
  timestamp?: string;
  duration?: string;
  blocks: ConversationBlock[];
}

export interface WindowConversation {
  mode: 'chat' | 'terminal' | 'document';
  chatTitle?: string;
  conversationWorkspace?: string;
  workspaceMismatch?: boolean;
  workspaceMismatchReason?: string;
  messages: ConversationMessage[];
  cleanText: string;
  strippedChromeLines?: number;
}

export interface StructuredOutput {
  windowId: string;
  app: string;
  title: string;
  markdown: string;
  rawText: string;
  cleanText?: string;
  conversation?: WindowConversation;
  source: ReaderSource;
  capturedAt: string;
  status: WindowStatus;
  oneLineStatus: string;
  chatTitle?: string;
  conversationWorkspace?: string;
  workspaceMismatch?: boolean;
  workspaceMismatchReason?: string;
  waitingPrompt?: string;
  errorSummary?: string;
  contentHash: string;
}

export interface WindowFocusVerification {
  focused: boolean;
  verified: boolean;
  frontmostPid?: number;
  frontmostApp?: string;
  targetPid?: number;
  targetWindowId?: string | null;
  windowExists?: boolean;
  onCurrentSpace?: boolean;
  minimized?: boolean;
  windowTitle?: string;
  reason?: string | null;
}

export interface WindowFocusResponse {
  ok: boolean;
  focused: boolean;
  verified: boolean;
  window?: WindowEntry;
  screenshotUrl?: string;
  screenshotError?: string;
  output?: StructuredOutput | null;
  focus?: WindowFocusVerification;
  error?: string;
}

export interface IdeChatItem {
  id: string;
  title: string;
  subtitle?: string;
  active?: boolean;
  index: number;
  role?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export type IdeActionKind = 'new-chat' | 'list-chats' | 'switch-chat' | 'send-message' | 'read-reply';

export interface IdeActionResult {
  ok: boolean;
  verified: boolean;
  action: IdeActionKind;
  adapter: string;
  panel?: string;
  windowId: string;
  app: string;
  detail?: string;
  error?: string;
  buttonClicked?: string;
  method?: string;
  historyVisible?: boolean;
  chats?: IdeChatItem[];
  selectedChat?: string;
  workspaceMismatch?: boolean;
  workspaceMismatchReason?: string;
  conversationWorkspace?: string;
  delivered?: boolean;
  replyText?: string;
  screenshotUrl?: string;
  output?: StructuredOutput | null;
  focus?: WindowFocusVerification;
}

export interface ProcessMemInfo {
  pid: number;
  name: string;
  command: string;
  rssMb: number;
  cpuPercent: number;
  protected: boolean;
  category: string;
}

export interface HostHealth {
  timestamp: string;
  platform: 'darwin' | 'linux';
  hostname: string;
  memoryTotalMb: number;
  memoryFreeMb: number;
  memoryFreePercent: number;
  memoryPressure: 'green' | 'yellow' | 'red';
  swapUsedMb: number;
  swapTotalMb: number;
  swapThrashing: boolean;
  cpuPercent: number;
  powerSource: 'ac' | 'battery' | 'unknown';
  batteryPercent: number | null;
  thermalState?: ThermalState;
  lidClosed?: boolean | null;
  guardianLevel: GuardianLevel;
  guardianNote?: string;
  topProcesses: ProcessMemInfo[];
  stewardRssMb: number;
  watchdogRssMb: number;
}

export interface ControlStatus {
  state: ControlState;
  humanActive: boolean;
  humanIdleSeconds: number;
  effectiveActing: boolean;
  updatedAt: string;
  updatedBy: string;
  startupState: 'active' | 'paused';
  autoYieldOnHumanInput?: boolean;
}

export interface ScreenshotPair {
  beforeUrl?: string;
  afterUrl?: string;
  capturedAt: string;
}

export type MediaKind = 'image' | 'video' | 'audio' | 'file';

export interface MediaAttachment {
  id: string;
  filename: string;
  originalName: string;
  mimeType: string;
  kind: MediaKind;
  sizeBytes: number;
  width?: number;
  height?: number;
  url: string;
  localPath?: string;
  caption?: string;
  source: 'user' | 'steward';
  createdAt: string;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  actor: string;
  action: string;
  target?: string;
  summary: string;
  outcome: string;
  controlState: ControlState;
  screenshots?: ScreenshotPair;
}

export interface ConfirmationRequest {
  id: string;
  createdAt: string;
  kind: 'destructive_action' | 'risky_skill' | 'system_change';
  title: string;
  description: string;
  commandOrTarget: string;
  riskReasons: string[];
  status: 'pending' | 'approved' | 'denied' | 'expired';
  resolvedAt?: string;
}

export interface ChatTraceItem {
  id: string;
  kind: 'status' | 'thinking' | 'tool' | 'text' | 'error';
  title: string;
  detail?: string;
  toolName?: string;
  toolUseId?: string;
  output?: string;
  status: 'running' | 'done' | 'error';
  startedAt: string;
  finishedAt?: string;
}

export interface ChatRunState {
  runId: string;
  channel: string;
  status: 'running' | 'done' | 'error';
  phase: 'starting' | 'thinking' | 'tool' | 'responding' | 'capturing' | 'done' | 'error';
  statusText: string;
  model?: string;
  startedAt: string;
  lastActivityAt?: string;
  finishedAt?: string;
  durationMs?: number;
  trace: ChatTraceItem[];
  streamingMarkdown: string;
}

export interface QueuedChatItem {
  id: string;
  channel: string;
  message: string;
  createdAt: string;
  taskContextId?: string;
  replyToMessageId?: string;
  selectedOptionIds?: string[];
  customAnswer?: string;
  attachments?: MediaAttachment[];
  attachmentIds?: string[];
  liveViewActive?: boolean;
  recoveryAction?: 'continue' | 'retry';
}

export interface InteractiveOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
  value?: string;
}

export interface InteractivePrompt {
  id: string;
  question: string;
  context?: string;
  multiSelect: boolean;
  allowCustom: boolean;
  submitLabel?: string;
  taskId?: string;
  options: InteractiveOption[];
  answered?: boolean;
  selectedOptionIds?: string[];
  customAnswer?: string;
  askedAt?: string;
  answeredAt?: string;
}

export interface SuggestedAction {
  id: string;
  label: string;
  prompt?: string;
  kind: 'prompt' | 'delegate' | 'view_task' | 'run_task' | 'focus_window' | 'continue_run' | 'retry_run';
  taskId?: string;
  windowId?: string;
}

export interface ProactiveAlert {
  id: string;
  severity: 'info' | 'warning' | 'blocker';
  title: string;
  detail: string;
  taskId?: string;
  windowId?: string;
  suggestedPrompt?: string;
  suggestedLabel?: string;
}

export type TaskStatus = 'active' | 'waiting_user' | 'blocked' | 'paused' | 'stale' | 'completed' | 'failed';
export type TaskStaleReason =
  | 'schedule_paused'
  | 'window_closed'
  | 'high_progress_inactive'
  | 'inactive'
  | 'project_missing'
  | 'abandoned';
export type TaskPriority = 'low' | 'normal' | 'high';

export interface TaskMilestone {
  id: string;
  title: string;
  done: boolean;
  completedAt?: string;
}

export interface TaskSchedule {
  enabled: boolean;
  mode: 'interval' | 'cron' | 'once';
  intervalMinutes?: number;
  cron?: string;
  runAt?: string;
  nextCheckAt?: string;
  lastCheckAt?: string;
  checkCount: number;
  maxChecks?: number;
}

export type TaskActivityKind =
  | 'created'
  | 'check_started'
  | 'observation'
  | 'decision'
  | 'instructed_window'
  | 'review_result'
  | 'blocker'
  | 'question_asked'
  | 'user_answered'
  | 'user_updated'
  | 'schedule_updated'
  | 'milestone_done'
  | 'paused'
  | 'resumed'
  | 'stale'
  | 'completed'
  | 'error';

export interface TaskActivityEntry {
  id: string;
  timestamp: string;
  kind: TaskActivityKind;
  summary: string;
  detail?: string;
  decision?: string;
  actionTaken?: string;
  blocker?: string;
  windowId?: string;
  windowApp?: string;
  screenshotUrl?: string;
}

export interface AgentTask {
  id: string;
  shortId: string;
  title: string;
  objective: string;
  instructions: string;
  acceptanceCriteria: string[];
  status: TaskStatus;
  priority: TaskPriority;
  progress: number;
  milestones: TaskMilestone[];
  windowId?: string;
  windowApp?: string;
  windowTitle?: string;
  chatTitle?: string;
  chatPanel?: string;
  projectPath?: string;
  queuePosition?: number;
  isChecking: boolean;
  schedule: TaskSchedule;
  currentBlocker?: string;
  nextPlannedAction?: string;
  lastSummary?: string;
  lastDecision?: string;
  waitingOnTaskId?: string;
  waitingOnTaskShortId?: string;
  waitingOnReason?: string;
  handoffNote?: string;
  staleNote?: string;
  staleReason?: TaskStaleReason;
  staleAt?: string;
  pendingQuestion?: InteractivePrompt;
  activity: TaskActivityEntry[];
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface TaskUpdateSummary {
  taskId: string;
  shortId: string;
  title: string;
  action: 'created' | 'updated' | 'paused' | 'resumed' | 'stale' | 'completed' | 'deleted' | 'checked';
  status: TaskStatus;
  progress: number;
  nextCheckAt?: string;
  windowApp?: string;
  summary?: string;
}

export interface TaskDelta {
  updated: AgentTask[];
  deletedIds: string[];
}

export interface ChatMessage {
  id: string;
  channel: string;
  role: 'user' | 'steward' | 'system';
  markdown: string;
  timestamp: string;
  screenshots?: ScreenshotPair;
  screenshotUrl?: string;
  attachments?: MediaAttachment[];
  confirmationId?: string;
  deliveryConfirmed?: boolean;
  steps?: string[];
  trace?: ChatTraceItem[];
  durationMs?: number;
  model?: string;
  interactivePrompt?: InteractivePrompt;
  suggestedActions?: SuggestedAction[];
  proactiveAlerts?: ProactiveAlert[];
  taskUpdates?: TaskUpdateSummary[];
  referencedTaskIds?: string[];
}

export interface ScheduleItem {
  id: string;
  label: string;
  prompt: string;
  kind: 'once' | 'cron';
  runAt?: string;
  cron?: string;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string;
  nextRunAt?: string;
  lastResult?: string;
  taskId?: string;
}

export interface SkillMetadata {
  name: string;
  description: string;
  status: 'active' | 'pending_review' | 'disabled';
  riskFlags: string[];
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  useCount: number;
  failureCount: number;
  path: string;
}

export interface AuthStatus {
  paired: boolean;
  hasPasskey: boolean;
  passkeyCountForOrigin?: number;
  totalPasskeyCount?: number;
  currentRpId?: string;
  passkeySupportedOrigin?: boolean;
  isEphemeralOrigin?: boolean;
  authenticated: boolean;
  hostname: string;
  platform: string;
}

export interface PasskeySummary {
  id: string;
  rpId: string | null;
  label: string;
  transports?: string[];
  createdAt: string;
  lastUsedAt?: string;
  matchesCurrentOrigin: boolean;
}

export interface PasskeyListResponse {
  currentRpId: string;
  passkeySupportedOrigin: boolean;
  isEphemeralOrigin: boolean;
  passkeys: PasskeySummary[];
}

export interface PendingRecheckRequest {
  scope?: 'all' | 'tasks' | 'confirmations' | 'prompts';
  taskIds?: string[];
  channels?: string[];
  force?: boolean;
}

export interface PendingRecheckResolution {
  kind: 'task' | 'confirmation' | 'prompt';
  id: string;
  channel?: string;
  action: 'completed' | 'resumed' | 'stale' | 'answered' | 'expired';
  note: string;
  reason: string;
}

export interface PendingRecheckResult {
  checkedAt: string;
  checkedCount: number;
  skippedCooldownCount: number;
  resolved: PendingRecheckResolution[];
  updatedTasks: AgentTask[];
  updatedConfirmations: ConfirmationRequest[];
  updatedMessages: ChatMessage[];
}

export type ModelSpeedMode = 'fast' | 'balanced' | 'deep';
export type ActionSpeedMode = 'fast' | 'balanced' | 'deliberate';

export interface LiveConfig {
  modelSpeed: ModelSpeedMode;
  fastModel: string;
  actionSpeed: ActionSpeedMode;
  verifyUiDelta: boolean;
  annotationsEnabled: boolean;
  handsFreeVoice: boolean;
}

export const DEFAULT_LIVE_CONFIG: LiveConfig = {
  modelSpeed: 'balanced',
  fastModel: 'sonnet',
  actionSpeed: 'balanced',
  verifyUiDelta: true,
  annotationsEnabled: true,
  handsFreeVoice: false,
};

export type OverlayKind = 'box' | 'circle' | 'pointer' | 'callout' | 'cursor_pulse';
export type OverlayColor = 'amber' | 'cyan' | 'emerald' | 'rose';

export interface OverlayAnnotation {
  id: string;
  kind: OverlayKind;
  x: number;
  y: number;
  width?: number;
  height?: number;
  label?: string;
  color: OverlayColor;
  windowId?: string;
  screenWidth: number;
  screenHeight: number;
  createdAt: string;
  expiresAt: string;
}
