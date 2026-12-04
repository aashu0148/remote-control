export type ControlState = 'active' | 'paused' | 'quit';
export type WindowStatus = 'working' | 'idle' | 'waiting_for_input' | 'error';
export type ReaderSource = 'accessibility' | 'dom' | 'transcript' | 'terminal' | 'ocr' | 'none';
export type GuardianLevel = 'normal' | 'watch' | 'warn' | 'act' | 'protect';

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowEntry {
  id: string;
  app: string;
  bundleId?: string;
  pid: number;
  title: string;
  bounds: WindowBounds;
  focused: boolean;
  isAgentApp: boolean;
  agentKind: 'antigravity' | 'claude' | 'codex' | 'chatgpt' | 'cursor' | 'vscode' | 'terminal' | 'other';
  status: WindowStatus;
  oneLineStatus: string;
  lastChangedAt: string;
  readerSource: ReaderSource;
  needsAttention: boolean;
  attentionReason?: string;
}

export interface StructuredOutput {
  windowId: string;
  app: string;
  title: string;
  markdown: string;
  rawText: string;
  source: ReaderSource;
  capturedAt: string;
  status: WindowStatus;
  oneLineStatus: string;
  waitingPrompt?: string;
  errorSummary?: string;
  contentHash: string;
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
}

export interface ScreenshotPair {
  beforeUrl?: string;
  afterUrl?: string;
  capturedAt: string;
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

export interface ChatMessage {
  id: string;
  channel: string;
  role: 'user' | 'steward' | 'system';
  markdown: string;
  timestamp: string;
  screenshots?: ScreenshotPair;
  screenshotUrl?: string;
  confirmationId?: string;
  deliveryConfirmed?: boolean;
  steps?: string[];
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
  lastResult?: string;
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
  authenticated: boolean;
  hostname: string;
  platform: string;
}
