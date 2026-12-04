import { z } from 'zod';

export const ControlStateSchema = z.enum(['active', 'paused', 'quit']);
export type ControlState = z.infer<typeof ControlStateSchema>;

export const WindowStatusSchema = z.enum([
  'working',
  'idle',
  'waiting_for_input',
  'error',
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

export const WindowBoundsSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type WindowBounds = z.infer<typeof WindowBoundsSchema>;

export const WindowEntrySchema = z.object({
  id: z.string(),
  app: z.string(),
  bundleId: z.string().optional(),
  pid: z.number(),
  title: z.string(),
  bounds: WindowBoundsSchema,
  focused: z.boolean(),
  isAgentApp: z.boolean(),
  agentKind: z
    .enum(['antigravity', 'claude', 'codex', 'chatgpt', 'cursor', 'vscode', 'terminal', 'other'])
    .default('other'),
  status: WindowStatusSchema,
  oneLineStatus: z.string(),
  lastChangedAt: z.string(),
  readerSource: ReaderSourceSchema.default('none'),
  needsAttention: z.boolean().default(false),
  attentionReason: z.string().optional(),
});
export type WindowEntry = z.infer<typeof WindowEntrySchema>;

export const StructuredOutputSchema = z.object({
  windowId: z.string(),
  app: z.string(),
  title: z.string(),
  markdown: z.string(),
  rawText: z.string(),
  source: ReaderSourceSchema,
  capturedAt: z.string(),
  status: WindowStatusSchema,
  oneLineStatus: z.string(),
  waitingPrompt: z.string().optional(),
  errorSummary: z.string().optional(),
  contentHash: z.string(),
});
export type StructuredOutput = z.infer<typeof StructuredOutputSchema>;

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
});
export type ControlStatus = z.infer<typeof ControlStatusSchema>;

export const ScreenshotPairSchema = z.object({
  beforeUrl: z.string().optional(),
  afterUrl: z.string().optional(),
  capturedAt: z.string(),
});
export type ScreenshotPair = z.infer<typeof ScreenshotPairSchema>;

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

export const ChatMessageSchema = z.object({
  id: z.string(),
  channel: z.string(), // 'general' or `window:${windowId}`
  role: z.enum(['user', 'steward', 'system']),
  markdown: z.string(),
  timestamp: z.string(),
  screenshots: ScreenshotPairSchema.optional(),
  screenshotUrl: z.string().optional(),
  confirmationId: z.string().optional(),
  deliveryConfirmed: z.boolean().optional(),
  steps: z.array(z.string()).optional(),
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
  lastResult: z.string().optional(),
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
  humanIdleResumeSeconds: z.number().default(60),
  pollIntervalMs: z.number().default(2500),
  vncHost: z.string().default('127.0.0.1'),
  vncPort: z.number().default(5900),
  vncPassword: z.string().optional(),
  claude: z.object({
    binary: z.string().default('claude'),
    provider: z.enum(['anthropic', 'bedrock', 'vertex', 'custom']).default('anthropic'),
    model: z.string().default('opus-5.5'),
    baseUrl: z.string().optional(),
    skipPermissions: z.boolean().default(true),
    extraArgs: z.array(z.string()).default([]),
    env: z.record(z.string()).default({}),
    timeoutMs: z.number().default(180000),
  }).default({}),
  guardian: z.object({
    pollIntervalMs: z.number().default(3000),
    watchFreePercent: z.number().default(25),
    watchProcessMb: z.number().default(4096),
    warnFreePercent: z.number().default(15),
    actFreePercent: z.number().default(8),
    protectFreePercent: z.number().default(4),
    recoveryFreePercent: z.number().default(30),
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
  rpId: z.string().default('localhost'),
  rpOrigin: z.string().default('http://localhost:8443'),
});
export type StewardConfig = z.infer<typeof StewardConfigSchema>;

export const WsEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('snapshot'), payload: z.object({
    control: ControlStatusSchema,
    health: HostHealthSchema,
    windows: z.array(WindowEntrySchema),
    confirmations: z.array(ConfirmationRequestSchema),
  }) }),
  z.object({ type: z.literal('windows'), payload: z.array(WindowEntrySchema) }),
  z.object({ type: z.literal('health'), payload: HostHealthSchema }),
  z.object({ type: z.literal('control'), payload: ControlStatusSchema }),
  z.object({ type: z.literal('chat_message'), payload: ChatMessageSchema }),
  z.object({ type: z.literal('audit_entry'), payload: AuditEntrySchema }),
  z.object({ type: z.literal('confirmation'), payload: ConfirmationRequestSchema }),
  z.object({ type: z.literal('notification'), payload: z.object({
    kind: z.enum(['agent_waiting', 'agent_finished', 'agent_error', 'memory_alert', 'confirmation', 'reminder', 'review']),
    title: z.string(),
    body: z.string(),
    windowId: z.string().optional(),
    timestamp: z.string(),
  }) }),
]);
export type WsEvent = z.infer<typeof WsEventSchema>;
