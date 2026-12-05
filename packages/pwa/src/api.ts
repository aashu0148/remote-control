import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type {
  AgentTask,
  AuditEntry,
  AuthStatus,
  ChatMessage,
  ChatRunState,
  ConfirmationRequest,
  ControlStatus,
  HostHealth,
  IdeActionKind,
  IdeActionResult,
  ScheduleItem,
  SkillMetadata,
  StructuredOutput,
  TaskPriority,
  TaskStatus,
  WindowEntry,
  WindowFocusResponse,
} from './types';

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'include',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(errBody.error || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  authStatus: () => apiFetch<AuthStatus>('/api/auth/status'),
  pair: (code: string, passcode: string) =>
    apiFetch<{ ok: boolean; token: string }>('/api/auth/pair', {
      method: 'POST',
      body: JSON.stringify({ code, passcode }),
    }),
  loginPasscode: (passcode: string) =>
    apiFetch<{ ok: boolean; token: string }>('/api/auth/passcode', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    }),
  logout: () => apiFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  registerPasskey: async () => {
    const options = await apiFetch<Parameters<typeof startRegistration>[0]['optionsJSON']>(
      '/api/auth/passkey/register/options',
      { method: 'POST' },
    );
    const attResp = await startRegistration({ optionsJSON: options });
    return apiFetch<{ verified: boolean }>('/api/auth/passkey/register/verify', {
      method: 'POST',
      body: JSON.stringify(attResp),
    });
  },
  loginPasskey: async () => {
    const options = await apiFetch<Parameters<typeof startAuthentication>[0]['optionsJSON']>(
      '/api/auth/passkey/auth/options',
      { method: 'POST' },
    );
    const asseResp = await startAuthentication({ optionsJSON: options });
    return apiFetch<{ ok: boolean; token: string }>('/api/auth/passkey/auth/verify', {
      method: 'POST',
      body: JSON.stringify(asseResp),
    });
  },
  vncCredentials: () => apiFetch<{ hasPassword: boolean; password: string }>('/api/vnc/credentials'),
  snapshot: () =>
    apiFetch<{
      control: ControlStatus;
      health: HostHealth;
      windows: WindowEntry[];
      screenBounds: { width: number; height: number };
      confirmations: ConfirmationRequest[];
      tasks?: AgentTask[];
      schedules?: ScheduleItem[];
      vncConfigured: boolean;
    }>('/api/snapshot'),
  refreshWindows: () => apiFetch<{ windows: WindowEntry[] }>('/api/windows?refresh=1'),
  windowOutput: (id: string) => apiFetch<StructuredOutput>(`/api/windows/${encodeURIComponent(id)}/output`),
  focusWindow: (id: string, options?: { captureScreenshot?: boolean; readOutput?: boolean }) =>
    apiFetch<WindowFocusResponse>(`/api/windows/${encodeURIComponent(id)}/focus`, {
      method: 'POST',
      body: JSON.stringify({
        captureScreenshot: options?.captureScreenshot ?? true,
        readOutput: options?.readOutput ?? true,
      }),
    }),
  ideAction: (
    id: string,
    payload: {
      action: IdeActionKind;
      panel?: string;
      chatTitle?: string;
      chatIndex?: number;
      message?: string;
      captureScreenshot?: boolean;
    },
  ) =>
    apiFetch<IdeActionResult>(`/api/windows/${encodeURIComponent(id)}/ide-action`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  relayToWindow: (id: string, message: string, liveViewActive = false) =>
    apiFetch<{ delivered: boolean; screenshots?: { beforeUrl?: string; afterUrl?: string } }>(
      `/api/windows/${encodeURIComponent(id)}/relay`,
      { method: 'POST', body: JSON.stringify({ message, liveViewActive }) },
    ),
  screenshotWindow: (id: string) =>
    apiFetch<{ url: string; filename: string; windowId?: string; app?: string; title?: string; capturedAt?: string }>(
      `/api/windows/${encodeURIComponent(id)}/screenshot`,
      {
        method: 'POST',
      },
    ),
  closeWindow: (id: string) =>
    apiFetch<{ closed: boolean }>(`/api/windows/${encodeURIComponent(id)}/close`, { method: 'POST' }),
  openApp: (appName: string, folderPath?: string) =>
    apiFetch<{ opened: boolean }>('/api/apps/open', {
      method: 'POST',
      body: JSON.stringify({ appName, folderPath }),
    }),
  getControl: () => apiFetch<ControlStatus>('/api/control'),
  pause: () => apiFetch<ControlStatus>('/api/control/pause', { method: 'POST' }),
  resume: () => apiFetch<ControlStatus>('/api/control/resume', { method: 'POST' }),
  quitHost: () => apiFetch<ControlStatus>('/api/control/quit', { method: 'POST' }),
  getChat: (channel = 'general') =>
    apiFetch<{ messages: ChatMessage[]; activeRun?: ChatRunState | null }>(`/api/chat?channel=${encodeURIComponent(channel)}`),
  sendChat: (
    message: string,
    channel = 'general',
    liveViewActive = false,
    runAsync = true,
    extra?: {
      taskContextId?: string;
      replyToMessageId?: string;
      selectedOptionIds?: string[];
      customAnswer?: string;
    },
  ) =>
    apiFetch<ChatMessage | { accepted: boolean; userMessage?: ChatMessage }>('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ message, channel, liveViewActive, async: runAsync, ...(extra ?? {}) }),
    }),
  cancelChat: (channel = 'general') =>
    apiFetch<{ cancelled: boolean; channel: string }>('/api/chat/cancel', {
      method: 'POST',
      body: JSON.stringify({ channel }),
    }),
  getAudit: (limit = 150, actor?: string) =>
    apiFetch<{ entries: AuditEntry[] }>(
      `/api/audit?limit=${limit}${actor ? `&actor=${encodeURIComponent(actor)}` : ''}`,
    ),
  resolveConfirmation: (id: string, approve: boolean) =>
    apiFetch<ConfirmationRequest>(`/api/confirmations/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ approve }),
    }),
  getTasks: () => apiFetch<{ tasks: AgentTask[] }>('/api/tasks'),
  createTask: (body: {
    title: string;
    objective?: string;
    instructions?: string;
    acceptanceCriteria?: string[];
    milestones?: string[];
    priority?: TaskPriority;
    windowId?: string;
    windowApp?: string;
    projectPath?: string;
    schedule?: {
      enabled?: boolean;
      mode?: 'interval' | 'cron' | 'once';
      intervalMinutes?: number;
      cron?: string;
      runAt?: string;
    };
    runImmediately?: boolean;
  }) => apiFetch<AgentTask>('/api/tasks', { method: 'POST', body: JSON.stringify(body) }),
  updateTask: (
    id: string,
    patch: {
      title?: string;
      objective?: string;
      instructions?: string;
      acceptanceCriteria?: string[];
      milestones?: Array<{ id?: string; title: string; done?: boolean }>;
      priority?: TaskPriority;
      progress?: number;
      status?: TaskStatus;
      windowId?: string | null;
      windowApp?: string | null;
      currentBlocker?: string | null;
      nextPlannedAction?: string | null;
      schedule?: {
        enabled?: boolean;
        mode?: 'interval' | 'cron' | 'once';
        intervalMinutes?: number;
        cron?: string;
        runAt?: string;
      };
    },
  ) => apiFetch<AgentTask>(`/api/tasks/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  pauseTask: (id: string, reason?: string) =>
    apiFetch<AgentTask>(`/api/tasks/${encodeURIComponent(id)}/pause`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  resumeTask: (id: string, triggerSoon = false) =>
    apiFetch<AgentTask>(`/api/tasks/${encodeURIComponent(id)}/resume`, {
      method: 'POST',
      body: JSON.stringify({ triggerSoon }),
    }),
  runTaskNow: (id: string) =>
    apiFetch<{ accepted: boolean; task: AgentTask }>(`/api/tasks/${encodeURIComponent(id)}/run-now`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  completeTask: (id: string, summary?: string) =>
    apiFetch<AgentTask>(`/api/tasks/${encodeURIComponent(id)}/complete`, {
      method: 'POST',
      body: JSON.stringify({ summary }),
    }),
  answerTaskQuestion: (
    id: string,
    answer: { selectedOptionIds?: string[]; customAnswer?: string; runImmediately?: boolean },
  ) =>
    apiFetch<AgentTask>(`/api/tasks/${encodeURIComponent(id)}/answer`, {
      method: 'POST',
      body: JSON.stringify(answer),
    }),
  deleteTask: (id: string) =>
    apiFetch<{ deleted: boolean }>(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getSchedules: () => apiFetch<{ schedules: ScheduleItem[] }>('/api/schedules'),
  addSchedule: (body: { label: string; prompt: string; kind: 'once' | 'cron'; runAt?: string; cron?: string }) =>
    apiFetch<ScheduleItem>('/api/schedules', { method: 'POST', body: JSON.stringify(body) }),
  updateSchedule: (
    id: string,
    patch: { label?: string; prompt?: string; kind?: 'once' | 'cron'; runAt?: string; cron?: string; enabled?: boolean },
  ) => apiFetch<ScheduleItem>(`/api/schedules/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  runScheduleNow: (id: string) =>
    apiFetch<ScheduleItem>(`/api/schedules/${encodeURIComponent(id)}/run-now`, { method: 'POST' }),
  deleteSchedule: (id: string) =>
    apiFetch<{ deleted: boolean }>(`/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getEvolution: () =>
    apiFetch<{
      skills: SkillMetadata[];
      reviews: Array<{ filename: string; content: string; createdAt: string }>;
      memory: { working: string; projects: string };
      cadenceDays: number;
    }>('/api/evolution'),
  runReview: () => apiFetch<{ summary: string }>('/api/evolution/review', { method: 'POST' }),
  rollbackReview: () => apiFetch<{ ok: boolean; commitHash?: string; message: string }>('/api/evolution/rollback', { method: 'POST' }),
  setSkillStatus: (name: string, status: 'active' | 'pending_review' | 'disabled') =>
    apiFetch<SkillMetadata>(`/api/evolution/skills/${encodeURIComponent(name)}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    }),
  getConfig: () => apiFetch<Record<string, unknown>>('/api/config'),
  patchConfig: (patch: Record<string, unknown>) =>
    apiFetch<Record<string, unknown>>('/api/config', { method: 'PATCH', body: JSON.stringify(patch) }),
  subscribePush: async () => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      throw new Error('Web Push requires an installed PWA on a supported browser over HTTPS.');
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error('Notification permission denied');
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await apiFetch<{ publicKey: string }>('/api/push/public-key');
    const padding = '='.repeat((4 - (publicKey.length % 4)) % 4);
    const base64 = (publicKey + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const appServerKey = new Uint8Array([...rawData].map((c) => c.charCodeAt(0)));
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: appServerKey,
    });
    return apiFetch<{ ok: boolean }>('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(sub.toJSON()),
    });
  },
};

export function relativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 10) return 'now';
  if (diffSec < 60) return `${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

export function relativeTimeAgo(iso: string): string {
  const short = relativeTime(iso);
  return short === 'now' ? 'Just now' : `${short} ago`;
}

export function relativeTimeUntil(iso?: string): string {
  if (!iso) return '—';
  const diffSec = Math.floor((new Date(iso).getTime() - Date.now()) / 1000);
  if (diffSec <= 10) return 'due now';
  if (diffSec < 60) return `in ${diffSec}s`;
  const min = Math.ceil(diffSec / 60);
  if (min < 60) return `in ${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  if (hr < 24) return remMin > 0 ? `in ${hr}h ${remMin}m` : `in ${hr}h`;
  return `in ${Math.floor(hr / 24)}d`;
}
