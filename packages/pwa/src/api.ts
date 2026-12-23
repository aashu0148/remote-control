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
  KeepAwakeStatus,
  LiveConfig,
  MediaAttachment,
  OverlayAnnotation,
  PasskeyListResponse,
  PendingRecheckRequest,
  PendingRecheckResult,
  QueuedChatItem,
  ScheduleItem,
  SkillMetadata,
  SttStatus,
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

export function formatPasskeyError(
  err: unknown,
  mode: 'login' | 'register',
  currentHost?: string,
): string {
  const host = currentHost || (typeof window !== 'undefined' ? window.location.hostname : '');
  const hostLabel = host ? ` for ${host}` : '';
  const name = err instanceof Error ? err.name : '';
  const code =
    typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const causeName =
    typeof err === 'object' &&
    err !== null &&
    'cause' in err &&
    (err as { cause?: unknown }).cause instanceof Error
      ? ((err as { cause: Error }).cause).name
      : '';
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const lower = rawMessage.toLowerCase();

  if (
    name === 'InvalidStateError' ||
    causeName === 'InvalidStateError' ||
    code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED'
  ) {
    return `A passkey is already saved on this device${hostLabel}.`;
  }

  if (
    name === 'SecurityError' ||
    causeName === 'SecurityError' ||
    code === 'ERROR_INVALID_DOMAIN' ||
    code === 'ERROR_INVALID_RP_ID'
  ) {
    return 'Passkeys require HTTPS on a domain name (not an IP address).';
  }

  if (
    name === 'NotAllowedError' ||
    causeName === 'NotAllowedError' ||
    lower.includes('either timed out or was not allowed') ||
    lower.includes('no passkey')
  ) {
    if (mode === 'login') {
      return `No passkey was found on this device${hostLabel}, or Face ID was cancelled. Unlock with your passcode, then add a passkey in Host → Security.`;
    }
    return 'Passkey setup was cancelled or blocked by the browser. Try again from your HTTPS address.';
  }

  if (name === 'AbortError' || causeName === 'AbortError' || code === 'ERROR_CEREMONY_ABORTED') {
    return mode === 'login' ? 'Passkey unlock was cancelled.' : 'Passkey setup was cancelled.';
  }

  if (name === 'NotSupportedError' || causeName === 'NotSupportedError') {
    return 'This browser or device does not support passkeys here.';
  }

  const cleaned = rawMessage.replace(/\s*See:\s*https?:\/\/\S+/gi, '').trim();
  return cleaned || (mode === 'login' ? 'Passkey unlock failed.' : 'Passkey setup failed.');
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
  listPasskeys: () => apiFetch<PasskeyListResponse>('/api/auth/passkeys'),
  deletePasskey: (id: string) =>
    apiFetch<{ deleted: boolean }>(`/api/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  registerPasskey: async () => {
    if (typeof window !== 'undefined' && !window.isSecureContext) {
      throw new Error('Passkeys require HTTPS (or localhost).');
    }
    if (typeof PublicKeyCredential === 'undefined') {
      throw new Error('This browser does not support passkeys.');
    }
    const options = await apiFetch<Parameters<typeof startRegistration>[0]['optionsJSON']>(
      '/api/auth/passkey/register/options',
      { method: 'POST' },
    );
    try {
      const attResp = await startRegistration({ optionsJSON: options });
      return await apiFetch<{ verified: boolean; rpId?: string }>('/api/auth/passkey/register/verify', {
        method: 'POST',
        body: JSON.stringify(attResp),
      });
    } catch (err) {
      throw new Error(formatPasskeyError(err, 'register'));
    }
  },
  loginPasskey: async () => {
    if (typeof window !== 'undefined' && !window.isSecureContext) {
      throw new Error('Passkeys require HTTPS (or localhost). Unlock with your passcode instead.');
    }
    if (typeof PublicKeyCredential === 'undefined') {
      throw new Error('This browser does not support passkeys. Unlock with your passcode instead.');
    }
    const options = await apiFetch<Parameters<typeof startAuthentication>[0]['optionsJSON']>(
      '/api/auth/passkey/auth/options',
      { method: 'POST' },
    );
    try {
      const asseResp = await startAuthentication({ optionsJSON: options });
      return await apiFetch<{ ok: boolean; token: string }>('/api/auth/passkey/auth/verify', {
        method: 'POST',
        body: JSON.stringify(asseResp),
      });
    } catch (err) {
      throw new Error(formatPasskeyError(err, 'login'));
    }
  },
  vncCredentials: () => apiFetch<{ hasPassword: boolean; password: string }>('/api/vnc/credentials'),
  snapshot: () =>
    apiFetch<{
      control: ControlStatus;
      keepAwake?: KeepAwakeStatus;
      stt?: SttStatus;
      health: HostHealth;
      windows: WindowEntry[];
      screenBounds: { width: number; height: number };
      confirmations: ConfirmationRequest[];
      tasks?: AgentTask[];
      schedules?: ScheduleItem[];
      chatQueues?: Record<string, QueuedChatItem[]>;
      overlays?: OverlayAnnotation[];
      live?: LiveConfig;
      vncConfigured: boolean;
    }>('/api/snapshot'),
  getKeepAwake: () => apiFetch<KeepAwakeStatus>('/api/keep-awake'),
  getStt: () => apiFetch<SttStatus>('/api/stt'),
  scanStt: () => apiFetch<SttStatus>('/api/stt/scan', { method: 'POST' }),
  downloadSttModel: (modelId: string) =>
    apiFetch<SttStatus>('/api/stt/download', { method: 'POST', body: JSON.stringify({ modelId }) }),
  cancelSttDownload: () => apiFetch<SttStatus>('/api/stt/cancel', { method: 'POST' }),
  activateSttModel: (modelId: string) =>
    apiFetch<SttStatus>('/api/stt/activate', { method: 'POST', body: JSON.stringify({ modelId }) }),
  deleteSttModel: (modelId: string) =>
    apiFetch<SttStatus>(`/api/stt/models/${encodeURIComponent(modelId)}`, { method: 'DELETE' }),
  transcribeAudio: async (blob: Blob, mimeType: string) => {
    const res = await fetch('/api/stt/transcribe', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        'Content-Type': mimeType || 'audio/wav',
        'x-steward-mime': mimeType || 'audio/wav',
      },
      body: blob,
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(errBody.error || `HTTP ${res.status}`);
    }
    return res.json() as Promise<{ text: string; durationMs: number; modelId: string; modelName: string }>;
  },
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
      attachmentIds?: string[];
      captureScreenshot?: boolean;
    },
  ) =>
    apiFetch<IdeActionResult>(`/api/windows/${encodeURIComponent(id)}/ide-action`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  relayToWindow: (id: string, message: string, liveViewActive = false, attachmentIds?: string[]) =>
    apiFetch<{ delivered: boolean; screenshots?: { beforeUrl?: string; afterUrl?: string } }>(
      `/api/windows/${encodeURIComponent(id)}/relay`,
      {
        method: 'POST',
        body: JSON.stringify({
          message,
          liveViewActive,
          ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
        }),
      },
    ),
  uploadMedia: async (file: File): Promise<MediaAttachment> => {
    let width: number | undefined;
    let height: number | undefined;
    if (file.type.startsWith('image/') && !/heic|heif/i.test(file.type)) {
      try {
        const dims = await new Promise<{ w: number; h: number } | null>((resolve) => {
          const objUrl = URL.createObjectURL(file);
          const img = new Image();
          img.onload = () => {
            URL.revokeObjectURL(objUrl);
            resolve(img.naturalWidth > 0 && img.naturalHeight > 0 ? { w: img.naturalWidth, h: img.naturalHeight } : null);
          };
          img.onerror = () => {
            URL.revokeObjectURL(objUrl);
            resolve(null);
          };
          img.src = objUrl;
        });
        if (dims) {
          width = dims.w;
          height = dims.h;
        }
      } catch {
        // Ignore dimension probe failures
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': file.type || 'application/octet-stream',
      'X-Steward-Filename': encodeURIComponent(file.name || 'attachment'),
    };
    if (width) headers['X-Steward-Width'] = String(width);
    if (height) headers['X-Steward-Height'] = String(height);

    const res = await fetch('/api/media/upload', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers,
      body: file,
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(errBody.error || `Upload failed (HTTP ${res.status})`);
    }
    return res.json() as Promise<MediaAttachment>;
  },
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
    apiFetch<{ messages: ChatMessage[]; activeRun?: ChatRunState | null; queue?: QueuedChatItem[] }>(
      `/api/chat?channel=${encodeURIComponent(channel)}`,
    ),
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
      attachmentIds?: string[];
      recoveryAction?: 'continue' | 'retry';
      clientContext?: import('./types').ClientViewportContext;
    },
  ) =>
    apiFetch<
      | ChatMessage
      | {
          accepted: boolean;
          queued?: boolean;
          userMessage?: ChatMessage;
          queueItem?: QueuedChatItem;
          queue?: QueuedChatItem[];
        }
    >('/api/chat', {
      method: 'POST',
      body: JSON.stringify({ message, channel, liveViewActive, async: runAsync, ...(extra ?? {}) }),
    }),
  deleteQueuedChat: (id: string, channel = 'general') =>
    apiFetch<{ deleted: boolean; channel: string; queue: QueuedChatItem[] }>(
      `/api/chat/queue/${encodeURIComponent(id)}?channel=${encodeURIComponent(channel)}`,
      { method: 'DELETE' },
    ),
  sendQueuedChatNow: (id: string, channel = 'general') =>
    apiFetch<{
      action: 'steered' | 'started';
      channel: string;
      userMessage?: ChatMessage;
      queue: QueuedChatItem[];
    }>(`/api/chat/queue/${encodeURIComponent(id)}/send-now`, {
      method: 'POST',
      body: JSON.stringify({ channel }),
    }),
  cancelChat: (channel = 'general') =>
    apiFetch<{ cancelled: boolean; channel: string }>('/api/chat/cancel', {
      method: 'POST',
      body: JSON.stringify({ channel }),
    }),
  resetChat: (channel = 'general', clearHistory = false) =>
    apiFetch<{ ok: boolean; channel: string; hadSession: boolean; clearedMessages: number }>('/api/chat/reset', {
      method: 'POST',
      body: JSON.stringify({ channel, clearHistory }),
    }),
  compactChat: (channel = 'general') =>
    apiFetch<{ ok: boolean; channel: string; compacted: boolean; summary: string }>('/api/chat/compact', {
      method: 'POST',
      body: JSON.stringify({ channel }),
    }),
  getOverlays: () => apiFetch<{ overlays: OverlayAnnotation[] }>('/api/overlay'),
  clearOverlays: () =>
    apiFetch<{ ok: boolean; overlays: OverlayAnnotation[] }>('/api/overlay', {
      method: 'DELETE',
    }),
  updateLiveConfig: (live: Partial<LiveConfig>) =>
    apiFetch<{ live?: LiveConfig }>('/api/config', {
      method: 'PATCH',
      body: JSON.stringify({ live }),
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
  recheckPending: (body: PendingRecheckRequest = {}) =>
    apiFetch<PendingRecheckResult>('/api/pending/recheck', {
      method: 'POST',
      body: JSON.stringify(body),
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
  dismissTaskPrompt: (id: string, body: { pause?: boolean; reason?: string } = {}) =>
    apiFetch<AgentTask>(`/api/tasks/${encodeURIComponent(id)}/dismiss`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  recheckTask: (id: string) =>
    apiFetch<AgentTask>(`/api/tasks/${encodeURIComponent(id)}/recheck`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  deleteTask: (id: string) =>
    apiFetch<{ deleted: boolean }>(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  cleanupTasks: (body: { taskIds?: string[]; force?: boolean; refreshWindows?: boolean } = {}) =>
    apiFetch<{
      checkedAt: string;
      checkedCount: number;
      completed: AgentTask[];
      markedStale: AgentTask[];
      tasks: AgentTask[];
    }>('/api/tasks/cleanup', { method: 'POST', body: JSON.stringify(body) }),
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
