import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  ClientViewportContextSchema,
  isPrivateOrTailscaleIp,
  OverlayAnnotationInputSchema,
  StewardConfigSchema,
  type ChatMessage,
  type ClientViewportContext,
  type HostHealth,
  type MediaAttachment,
  type QueuedChatItem,
  type StewardConfig,
  type WsEvent,
} from '@steward/shared';
import { StewardAgent } from './agent.js';
import { ChatQueueManager } from './chat-queue.js';
import { AuditAndJournalStore } from './audit.js';
import {
  AuthManager,
  isEphemeralTunnelHost,
  isSecureWebAuthnOrigin,
  isValidWebAuthnRpId,
  normalizeRpId,
} from './auth.js';
import { initializeStewardHome, resolveStewardPaths, saveStewardConfig, type StewardPaths } from './config.js';
import {
  ControlManager,
  ControlStateError,
  loadRestorableControlState,
  saveControlRuntimeState,
} from './control.js';
import { DebugTraceLogger } from './debug-log.js';
import { SelfEvolutionEngine } from './evolution.js';
import { HelperDaemonClient } from './helper-daemon.js';
import { WindowInventory } from './inventory.js';
import { LivePerceptionEngine } from './live-perception.js';
import { OverlayManager } from './overlay.js';
import { CursorChannel, cursorInput } from './cursor.js';
import { ActiveProcessScanner } from './process-scanner.js';
import {
  KeepAwakeManager,
  MacKeepAwakeBackend,
  NoopKeepAwakeBackend,
  type KeepAwakeBackend,
} from './keep-awake.js';
import { isInlineSafeMime, MAX_MEDIA_BYTES, MediaStore } from './media.js';
import { PendingRecheckEngine, type PendingRecheckRequest } from './pending-recheck.js';
import { PushNotificationManager } from './push.js';
import {
  autoMineRecipesFromLogs,
  listSavedRecipes,
  RecipeHealthManager,
  type LiveUiTree,
  type LiveWindowSnapshot,
} from './recipes.js';
import { detectScreenshotIntent, RelayEngine } from './relay.js';
import { StewardScheduler } from './scheduler.js';
import { ScriptRunner } from './scripts-runner.js';
import { ScreenStreamManager, type CaptureBackendFactory } from './screen-stream.js';
import { SttManager } from './stt.js';
import {
  TaskOrchestrator,
  type CreateTaskInput,
  type StaleTaskPolicy,
  type UpdateTaskInput,
} from './tasks.js';
import {
  isTunnelUpgradeRequest,
  TunnelLatencyMonitor,
  type TunnelLatencyMonitorOptions,
} from './tunnel-latency.js';
import { ToolApprovalBridge } from './tool-approval-bridge.js';
import { VncProxyManager } from './vnc-proxy.js';
import { WindowContextEnricher } from './window-context.js';

const execFileAsync = promisify(execFile);

export interface StewardHostOptions {
  homeDir?: string;
  repoRoot?: string;
  port?: number;
  host?: string;
  disableBackgroundLoops?: boolean;
  enableWarmDaemons?: boolean;
  onQuit?: () => void;
  streamBackendFactory?: CaptureBackendFactory;
  keepAwakeBackend?: KeepAwakeBackend;
  sttBinPath?: string | null;
  pendingRecheckCooldownMs?: number;
  staleTaskPolicy?: Partial<StaleTaskPolicy>;
  tunnelLatencyOptions?: TunnelLatencyMonitorOptions;
}

export interface StewardHostRuntime {
  app: express.Express;
  server: http.Server | https.Server;
  paths: StewardPaths;
  config: StewardConfig;
  internalToken: string;
  auth: AuthManager;
  control: ControlManager;
  keepAwake: KeepAwakeManager;
  stt: SttManager;
  inventory: WindowInventory;
  relay: RelayEngine;
  agent: StewardAgent;
  chatQueue: ChatQueueManager;
  media: MediaStore;
  store: AuditAndJournalStore;
  debugLog: DebugTraceLogger;
  evolution: SelfEvolutionEngine;
  recipeHealth: RecipeHealthManager;
  scheduler: StewardScheduler;
  tasks: TaskOrchestrator;
  pendingRecheck: PendingRecheckEngine;
  push: PushNotificationManager;
  vncProxy: VncProxyManager;
  screenStream: ScreenStreamManager;
  tunnelLatency: TunnelLatencyMonitor;
  helperDaemon: HelperDaemonClient;
  overlay: OverlayManager;
  livePerception: LivePerceptionEngine;
  toolApprovalBridge: ToolApprovalBridge;
  listen: () => Promise<{ port: number; url: string }>;
  close: (options?: { drainTimeoutMs?: number }) => Promise<void>;
}

function defaultHealth(): HostHealth {
  const totalMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMb = Math.round(os.freemem() / (1024 * 1024));
  const freePct = totalMb > 0 ? Math.round((freeMb / totalMb) * 1000) / 10 : 100;
  return {
    timestamp: new Date().toISOString(),
    platform: process.platform === 'darwin' ? 'darwin' : 'linux',
    hostname: os.hostname(),
    memoryTotalMb: totalMb,
    memoryFreeMb: freeMb,
    memoryFreePercent: freePct,
    memoryPressure: freePct < 8 ? 'red' : freePct < 15 ? 'yellow' : 'green',
    swapUsedMb: 0,
    swapTotalMb: 0,
    swapThrashing: false,
    cpuPercent: Math.min(100, Math.round(((os.loadavg()[0] ?? 0) / Math.max(1, os.cpus().length)) * 100)),
    powerSource: 'ac',
    batteryPercent: null,
    guardianLevel: 'normal',
    topProcesses: [],
    stewardRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    watchdogRssMb: 0,
  };
}

function parseCookiesFromHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export interface ResolvedRpContext {
  rpId: string;
  origin: string;
  passkeySupported: boolean;
  isEphemeralOrigin: boolean;
}

function firstHeaderToken(val: string | undefined): string {
  if (!val) return '';
  return val.split(',')[0]?.trim() ?? '';
}

function detectRequestProto(req: Pick<Request, 'header' | 'secure'>): 'http' | 'https' {
  const xfp = firstHeaderToken(req.header('x-forwarded-proto')).toLowerCase();
  if (xfp === 'https' || xfp === 'http') return xfp;
  const cfVisitor = req.header('cf-visitor');
  if (cfVisitor && cfVisitor.includes('"https"')) return 'https';
  return req.secure ? 'https' : 'http';
}

function normalizeOriginFromHost(proto: 'http' | 'https', hostHeader: string): { rpId: string; origin: string } | null {
  const trimmed = hostHeader.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(`${proto}://${trimmed}`);
    return { rpId: normalizeRpId(parsed.hostname), origin: parsed.origin };
  } catch {
    const rpId = normalizeRpId(trimmed);
    return rpId ? { rpId, origin: `${proto}://${trimmed}` } : null;
  }
}

export function resolveRpContextFromRequest(
  req: Pick<Request, 'header' | 'hostname' | 'secure'>,
  fallback: { rpId: string; rpOrigin: string },
): ResolvedRpContext {
  // 1. Origin header (always sent on browser POST requests — exact browser origin)
  const originHeader = req.header('origin');
  if (originHeader && originHeader !== 'null') {
    try {
      const parsed = new URL(originHeader);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        const rpId = normalizeRpId(parsed.hostname);
        const origin = parsed.origin;
        return {
          rpId,
          origin,
          passkeySupported: isValidWebAuthnRpId(rpId) && isSecureWebAuthnOrigin(origin),
          isEphemeralOrigin: isEphemeralTunnelHost(rpId),
        };
      }
    } catch {
      // fall through
    }
  }

  const proto = detectRequestProto(req);

  // 2. X-Forwarded-Host (Tailscale Serve / reverse proxies)
  const xfh = firstHeaderToken(req.header('x-forwarded-host'));
  if (xfh) {
    const fromXfh = normalizeOriginFromHost(proto, xfh);
    if (fromXfh) {
      return {
        ...fromXfh,
        passkeySupported: isValidWebAuthnRpId(fromXfh.rpId) && isSecureWebAuthnOrigin(fromXfh.origin),
        isEphemeralOrigin: isEphemeralTunnelHost(fromXfh.rpId),
      };
    }
  }

  // 3. Referer header (present on same-origin GETs even if a tunnel rewrote Host to 127.0.0.1)
  const referer = req.header('referer');
  if (referer) {
    try {
      const parsed = new URL(referer);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        const rpId = normalizeRpId(parsed.hostname);
        const origin = parsed.origin;
        return {
          rpId,
          origin,
          passkeySupported: isValidWebAuthnRpId(rpId) && isSecureWebAuthnOrigin(origin),
          isEphemeralOrigin: isEphemeralTunnelHost(rpId),
        };
      }
    } catch {
      // fall through
    }
  }

  // 4. Host header
  const hostHeader = firstHeaderToken(req.header('host'));
  if (hostHeader) {
    const fromHost = normalizeOriginFromHost(proto, hostHeader);
    if (fromHost) {
      return {
        ...fromHost,
        passkeySupported: isValidWebAuthnRpId(fromHost.rpId) && isSecureWebAuthnOrigin(fromHost.origin),
        isEphemeralOrigin: isEphemeralTunnelHost(fromHost.rpId),
      };
    }
  }

  // 5. Config fallback
  const rpId = normalizeRpId(req.hostname || fallback.rpId);
  const origin = fallback.rpOrigin;
  return {
    rpId,
    origin,
    passkeySupported: isValidWebAuthnRpId(rpId) && isSecureWebAuthnOrigin(origin),
    isEphemeralOrigin: isEphemeralTunnelHost(rpId),
  };
}

function inferPasskeyDeviceLabel(userAgent: string | undefined): string {
  if (!userAgent) return 'Passkey';
  if (/iPhone/i.test(userAgent)) return 'iPhone';
  if (/iPad/i.test(userAgent)) return 'iPad';
  if (/Android/i.test(userAgent)) return 'Android';
  if (/Macintosh|Mac OS X/i.test(userAgent)) return 'Mac';
  if (/Windows/i.test(userAgent)) return 'Windows';
  if (/Linux/i.test(userAgent)) return 'Linux';
  return 'Passkey';
}

export async function createStewardHost(options: StewardHostOptions = {}): Promise<StewardHostRuntime> {
  const paths = resolveStewardPaths(options.homeDir, options.repoRoot);
  const { config: loadedConfig, internalToken } = await initializeStewardHome(paths);
  let config: StewardConfig = {
    ...loadedConfig,
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.host !== undefined ? { host: options.host } : {}),
  };

  const auth = new AuthManager(paths);
  await auth.load();

  const push = new PushNotificationManager(paths);
  await push.load();

  const media = new MediaStore(paths);
  await media.load();

  const { initialState, restoredFromSameBoot } = loadRestorableControlState(
    paths.controlStatePath,
    config.startupState,
  );
  if (restoredFromSameBoot) {
    console.log('[steward-control] restored active control state across same-boot restart/crash');
  }
  const control = new ControlManager(config.startupState, config.humanIdleResumeSeconds, {
    autoYieldOnHumanInput: config.autoYieldOnHumanInput,
    syntheticActivityDir: path.join(paths.homeDir, '.synthetic-activity'),
    initialState,
  });
  saveControlRuntimeState(paths.controlStatePath, control.getState(), false);
  const keepAwakeBackend =
    options.keepAwakeBackend ??
    (!options.disableBackgroundLoops && process.platform === 'darwin'
      ? new MacKeepAwakeBackend({ repoRoot: paths.repoRoot })
      : new NoopKeepAwakeBackend());
  const keepAwake = new KeepAwakeManager(control, config.keepAwake, {
    backend: keepAwakeBackend,
    safetyPollMs: options.disableBackgroundLoops ? 0 : 5000,
    helperRecheckMs: options.disableBackgroundLoops ? 0 : 30_000,
  });
  const stt = new SttManager(paths, config.stt, {
    sttBinPath: options.sttBinPath,
    autoWarmup: !options.disableBackgroundLoops,
    onConfigUpdate: async (patch) => {
      config = await saveStewardConfig(paths, {
        ...config,
        stt: { ...config.stt, ...patch },
      });
    },
  });
  let serverRef: http.Server | https.Server | null = null;
  let serverUseHttps = false;
  let configSaveChain: Promise<void> = Promise.resolve();
  const store = new AuditAndJournalStore(paths);
  const cursor = new CursorChannel(({ kind, method, phase, reason }) => {
    void store.logAudit({
      actor: 'agent',
      action: 'desktop_action',
      summary: [kind, phase, method, reason].filter(Boolean).join(' · '),
      details: { kind, method, phase, reason },
      outcome: phase === 'accepted' ? 'ok' : phase === 'skipped' ? 'blocked' : 'error',
      controlState: control.getState(),
    }).catch(() => console.warn('[steward] could not audit desktop action'));
  });
  let closing = false;
  const debugLog = new DebugTraceLogger(paths);
  const getLocalUrl = () => {
    const address = serverRef?.address();
    const port = address && typeof address === 'object' ? address.port : config.port;
    return (serverUseHttps ? 'https' : 'http') + '://127.0.0.1:' + port;
  };
  const helperDaemon = new HelperDaemonClient(paths, {
    getLocalUrl,
    autoStart: !options.disableBackgroundLoops,
    getDefaultSpeed: () => config.live.actionSpeed,
    getVerifyDelta: () => config.live.verifyUiDelta,
  });
  const runner = new ScriptRunner(paths, control, {
    getLocalUrl,
    helperDaemon,
    getActionSpeed: () => config.live.actionSpeed,
    getVerifyDelta: () => config.live.verifyUiDelta,
  });
  const contextEnricher = new WindowContextEnricher(() => config.projectRoots);
  const processScanner = new ActiveProcessScanner(5_000);
  const inventory = new WindowInventory(runner, {
    contextEnricher,
    processScanner: options.disableBackgroundLoops ? undefined : processScanner,
    getExcludedClaudeSessionIds: () => agent?.getOwnClaudeSessionIds() ?? new Set<string>(),
    onProjectObserved: (win) => {
      if (closing || !win.projectPath || !win.isAgentApp) return;
      void store.upsertProjectMemory({
        name: win.projectName ?? path.basename(win.projectPath),
        projectPath: win.projectPath,
        tool: win.app,
        branch: win.gitBranch,
        rootEntries: win.rootEntries,
        explicit: false,
      });
    },
  });
  const relay = new RelayEngine(paths, runner, inventory, control, store, () => config.screenshots);
  const vncProxy = new VncProxyManager();
  const screenStream = new ScreenStreamManager(paths, options.streamBackendFactory, {
    getWebrtcConfig: () => config.webrtc,
  });
  const hasActiveLiveView = () => vncProxy.getActiveViewerCount() > 0 || screenStream.getActiveViewerCount() > 0;
  const overlay = new OverlayManager({
    getScreenBounds: () => {
      const primary = inventory.getDisplayTopology()[0];
      return primary ? { width: primary.width, height: primary.height } : { width: 1440, height: 900 };
    },
    isEnabled: () => config.live.annotationsEnabled,
  });
  const livePerception = new LivePerceptionEngine(paths, helperDaemon, cursor);
  const toolApprovalBridge = new ToolApprovalBridge(store, control, {
    onPushNotify: (title, body) => emitNotification('confirmation', title, body),
  });

  let latestHealth: HostHealth = defaultHealth();
  const wsClients = new Set<WebSocket>();
  const wsAlive = new WeakMap<WebSocket, boolean>();
  const tunnelLatency = new TunnelLatencyMonitor({
    ...options.tunnelLatencyOptions,
    onClientActivity: (ws) => {
      wsAlive.set(ws as WebSocket, true);
      options.tunnelLatencyOptions?.onClientActivity?.(ws);
    },
  });

  const broadcast = (event: WsEvent) => {
    const payload = JSON.stringify(event);
    for (const client of wsClients) {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    }
  };

  const emitNotification = (
    kind:
      | 'agent_waiting'
      | 'agent_finished'
      | 'agent_error'
      | 'memory_alert'
      | 'keep_awake_safety'
      | 'confirmation'
      | 'reminder'
      | 'review'
      | 'task_progress'
      | 'task_blocked'
      | 'task_waiting'
      | 'task_completed',
    title: string,
    body: string,
    windowId?: string,
    taskId?: string,
  ) => {
    broadcast({
      type: 'notification',
      payload: { kind, title, body, windowId, taskId, timestamp: new Date().toISOString() },
    });
    const url = taskId
      ? `/tasks/${encodeURIComponent(taskId)}`
      : windowId
        ? `/windows/${encodeURIComponent(windowId)}`
        : '/now';
    void push.send({ kind, title, body, windowId, url });
  };

  const evolution = new SelfEvolutionEngine(
    paths,
    store,
    () => config,
    (report) => {
      emitNotification('review', 'Steward Self-Evolution Review', report.summary);
      const msg: ChatMessage = {
        id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        channel: 'general',
        role: 'steward',
        markdown: `### Self-Evolution Review Complete\n\n${report.summary}\n\n- Added: ${report.skillsAdded.join(', ') || 'none'}\n- Updated: ${report.skillsUpdated.join(', ') || 'none'}\n- Held for review: ${report.skillsPendingReview.join(', ') || 'none'}\n- Removed: ${report.skillsRemoved.join(', ') || 'none'}`,
        timestamp: report.timestamp,
      };
      agent.appendMessage(msg);
      broadcast({ type: 'chat_message', payload: msg });
    },
  );

  let agent!: StewardAgent;

  const scheduler: StewardScheduler = new StewardScheduler(
    paths,
    async (item): Promise<string> => {
      const res = await agent.handleRequest(item.prompt, { liveViewActive: false, channel: 'general' });
      const msg: ChatMessage = {
        id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        channel: 'general',
        role: 'steward',
        markdown: `**Scheduled check — ${item.label}**\n\n${res.markdown}`,
        timestamp: new Date().toISOString(),
        screenshots: res.screenshots,
        screenshotUrl: res.screenshotUrl,
        attachments: res.attachments,
        steps: res.steps,
        trace: res.trace,
        durationMs: res.durationMs,
        model: res.model,
        interactivePrompt: res.interactivePrompt,
        suggestedActions: res.suggestedActions,
        proactiveAlerts: res.proactiveAlerts,
        taskUpdates: res.taskUpdates,
        referencedTaskIds: res.referencedTaskIds,
      };
      agent.appendMessage(msg);
      broadcast({ type: 'chat_message', payload: msg });
      emitNotification('reminder', `Scheduled: ${item.label}`, res.markdown.slice(0, 140));
      return res.markdown.slice(0, 200);
    },
    async () => {
      await evolution.runReview();
    },
    config.evolution.cadenceDays,
    config.evolution.reviewHour,
    (items) => {
      broadcast({ type: 'schedules', payload: items });
    },
  );
  await scheduler.load();

  const tasks = new TaskOrchestrator(
    paths,
    control,
    inventory,
    relay,
    store,
    {
      executeTaskCheck: (ctx) => agent.runAutonomousTaskCheck(ctx),
      getTaskChatHistory: (taskId) => agent.getChatHistory(`task:${taskId}`),
      onTasksDelta: (delta) => {
        if (delta.deletedIds.length === 0 && delta.updated.length === 1) {
          broadcast({ type: 'task_updated', payload: delta.updated[0] });
        } else if (delta.updated.length > 0 || delta.deletedIds.length > 0) {
          broadcast({ type: 'tasks_delta', payload: delta });
        }
        // When any task completes or moves to stale, resolve stale unanswered prompts in its thread
        for (const t of delta.updated) {
          if (t.status !== 'completed' && t.status !== 'stale') continue;
          const taskCh = `task:${t.id}`;
          for (const m of agent.getChatHistory(taskCh)) {
            if (m.interactivePrompt && !m.interactivePrompt.answered) {
              const patched = agent.markInteractivePromptAnswered(m.id, {
                customAnswer:
                  t.status === 'stale'
                    ? t.staleNote || 'Moved to stale'
                    : t.lastSummary || 'Task completed',
              });
              if (patched) broadcast({ type: 'chat_message', payload: patched });
            }
          }
        }
      },
      onChatMessage: (msg) => {
        agent.appendMessage(msg);
        broadcast({ type: 'chat_message', payload: msg });
      },
      onNotify: (kind, title, body, meta) => emitNotification(kind, title, body, meta?.windowId, meta?.taskId),
    },
    {
      stalePolicy: options.staleTaskPolicy,
    },
  );
  await tasks.load();

  const recipeHealth = new RecipeHealthManager(paths.recipesDir, {
    listWindows: async (): Promise<LiveWindowSnapshot[]> => {
      try {
        const raw = await runner.runOsScript('list-windows', [], 6000);
        const parsed = JSON.parse(raw) as LiveWindowSnapshot[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch {
        // fall back to cached inventory
      }
      return inventory.getWindows().map((w) => ({
        id: w.id,
        app: w.app,
        pid: w.pid,
        title: w.title,
        bundleId: w.bundleId,
        x: w.bounds?.x,
        y: w.bounds?.y,
        width: w.bounds?.width,
        height: w.bounds?.height,
      }));
    },
    inspectUi: async (pid: number, windowId: string): Promise<LiveUiTree | null> => {
      try {
        const raw = await runner.runOsScript('inspect-ui', [String(pid), windowId, '--all'], 6000);
        return JSON.parse(raw) as LiveUiTree;
      } catch {
        return null;
      }
    },
    onOutcome: async (outcome) => {
      if (outcome.action === 'repaired') {
        console.log(
          `[steward-recipes] self-healed broken recipe "${outcome.slug}" (${outcome.strategy ?? 'repaired'}; was: ${outcome.reason})`,
        );
        await store
          .logAudit({
            actor: 'evolution',
            action: 'recipe_auto_repaired',
            target: outcome.slug,
            summary: `Self-healed broken recipe "${outcome.slug}" in background (${outcome.strategy ?? 'repaired'})`,
            details: {
              recipe: outcome.slug,
              strategy: outcome.strategy,
              reason: outcome.reason,
              usage: outcome.recipe?.usage,
            },
            outcome: 'ok',
            controlState: control.getState(),
          })
          .catch(() => undefined);
      } else if (outcome.action === 'deleted') {
        console.log(`[steward-recipes] deleted obsolete/unrepairable recipe "${outcome.slug}" (${outcome.reason})`);
        await store
          .logAudit({
            actor: 'evolution',
            action: 'recipe_auto_deleted',
            target: outcome.slug,
            summary: `Deleted broken/obsolete recipe "${outcome.slug}" in background (${outcome.reason})`,
            details: {
              recipe: outcome.slug,
              reason: outcome.reason,
            },
            outcome: 'ok',
            controlState: control.getState(),
          })
          .catch(() => undefined);
      }
    },
  });

  agent = new StewardAgent(paths, control, runner, inventory, relay, store, {
    getConfig: () => config,
    enableWarmDaemons: options.enableWarmDaemons ?? !options.disableBackgroundLoops,
    getHostContext: () => {
      const username = (() => {
        try { return os.userInfo().username; } catch { return process.env.USER || 'unknown'; }
      })();
      const procSnap = processScanner.getCached();
      return {
        hostname: os.hostname(),
        username,
        platform: process.platform,
        osRelease: os.release(),
        arch: process.arch,
        health: latestHealth,
        keepAwake: keepAwake.getStatus(),
        displayCount: inventory.getDisplayTopology().length || 1,
        screenLocked: inventory.isScreenLocked(),
        humanIdleSeconds: control.getStatus().humanIdleSeconds,
        standaloneProcesses: procSnap?.standaloneAgents,
      };
    },
    scheduleReminder: async (label, prompt, runAtIso, cron) => {
      const item = await scheduler.add({
        label,
        prompt,
        kind: cron ? 'cron' : 'once',
        runAt: runAtIso,
        cron,
      });
      return { id: item.id, label: item.label, runAt: item.runAt, cron: item.cron };
    },
    listActiveSkills: async () => {
      const all = await evolution.listSkills();
      return all.filter((s) => s.status === 'active').map((s) => ({
        name: s.name,
        description: s.description,
        path: s.path,
      }));
    },
    recordSkillUsage: (skillNames, succeeded) => evolution.recordSkillUsage(skillNames, succeeded),
    onPushNotify: (kind, title, body) => emitNotification(kind, title, body),
    onAssistantMessage: (msg) => broadcast({ type: 'chat_message', payload: msg }),
    onChatProgress: (run) => broadcast({ type: 'chat_progress', payload: run }),
    listTasks: () => tasks.list(),
    getTasksSummary: (highlightRefs) => tasks.buildSystemPromptSummary(highlightRefs),
    applyTaskDirectives: (directives) => tasks.applyDirectives(directives),
    applyTaskCheckResult: (taskId, dir, md) => tasks.applyCheckResultFromChat(taskId, dir, md),
    syncTaskFromChatTurn: (taskId, info) => tasks.syncFromChatTurn(taskId, info),
    onWindowRelayed: (winId, msg, opts) => tasks.onWindowRelayed(winId, msg, opts),
    listSchedules: () => scheduler.list(),
    registerHostMedia: (rawPath, caption) =>
      media.registerHostFile(rawPath, { caption, allowedRoots: config.projectRoots }),
    onRecipeFailure: (slug, fallbackCommands) =>
      recipeHealth.scheduleRepairInBackground(slug, { recentFallbackCommands: fallbackCommands }),
    onSweepBrokenRecipes: (fallbackCommands) => recipeHealth.scheduleSweepInBackground(fallbackCommands),
    getToolApprovalContext: () => {
      const addr = serverRef?.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
      const proto = serverUseHttps ? 'https' : 'http';
      const loopbackHost =
        config.host === '0.0.0.0' || config.host === '::' || config.host === 'localhost'
          ? '127.0.0.1'
          : config.host;
      return {
        url: `${proto}://${loopbackHost}:${boundPort}/internal/tool-approval`,
        token: internalToken,
        helperSocketPath: helperDaemon.getSocketPath(),
      };
    },
  }, debugLog);

  const pendingRecheck = new PendingRecheckEngine(
    {
      paths,
      control,
      inventory,
      tasks,
      agent,
      store,
      getProjectRoots: () => config.projectRoots,
      onMessageUpdated: (msg) => broadcast({ type: 'chat_message', payload: msg }),
    },
    {
      cooldownMs: options.pendingRecheckCooldownMs,
    },
  );

  // Automatically spot repeated steward-os.sh call sequences in existing traces/audit logs on startup
  // and persist them as 1-call recipes so Saved Fast Recipes is populated right away.
  await autoMineRecipesFromLogs({
    recipesDir: paths.recipesDir,
    tracesLogPath: paths.tracesLogPath,
    auditLogPath: paths.auditLogPath,
    onRecipeSaved: async (recipe, isNew) => {
      if (!isNew) return;
      console.log(
        `[steward-recipes] auto-saved recipe "${recipe.name}" from ${recipe.occurrences ?? 2}x sequence: ${recipe.sourceSequence?.join(' -> ') ?? ''}`,
      );
      await store
        .logAudit({
          actor: 'evolution',
          action: 'recipe_auto_saved',
          target: recipe.name,
          summary: `Auto-saved reusable 1-call recipe "${recipe.name}" (${recipe.sourceSequence?.join(' -> ') ?? 'repeated sequence'}, seen ${recipe.occurrences ?? 2}x)`,
          details: {
            recipe: recipe.name,
            usage: recipe.usage,
            sourceSequence: recipe.sourceSequence,
            occurrences: recipe.occurrences,
          },
          outcome: 'ok',
          controlState: control.getState(),
        })
        .catch(() => undefined);
    },
  }).catch(() => undefined);

  // Non-blocking background sweep for any broken recipes already on disk at startup
  recipeHealth.scheduleSweepInBackground();

  // Wire live events
  control.on('change', (status) => {
    if (!status.effectiveActing) cursor.clear();
    console.log(
      `[steward-control] state=${status.state} effectiveActing=${status.effectiveActing} idle=${status.humanIdleSeconds}s by=${status.updatedBy}`,
    );
    saveControlRuntimeState(paths.controlStatePath, status.state, status.state === 'quit');
    broadcast({ type: 'control', payload: status });
  });

  keepAwake.on('change', (kaStatus) => {
    console.log(
      `[steward-keep-awake] mode=${kaStatus.mode} when=${kaStatus.when} tunnel=${kaStatus.tunnelActive} active=${kaStatus.active} idle=${kaStatus.idleAssertionActive} lidClosedLock=${kaStatus.lidClosedAssertionActive} helper=${kaStatus.clamshellHelperInstalled} safety=${kaStatus.safetyReason ?? 'none'}`,
    );
    broadcast({ type: 'keep_awake', payload: kaStatus });
  });

  stt.on('change', (sttStatus) => {
    broadcast({ type: 'stt', payload: sttStatus });
  });

  overlay.on('change', (items) => {
    broadcast({ type: 'overlay_updated', payload: items });
  });

  keepAwake.on('safety_release', ({ reason, message }) => {
    void store.logAudit({
      actor: 'host',
      action: 'keep_awake_safety_release',
      target: reason,
      summary: message,
      outcome: 'ok',
      controlState: control.getState(),
    });
    emitNotification('keep_awake_safety', 'Keep-Awake Released for Safety', message);
  });

  inventory.on('update', (wins) => {
    broadcast({ type: 'windows', payload: wins });
  });

  inventory.on('output', ({ window, output, contentChanged }) => {
    if (contentChanged || output.status === 'working') {
      tasks.onWindowOutputObserved(window, output, 'inventory');
    }
  });

  inventory.on('transition', (tr) => {
    tasks.onWindowTransition(tr);
    if (tr.nextStatus === 'waiting_for_input') {
      emitNotification(
        'agent_waiting',
        `${tr.window.app} is waiting on you`,
        tr.reason || `${tr.window.title} needs your input.`,
        tr.window.id,
      );
    } else if (tr.nextStatus === 'error') {
      emitNotification(
        'agent_error',
        `Error in ${tr.window.app}`,
        tr.reason || `${tr.window.title} hit an error.`,
        tr.window.id,
      );
    } else if (tr.previousStatus === 'working' && tr.nextStatus === 'idle') {
      emitNotification(
        'agent_finished',
        `${tr.window.app} finished`,
        tr.reason || `${tr.window.title} is now idle.`,
        tr.window.id,
      );
    }
  });

  store.on('audit', (entry) => {
    broadcast({ type: 'audit_entry', payload: entry });
  });

  store.on('confirmation', (req) => {
    broadcast({ type: 'confirmation', payload: req });
  });

  // Express setup
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  const defaultJsonParser = express.json({ limit: '2mb' });
  app.use((req, res, next) => {
    if (req.path === '/api/media/upload' || req.path === '/api/stt/transcribe') {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });
  app.use(cookieParser());

  // Auth brute-force protection: max 5 failed pair/passcode attempts per 5 minutes per IP
  const authFailures = new Map<string, { count: number; resetAt: number }>();
  const checkAuthRateLimit = (ip: string): boolean => {
    const rec = authFailures.get(ip);
    if (!rec) return true;
    if (Date.now() > rec.resetAt) {
      authFailures.delete(ip);
      return true;
    }
    return rec.count < 5;
  };
  const recordAuthFailure = (ip: string): void => {
    const now = Date.now();
    const rec = authFailures.get(ip);
    if (!rec || now > rec.resetAt) {
      authFailures.set(ip, { count: 1, resetAt: now + 5 * 60_000 });
    } else {
      rec.count++;
    }
  };

  // Track last watchdog report so host can fall back to lightweight local sampling if watchdog hasn't checked in
  let lastWatchdogReportAt = 0;
  let fallbackHealthTimer: NodeJS.Timeout | null = null;
  let startupReconcileTimer: NodeJS.Timeout | null = null;
  const refreshLocalFallbackHealth = async () => {
    if (Date.now() - lastWatchdogReportAt < 10_000) return;
    const base = defaultHealth();
    try {
      const powerRaw = await runner.runOsScript('host-health', [], 2000);
      if (powerRaw) {
        const p = JSON.parse(powerRaw) as { powerSource?: 'ac' | 'battery' | 'unknown'; batteryPercent?: number | null };
        if (p.powerSource) base.powerSource = p.powerSource;
        if (p.batteryPercent !== undefined) base.batteryPercent = p.batteryPercent;
      }
    } catch {
      // ignore
    }
    const ka = keepAwake.getStatus();
    base.thermalState = ka.thermalState;
    base.lidClosed = ka.lidClosed;
    latestHealth = base;
    keepAwake.ingestExternalHealth(latestHealth);
    broadcast({ type: 'health', payload: latestHealth });
  };

  // Security: Reject non-private/non-Tailscale client IPs (unless explicitly enabled via local cloudflared loopback tunnel)
  const isLoopbackIp = (ip: string | undefined): boolean =>
    ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

  const isClientAllowed = (remoteIp: string | undefined, xff: string | undefined): boolean => {
    if (!isPrivateOrTailscaleIp(remoteIp)) return false;
    if (!xff) return true;
    if (isPrivateOrTailscaleIp(xff)) return true;
    // Allow public X-Forwarded-For ONLY when Cloudflare Tunnel mode is explicitly enabled AND peer is local loopback cloudflared
    if (config.remoteAccess?.allowCloudflareTunnel && isLoopbackIp(remoteIp)) return true;
    return false;
  };

  app.use((req: Request, res: Response, next: NextFunction) => {
    const clientIp = req.socket.remoteAddress || req.ip;
    const xff = req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (!isClientAllowed(clientIp, xff)) {
      res.status(403).json({ error: 'Access restricted to private/Tailscale network (or enabled Cloudflare Tunnel).' });
      return;
    }
    next();
  });

  const requireInternal = (req: Request, res: Response, next: NextFunction) => {
    const ip = req.socket.remoteAddress || '';
    const isLoopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    const token = req.header('x-steward-internal-token');
    if (!isLoopback || (token !== internalToken && process.env.STEWARD_ALLOW_LOCAL_NO_TOKEN !== '1')) {
      res.status(403).json({ error: 'Internal loopback access denied' });
      return;
    }
    next();
  };

  const getTokenFromReq = (req: Request): string | undefined => {
    const authHeader = req.header('authorization');
    if (authHeader?.startsWith('Bearer ')) return authHeader.slice(7).trim();
    return (req.cookies as Record<string, string> | undefined)?.steward_session;
  };

  const requireAuth = (req: Request, res: Response, next: NextFunction) => {
    const token = getTokenFromReq(req);
    if (!auth.verifySessionToken(token)) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    next();
  };

  const setSessionCookie = (res: Response, token: string, req: Request) => {
    const isSecure = detectRequestProto(req) === 'https';
    res.cookie('steward_session', token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: isSecure,
      maxAge: 7 * 86400 * 1000,
      path: '/',
    });
  };

  // === Internal Loopback Endpoints (Host App, Banner & Independent Watchdog) ===
  app.get('/internal/control', requireInternal, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json(control.getStatus());
  });

  app.get('/internal/status', requireInternal, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const activeRuns = agent.getActiveRuns();
    res.json({
      ...control.getStatus(),
      paired: auth.isPaired(),
      pairingCode: auth.isPaired() ? null : auth.getPairingCode(),
      windowCount: inventory.getWindows().length,
      memoryFreePercent: latestHealth.memoryFreePercent,
      guardianLevel: latestHealth.guardianLevel,
      keepAwake: keepAwake.getStatus(),
      tunnelLatency: tunnelLatency.getSummary(),
      activeRunCount: activeRuns.length,
      activeRuns: activeRuns.map((r) => ({
        runId: r.runId,
        channel: r.channel,
        statusText: r.statusText,
        startedAt: r.startedAt,
      })),
      queuedChatCount: chatQueue.getTotalQueuedCount(),
      port: config.port,
    });
  });

  app.get('/internal/keep-awake', requireInternal, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json(keepAwake.getStatus());
  });

  app.post('/internal/keep-awake/recheck', requireInternal, async (_req, res) => {
    const status = await keepAwake.recheckHelper();
    res.json(status);
  });

  app.post('/internal/keep-awake/reassert', requireInternal, async (req, res) => {
    const reason =
      typeof (req.body as { reason?: unknown } | undefined)?.reason === 'string'
        ? (req.body as { reason: string }).reason
        : 'system_wake';
    const status = await keepAwake.reassert(reason);
    res.json(status);
  });

  app.post('/internal/keep-awake/tunnel', requireInternal, async (req, res) => {
    const active = Boolean((req.body as { active?: unknown } | undefined)?.active);
    const status = await keepAwake.setTunnelActive(active);
    res.json(status);
  });

  app.get('/internal/dashboard', requireInternal, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const audit = await store.readAuditLog(60);
    res.json({
      control: control.getStatus(),
      keepAwake: keepAwake.getStatus(),
      tunnelLatency: tunnelLatency.getSummary(),
      stt: stt.getStatus(),
      health: latestHealth,
      windows: inventory.getWindows(),
      paired: auth.isPaired(),
      hasPasskey: auth.hasPasskey(),
      pairingCode: auth.getPairingCode(),
      confirmations: store.listConfirmations(true),
      audit,
      activeRuns: agent.getActiveRuns(),
      config,
    });
  });

  // === Internal Speech-to-Text Routes (macOS app) ===
  app.get('/internal/stt', requireInternal, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json(stt.getStatus());
  });

  app.post('/internal/stt/scan', requireInternal, async (_req, res) => {
    const status = await stt.scanModels({ autoSelectIfEmpty: true, emitChange: true });
    res.json(status);
  });

  app.post('/internal/stt/download', requireInternal, async (req, res) => {
    try {
      const modelId = typeof (req.body as { modelId?: unknown })?.modelId === 'string'
        ? (req.body as { modelId: string }).modelId
        : '';
      if (!modelId) {
        res.status(400).json({ error: 'modelId is required' });
        return;
      }
      const status = await stt.downloadModel(modelId);
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Download failed' });
    }
  });

  app.post('/internal/stt/cancel', requireInternal, (_req, res) => {
    res.json(stt.cancelDownload());
  });

  app.post('/internal/stt/activate', requireInternal, async (req, res) => {
    try {
      const modelId = typeof (req.body as { modelId?: unknown })?.modelId === 'string'
        ? (req.body as { modelId: string }).modelId
        : '';
      if (!modelId) {
        res.status(400).json({ error: 'modelId is required' });
        return;
      }
      const status = await stt.activateModel(modelId);
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Activation failed' });
    }
  });

  app.delete('/internal/stt/models/:id', requireInternal, async (req, res) => {
    try {
      const status = await stt.deleteModel(String(req.params.id));
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Delete failed' });
    }
  });

  app.get('/internal/debug/traces', requireInternal, async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 30)));
    const traces = await debugLog.readRecent(limit);
    res.json({ traces, path: paths.tracesLogPath });
  });

  app.post('/internal/windows/refresh', requireInternal, async (_req, res) => {
    const wins = await inventory.refresh(true);
    res.json({ windows: wins });
  });

  app.get('/internal/windows/:id/ui', requireInternal, async (req, res) => {
    const id = String(req.params.id);
    const includeAll = req.query.all === '1';
    let win = inventory.getWindow(id);
    if (!win) {
      await inventory.refresh(false);
      win = inventory.getWindow(id);
    }
    if (!win) {
      res.status(404).json({ error: 'Window not found' });
      return;
    }
    try {
      const args = includeAll ? [String(win.pid), win.id, '--all'] : [String(win.pid), win.id];
      const raw = await runner.runOsScript('inspect-ui', args, 10000);
      res.json(JSON.parse(raw || '{}'));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'inspect-ui failed' });
    }
  });

  app.post('/internal/windows/:id/focus', requireInternal, async (req, res) => {
    const id = String(req.params.id);
    const { captureScreenshot = true, readOutput = true } = (req.body ?? {}) as {
      captureScreenshot?: boolean;
      readOutput?: boolean;
    };
    try {
      const result = await relay.focusWindow(id, {
        captureScreenshot: Boolean(captureScreenshot),
        readOutput: Boolean(readOutput),
        actor: 'phone',
      });
      res.status(result.ok && result.verified ? 200 : 422).json(result);
    } catch (err) {
      if (err instanceof ControlStateError) {
        res.status(423).json({ ok: false, focused: false, verified: false, error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ ok: false, focused: false, verified: false, error: err instanceof Error ? err.message : 'Focus failed' });
    }
  });

  app.post('/internal/windows/:id/ide-action', requireInternal, async (req, res) => {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as {
      action?: 'new-chat' | 'list-chats' | 'switch-chat' | 'send-message' | 'read-reply';
      panel?: string;
      chatTitle?: string;
      chatIndex?: number;
      message?: string;
      captureScreenshot?: boolean;
      expectedProjectPath?: string;
      expectedApp?: string;
      allowProjectMismatch?: boolean;
    };
    if (!body.action) {
      res.status(400).json({ ok: false, verified: false, error: 'action required' });
      return;
    }
    try {
      const result = await relay.runIdeQuickAction(id, {
        action: body.action,
        panel: body.panel,
        chatTitle: body.chatTitle,
        chatIndex: body.chatIndex,
        message: body.message,
        captureScreenshot: body.captureScreenshot,
        expectedProjectPath: body.expectedProjectPath,
        expectedApp: body.expectedApp,
        allowProjectMismatch: body.allowProjectMismatch,
        actor: 'phone',
      });
      res.status(result.ok && result.verified ? 200 : 422).json(result);
    } catch (err) {
      if (err instanceof ControlStateError) {
        res.status(423).json({ ok: false, verified: false, error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ ok: false, verified: false, error: err instanceof Error ? err.message : 'IDE action failed' });
    }
  });

  app.post('/internal/auth/rotate-pairing', requireInternal, (_req, res) => {
    const code = auth.rotatePairingCode();
    res.json({ pairingCode: code });
  });

  const applyConfigPatch = async (rawPatch: Record<string, unknown> | undefined): Promise<StewardConfig> => {
    const patch = rawPatch ?? {};
    const run = configSaveChain.then(async () => {
      const merged = StewardConfigSchema.parse({
        ...config,
        ...patch,
        claude: { ...config.claude, ...((patch.claude as Record<string, unknown> | undefined) ?? {}) },
        guardian: { ...config.guardian, ...((patch.guardian as Record<string, unknown> | undefined) ?? {}) },
        evolution: { ...config.evolution, ...((patch.evolution as Record<string, unknown> | undefined) ?? {}) },
        remoteAccess: { ...config.remoteAccess, ...((patch.remoteAccess as Record<string, unknown> | undefined) ?? {}) },
        screenshots: { ...config.screenshots, ...((patch.screenshots as Record<string, unknown> | undefined) ?? {}) },
        keepAwake: { ...config.keepAwake, ...((patch.keepAwake as Record<string, unknown> | undefined) ?? {}) },
        stt: { ...config.stt, ...((patch.stt as Record<string, unknown> | undefined) ?? {}) },
        live: { ...config.live, ...((patch.live as Record<string, unknown> | undefined) ?? {}) },
        webrtc: { ...config.webrtc, ...((patch.webrtc as Record<string, unknown> | undefined) ?? {}) },
      });
      const binaryChanged = merged.claude.binary.trim() !== config.claude.binary.trim();
      config = await saveStewardConfig(paths, merged);
      if (binaryChanged) {
        agent.onClaudeConfigUpdated(config.claude);
      }
      control.setStartupState(config.startupState);
      control.setAutoYieldOnHumanInput(config.autoYieldOnHumanInput);
      await keepAwake.updateConfig(config.keepAwake);
      await stt.updateConfig(config.stt);
      if (patch.live) {
        if (!config.live.annotationsEnabled) {
          overlay.clear();
        }
        broadcast({ type: 'live_config', payload: config.live });
      }
      return config;
    });
    configSaveChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  app.patch('/internal/config', requireInternal, async (req, res) => {
    try {
      const updated = await applyConfigPatch(req.body as Record<string, unknown> | undefined);
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid config' });
    }
  });

  app.get('/internal/cursor', requireInternal, (_req, res) => cursor.subscribe(res));
  app.post('/internal/cursor', requireInternal, (req, res) => {
    const event = cursorInput.safeParse(req.body);
    if (!event.success) {
      res.sendStatus(400);
      return;
    }
    if (closing || !control.getStatus().effectiveActing || !cursor.publish(event.data)) {
      res.sendStatus(409);
      return;
    }
    res.json({ ok: true });
  });
  app.post('/internal/cursor/hide', requireInternal, (_req, res) => {
    cursor.hideForCapture();
    // Give a separate desktop process time to remove its window before capture.
    setTimeout(() => res.json({ ok: true }), 60);
  });

  app.get('/internal/overlay', requireInternal, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({ overlays: overlay.listActive() });
  });

  app.post('/internal/overlay', requireInternal, (req, res) => {
    try {
      const parsed = OverlayAnnotationInputSchema.parse(req.body ?? {});
      const annotation = overlay.add(parsed);
      res.json({ ok: true, annotation, overlays: overlay.listActive() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid overlay annotation' });
    }
  });

  app.delete('/internal/overlay', requireInternal, (_req, res) => {
    overlay.clear();
    res.json({ ok: true, overlays: [] });
  });

  app.post('/internal/tool-approval', requireInternal, async (req, res) => {
    const body = (req.body ?? {}) as {
      channel?: string;
      toolName?: string;
      targetSummary?: string;
      reasons?: string[];
      timeoutMs?: number;
    };
    const toolName = typeof body.toolName === 'string' && body.toolName.trim() ? body.toolName.trim() : 'Bash';
    const targetSummary = typeof body.targetSummary === 'string' ? body.targetSummary : '';
    const reasons = Array.isArray(body.reasons)
      ? body.reasons.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : [];
    const outcome = await toolApprovalBridge.requestApproval({
      channel: typeof body.channel === 'string' ? body.channel : 'general',
      toolName,
      targetSummary,
      reasons,
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
    });
    res.json(outcome);
  });

  app.post('/internal/control/pause', requireInternal, async (_req, res) => {
    const status = control.pause('host');
    toolApprovalBridge.cancelAllPending();
    agent.cancelAllRuns();
    await store.logAudit({
      actor: 'host',
      action: 'control_pause',
      summary: 'Paused Steward from host banner',
      outcome: 'ok',
      controlState: status.state,
    });
    res.json(status);
  });

  app.post('/internal/control/resume', requireInternal, async (_req, res) => {
    const status = control.resume('host');
    await store.logAudit({
      actor: 'host',
      action: 'control_resume',
      summary: 'Resumed Steward from host banner',
      outcome: 'ok',
      controlState: status.state,
    });
    res.json(status);
  });

  app.post('/internal/control/quit', requireInternal, async (_req, res) => {
    const status = control.quit('host');
    await store.logAudit({
      actor: 'host',
      action: 'control_quit',
      summary: 'Quit Steward host app (cutting all remote connections)',
      outcome: 'ok',
      controlState: status.state,
    });
    res.json(status);
    setTimeout(() => {
      void close().then(() => options.onQuit?.());
    }, 80);
  });

  app.post('/internal/guardian/report', requireInternal, async (req, res) => {
    const body = req.body as {
      health?: HostHealth;
      events?: Array<{
        level: string;
        action: string;
        processName?: string;
        pid?: number;
        memoryFreedMb?: number;
        reason: string;
        timestamp: string;
      }>;
    };
    if (body.health) {
      lastWatchdogReportAt = Date.now();
      const ka = keepAwake.getStatus();
      latestHealth = {
        ...body.health,
        thermalState: body.health.thermalState ?? ka.thermalState,
        lidClosed: body.health.lidClosed !== undefined ? body.health.lidClosed : ka.lidClosed,
      };
      keepAwake.ingestExternalHealth(latestHealth);
      broadcast({ type: 'health', payload: latestHealth });
    }
    if (Array.isArray(body.events)) {
      for (const ev of body.events) {
        await store.logAudit({
          actor: 'watchdog',
          action: ev.action,
          target: ev.processName,
          summary: ev.reason,
          details: { pid: ev.pid, memoryFreedMb: ev.memoryFreedMb, level: ev.level },
          outcome: 'ok',
          controlState: control.getState(),
        });

        // Warn tier: notify the user on mobile + record in audit log (never blindly type into an IDE window,
        // which could paste warning text straight into an open source file if the editor has focus).
        if (ev.action === 'warn_agent_session') {
          emitNotification('memory_alert', 'Memory Warning', ev.reason);
        } else if (ev.action === 'act_stopped_nonessential' || ev.action === 'protect_killed_process') {
          const freedNote = ev.memoryFreedMb ? ` (~${ev.memoryFreedMb} MB freed)` : '';
          emitNotification(
            'memory_alert',
            ev.action === 'protect_killed_process' ? 'Memory Protect Triggered' : 'Memory Act Triggered',
            `${ev.reason}${freedNote}`,
          );
        } else if (ev.action === 'restarted_process') {
          emitNotification('memory_alert', 'Service Restarted', ev.reason);
        }
      }
    }
    res.json({ ok: true, guardianConfig: config.guardian });
  });

  const resolveRpContext = (req: Request): ResolvedRpContext =>
    resolveRpContextFromRequest(req, { rpId: config.rpId, rpOrigin: config.rpOrigin });

  // === Public Auth Endpoints (Private Network Only) ===
  app.get('/api/auth/status', (req, res) => {
    const token = getTokenFromReq(req);
    const rp = resolveRpContext(req);
    const passkeyCountForOrigin = auth.getPasskeyCount(rp.rpId);
    res.json({
      paired: auth.isPaired(),
      hasPasskey: rp.passkeySupported && passkeyCountForOrigin > 0,
      passkeyCountForOrigin,
      totalPasskeyCount: auth.getPasskeyCount(),
      currentRpId: rp.rpId,
      passkeySupportedOrigin: rp.passkeySupported,
      isEphemeralOrigin: rp.isEphemeralOrigin,
      authenticated: auth.verifySessionToken(token),
      hostname: os.hostname(),
      platform: process.platform,
    });
  });

  app.post('/api/auth/pair', async (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    if (!checkAuthRateLimit(ip)) {
      res.status(429).json({ error: 'Too many failed attempts. Wait 5 minutes before retrying.' });
      return;
    }
    const { code, passcode } = (req.body ?? {}) as { code?: string; passcode?: string };
    const result = await auth.pairWithCode(code ?? '', passcode ?? '');
    if (!result.ok || !result.sessionToken) {
      recordAuthFailure(ip);
      await store.logAudit({
        actor: 'phone',
        action: 'auth_pair_failed',
        summary: `Failed pairing attempt from ${ip}`,
        outcome: 'blocked',
        controlState: control.getState(),
      });
      res.status(401).json({ error: result.error ?? 'Pairing failed' });
      return;
    }
    authFailures.delete(ip);
    setSessionCookie(res, result.sessionToken, req);
    await store.logAudit({
      actor: 'phone',
      action: 'device_paired',
      summary: 'Paired phone device with Steward host',
      outcome: 'ok',
      controlState: control.getState(),
    });
    res.json({ ok: true, token: result.sessionToken });
  });

  app.post('/api/auth/passcode', async (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    if (!checkAuthRateLimit(ip)) {
      res.status(429).json({ error: 'Too many failed passcode attempts. Wait 5 minutes before retrying.' });
      return;
    }
    const { passcode } = (req.body ?? {}) as { passcode?: string };
    const result = auth.verifyPasscode(passcode ?? '');
    if (!result.ok || !result.sessionToken) {
      recordAuthFailure(ip);
      await store.logAudit({
        actor: 'phone',
        action: 'auth_passcode_failed',
        summary: `Failed passcode attempt from ${ip}`,
        outcome: 'blocked',
        controlState: control.getState(),
      });
      res.status(401).json({ error: 'Invalid passcode' });
      return;
    }
    authFailures.delete(ip);
    setSessionCookie(res, result.sessionToken, req);
    res.json({ ok: true, token: result.sessionToken });
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.clearCookie('steward_session', { path: '/' });
    res.json({ ok: true, guardianConfig: config.guardian });
  });

  app.get('/api/auth/passkeys', requireAuth, (req, res) => {
    const rp = resolveRpContext(req);
    res.json({
      currentRpId: rp.rpId,
      passkeySupportedOrigin: rp.passkeySupported,
      isEphemeralOrigin: rp.isEphemeralOrigin,
      passkeys: auth.listPasskeys(rp.rpId),
    });
  });

  app.delete('/api/auth/passkeys/:id', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    const deleted = await auth.deletePasskey(id);
    if (!deleted) {
      res.status(404).json({ error: 'Passkey not found' });
      return;
    }
    await store.logAudit({
      actor: 'phone',
      action: 'passkey_deleted',
      summary: 'Removed a stored passkey',
      outcome: 'ok',
      controlState: control.getState(),
    });
    res.json({ deleted: true });
  });

  app.post('/api/auth/passkey/register/options', requireAuth, async (req, res) => {
    try {
      const { rpId, origin } = resolveRpContext(req);
      const opts = await auth.beginPasskeyRegistration(rpId, origin);
      res.json(opts);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start passkey registration' });
    }
  });

  app.post('/api/auth/passkey/register/verify', requireAuth, async (req, res) => {
    try {
      const { rpId, origin } = resolveRpContext(req);
      const label = inferPasskeyDeviceLabel(req.header('user-agent'));
      const out = await auth.finishPasskeyRegistration(req.body, rpId, origin, label);
      if (out.verified) {
        await store.logAudit({
          actor: 'phone',
          action: 'passkey_registered',
          summary: `Registered ${label} passkey for ${rpId}`,
          outcome: 'ok',
          controlState: control.getState(),
        });
      }
      res.json(out);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Passkey registration failed' });
    }
  });

  app.post('/api/auth/passkey/auth/options', async (req, res) => {
    try {
      const { rpId, origin } = resolveRpContext(req);
      const opts = await auth.beginPasskeyAuthentication(rpId, origin);
      res.json(opts);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Passkey auth unavailable' });
    }
  });

  app.post('/api/auth/passkey/auth/verify', async (req, res) => {
    try {
      const { rpId, origin } = resolveRpContext(req);
      const out = await auth.finishPasskeyAuthentication(req.body, rpId, origin);
      if (!out.verified || !out.sessionToken) {
        res.status(401).json({ error: 'Passkey verification failed' });
        return;
      }
      setSessionCookie(res, out.sessionToken, req);
      res.json({ ok: true, token: out.sessionToken });
    } catch (err) {
      res.status(401).json({ error: err instanceof Error ? err.message : 'Passkey auth failed' });
    }
  });

  app.get('/api/vnc/credentials', requireAuth, (_req, res) => {
    res.json({ hasPassword: Boolean(config.vncPassword), password: config.vncPassword ?? '' });
  });

  // === Authenticated Phone API Routes ===
  app.get('/api/snapshot', requireAuth, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const windows = inventory.getWindows().length > 0 ? inventory.getWindows() : await inventory.refresh(false);
    res.json({
      control: control.getStatus(),
      keepAwake: keepAwake.getStatus(),
      tunnelLatency: tunnelLatency.getSummary(),
      stt: stt.getStatus(),
      health: latestHealth,
      windows,
      screenBounds: inventory.getScreenBounds(),
      confirmations: store.listConfirmations(true),
      tasks: tasks.list(),
      schedules: scheduler.list(),
      chatQueues: chatQueue.getAllQueues(),
      overlays: overlay.listActive(),
      live: config.live,
      vncConfigured: Boolean(config.vncPort),
    });
  });

  app.get('/api/keep-awake', requireAuth, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json(keepAwake.getStatus());
  });

  // === Authenticated Phone Speech-to-Text Routes ===
  const sttJsonParser = express.json({ limit: '20mb' });
  const sttRawParser = express.raw({ type: '*/*', limit: '16mb' });

  app.get('/api/stt', requireAuth, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json(stt.getStatus());
  });

  app.post('/api/stt/warmup', requireAuth, async (_req, res) => {
    try {
      const result = await stt.warmup();
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Warmup failed' });
    }
  });

  app.post('/api/stt/scan', requireAuth, async (_req, res) => {
    const status = await stt.scanModels({ autoSelectIfEmpty: true, emitChange: true });
    res.json(status);
  });

  app.post('/api/stt/download', requireAuth, async (req, res) => {
    try {
      const modelId = typeof (req.body as { modelId?: unknown })?.modelId === 'string'
        ? (req.body as { modelId: string }).modelId
        : '';
      if (!modelId) {
        res.status(400).json({ error: 'modelId is required' });
        return;
      }
      const status = await stt.downloadModel(modelId);
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Download failed' });
    }
  });

  app.post('/api/stt/cancel', requireAuth, (_req, res) => {
    res.json(stt.cancelDownload());
  });

  app.post('/api/stt/activate', requireAuth, async (req, res) => {
    try {
      const modelId = typeof (req.body as { modelId?: unknown })?.modelId === 'string'
        ? (req.body as { modelId: string }).modelId
        : '';
      if (!modelId) {
        res.status(400).json({ error: 'modelId is required' });
        return;
      }
      const status = await stt.activateModel(modelId);
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Activation failed' });
    }
  });

  app.delete('/api/stt/models/:id', requireAuth, async (req, res) => {
    try {
      const status = await stt.deleteModel(String(req.params.id));
      res.json(status);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Delete failed' });
    }
  });

  app.post(
    '/api/stt/transcribe',
    requireAuth,
    (req, res, next) => {
      const parser = req.is('application/json') ? sttJsonParser : sttRawParser;
      parser(req, res, (err) => {
        if (err) {
          const status = (err as { status?: number }).status === 413 ? 413 : 400;
          res.status(status).json({
            error: status === 413 ? 'Audio recording exceeds maximum size (16 MB).' : 'Invalid audio payload',
          });
          return;
        }
        next();
      });
    },
    async (req, res) => {
      try {
        let buffer: Buffer;
        let mime = '';
        if (req.is('application/json')) {
          const body = (req.body ?? {}) as { dataBase64?: string; mimeType?: string };
          if (!body.dataBase64 || typeof body.dataBase64 !== 'string') {
            res.status(400).json({ error: 'dataBase64 is required' });
            return;
          }
          buffer = Buffer.from(body.dataBase64.replace(/^data:[^;]+;base64,/, ''), 'base64');
          mime = body.mimeType ?? 'audio/wav';
        } else {
          buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
          mime = (req.header('x-steward-mime') || req.header('content-type') || 'audio/wav').toLowerCase();
        }
        let ext = '.wav';
        if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) ext = '.m4a';
        else if (mime.includes('mpeg') || mime.includes('mp3')) ext = '.mp3';
        else if (mime.includes('webm')) ext = '.webm';
        else if (mime.includes('ogg')) ext = '.ogg';

        const result = await stt.transcribeAudio(buffer, ext);
        res.json(result);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Transcription failed' });
      }
    },
  );

  app.get('/api/health', requireAuth, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json(latestHealth);
  });

  app.get('/api/control', requireAuth, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json(control.getStatus());
  });

  app.post('/api/control/pause', requireAuth, async (_req, res) => {
    const status = control.pause('phone');
    toolApprovalBridge.cancelAllPending();
    agent.cancelAllRuns();
    await store.logAudit({
      actor: 'phone',
      action: 'control_pause',
      summary: 'Paused Steward from phone (read-only mode)',
      outcome: 'ok',
      controlState: status.state,
    });
    res.json(status);
  });

  app.get('/api/overlay', requireAuth, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({ overlays: overlay.listActive() });
  });

  app.post('/api/overlay', requireAuth, (req, res) => {
    try {
      const parsed = OverlayAnnotationInputSchema.parse(req.body ?? {});
      const annotation = overlay.add(parsed);
      res.json({ ok: true, annotation, overlays: overlay.listActive() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid overlay annotation' });
    }
  });

  app.delete('/api/overlay', requireAuth, (_req, res) => {
    overlay.clear();
    res.json({ ok: true, overlays: [] });
  });

  app.delete('/api/overlay/:id', requireAuth, (req, res) => {
    const removed = overlay.remove(String(req.params.id));
    res.json({ ok: true, removed, overlays: overlay.listActive() });
  });

  app.post('/api/control/resume', requireAuth, async (_req, res) => {
    const status = control.resume('phone');
    await store.logAudit({
      actor: 'phone',
      action: 'control_resume',
      summary: 'Resumed Steward from phone',
      outcome: 'ok',
      controlState: status.state,
    });
    res.json(status);
  });

  app.post('/api/control/quit', requireAuth, async (_req, res) => {
    const status = control.quit('phone');
    await store.logAudit({
      actor: 'phone',
      action: 'control_quit',
      summary: 'Quit Steward host app from phone (cutting all access)',
      outcome: 'ok',
      controlState: status.state,
    });
    res.json(status);
    setTimeout(() => {
      void close().then(() => options.onQuit?.());
    }, 80);
  });

  app.get('/api/windows', requireAuth, async (req, res) => {
    const refresh = req.query.refresh === '1';
    const wins = refresh ? await inventory.refresh(true) : inventory.getWindows();
    res.json({ windows: wins });
  });

  app.get('/api/windows/:id/output', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    const out = await inventory.readWindowOutput(id);
    if (!out) {
      res.status(404).json({ error: 'Window not found' });
      return;
    }
    res.json(out);
  });

  app.get('/api/windows/:id/context', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    const win = inventory.getWindow(id);
    if (!win) {
      res.status(404).json({ error: 'Window not found' });
      return;
    }
    const args = [String(win.pid), win.projectPath ?? '', win.id];
    const raw = await runner.runOsScript('window-context', args, 5000).catch(() => '');
    let liveDetail: Record<string, unknown> | null = null;
    try {
      if (raw) liveDetail = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // ignore
    }
    res.json({
      window: win,
      liveDetail,
    });
  });

  app.get('/api/debug/traces', requireAuth, async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 30)));
    const traces = await debugLog.readRecent(limit);
    res.json({ traces, path: paths.tracesLogPath });
  });

  app.post('/api/windows/:id/relay', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    const { message, liveViewActive, attachmentIds } = (req.body ?? {}) as {
      message?: string;
      liveViewActive?: boolean;
      attachmentIds?: string[];
    };
    const trimmedMessage = (message ?? '').trim();
    const attachments = media.resolveByIds(attachmentIds);
    const mediaPaths = attachments
      .map((a) => a.localPath)
      .filter((p): p is string => typeof p === 'string' && p.length > 0);
    if (!trimmedMessage && mediaPaths.length === 0) {
      res.status(400).json({ error: 'Message or media attachment is required' });
      return;
    }
    try {
      const userMsg: ChatMessage = {
        id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        channel: `window:${id}`,
        role: 'user',
        markdown: trimmedMessage,
        timestamp: new Date().toISOString(),
        attachments: attachments.length > 0 ? attachments : undefined,
      };
      agent.appendMessage(userMsg);
      broadcast({ type: 'chat_message', payload: userMsg });

      // Pure screenshot request from window chat: capture window screenshot directly without typing into agent
      if (
        mediaPaths.length === 0 &&
        (/^(?:please\s+)?(?:take|send|show)(?:\s+me)?\s+(?:a\s+)?screenshot$/i.test(trimmedMessage) ||
          /^screenshot$/i.test(trimmedMessage))
      ) {
        const shot = await relay.takeScreenshot(id);
        const shotMsg: ChatMessage = {
          id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          channel: `window:${id}`,
          role: 'steward',
          markdown: `Captured a fresh screenshot of this window.`,
          timestamp: new Date().toISOString(),
          screenshotUrl: shot.url,
        };
        agent.appendMessage(shotMsg);
        broadcast({ type: 'chat_message', payload: shotMsg });
        res.json({ delivered: true, windowId: id, screenshotUrl: shot.url });
        return;
      }

      const { expectedProjectPath, expectedApp, allowProjectMismatch, chatTitle, chatPanel, panel, taskId } = (req.body ?? {}) as {
        expectedProjectPath?: string;
        expectedApp?: string;
        allowProjectMismatch?: boolean;
        chatTitle?: string;
        chatPanel?: string;
        panel?: string;
        taskId?: string;
      };
      const effectivePanel = chatPanel ?? panel;
      const shotIntent = trimmedMessage ? detectScreenshotIntent(trimmedMessage) : 'none';
      const result = await relay.relayToWindow(id, trimmedMessage, {
        liveViewActive: Boolean(liveViewActive || hasActiveLiveView()),
        actor: 'phone',
        mediaPaths: mediaPaths.length > 0 ? mediaPaths : undefined,
        expectedProjectPath,
        expectedApp,
        allowProjectMismatch,
        chatTitle,
        chatPanel: effectivePanel,
        // For window chat, if the user asked for a single screenshot, watchForAgentReply
        // attaches the fresh screenshot once the agent responds; before/after captures immediately.
        screenshotMode: shotIntent === 'before_after' ? 'before_after' : 'none',
      });

      if (result.refused) {
        const refusalReply: ChatMessage = {
          id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          channel: `window:${id}`,
          role: 'steward',
          markdown: `**Refused to send:** ${result.error || result.reason || 'Window project mismatch.'}`,
          timestamp: new Date().toISOString(),
          deliveryConfirmed: false,
        };
        agent.appendMessage(refusalReply);
        broadcast({ type: 'chat_message', payload: refusalReply });
        res.status(409).json(result);
        return;
      }

      const mediaLabel =
        mediaPaths.length > 0
          ? ` (${mediaPaths.length} media file${mediaPaths.length === 1 ? '' : 's'} injected)`
          : '';
      const stewardReply: ChatMessage = {
        id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        channel: `window:${id}`,
        role: 'steward',
        markdown: result.modalHandled
          ? `Delivered to **${result.app}**${mediaLabel}. _${result.modalHandled}_`
          : `Delivered to **${result.app}**${mediaLabel} (${result.delivered ? 'confirmed' : 'sent'}).`,
        timestamp: new Date().toISOString(),
        screenshots: result.screenshots,
        screenshotUrl: result.screenshotUrl,
        deliveryConfirmed: result.delivered,
      };
      agent.appendMessage(stewardReply);
      broadcast({ type: 'chat_message', payload: stewardReply });

      tasks.onWindowRelayed(id, trimmedMessage, {
        taskId,
        chatTitle: result.selectedChat ?? chatTitle,
        chatPanel: result.panel ?? effectivePanel,
      });

      // J5.3: watch target window asynchronously and stream the agent's reply once it responds
      const wantsScreenshot = shotIntent === 'single';
      relay.watchForAgentReply(id, result.reply?.contentHash, wantsScreenshot, (output, shotUrl) => {
        const agentFollowup: ChatMessage = {
          id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          channel: `window:${id}`,
          role: 'steward',
          markdown: `**${output.app} replied** (\`${output.status}\`):\n\n${output.markdown}`,
          timestamp: output.capturedAt,
          screenshotUrl: shotUrl,
        };
        agent.appendMessage(agentFollowup);
        broadcast({ type: 'chat_message', payload: agentFollowup });
        const liveWin = inventory.getWindow(id);
        if (liveWin) {
          tasks.onWindowOutputObserved(liveWin, output, 'watch_reply');
        }
      });

      res.json(result);
    } catch (err) {
      if (err instanceof ControlStateError) {
        await store.logAudit({
          actor: 'phone',
          action: 'relay_message',
          target: id,
          summary: err.message,
          outcome: 'blocked',
          controlState: control.getState(),
        });
        res.status(423).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : 'Relay failed' });
    }
  });

  app.post('/api/windows/:id/focus', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    const { captureScreenshot = true, readOutput = true } = (req.body ?? {}) as {
      captureScreenshot?: boolean;
      readOutput?: boolean;
    };
    try {
      const result = await relay.focusWindow(id, {
        captureScreenshot: Boolean(captureScreenshot),
        readOutput: Boolean(readOutput),
        actor: 'phone',
      });
      if (!result.ok || !result.verified) {
        res.status(422).json(result);
        return;
      }
      res.json(result);
    } catch (err) {
      if (err instanceof ControlStateError) {
        res.status(423).json({ ok: false, focused: false, verified: false, error: err.message, code: err.code });
        return;
      }
      const msg = err instanceof Error ? err.message : 'Focus failed';
      const status = /not found/i.test(msg) ? 404 : 500;
      res.status(status).json({ ok: false, focused: false, verified: false, error: msg });
    }
  });

  app.post('/api/windows/:id/ide-action', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as {
      action?: 'new-chat' | 'list-chats' | 'switch-chat' | 'send-message' | 'read-reply';
      panel?: string;
      chatTitle?: string;
      chatIndex?: number;
      message?: string;
      attachmentIds?: string[];
      captureScreenshot?: boolean;
      expectedProjectPath?: string;
      expectedApp?: string;
      allowProjectMismatch?: boolean;
      taskId?: string;
    };
    const allowedActions = new Set(['new-chat', 'list-chats', 'switch-chat', 'send-message', 'read-reply']);
    if (!body.action || !allowedActions.has(body.action)) {
      res.status(400).json({ ok: false, verified: false, error: 'Valid IDE action is required' });
      return;
    }

    const attachments = media.resolveByIds(body.attachmentIds);
    const mediaPaths = attachments
      .map((a) => a.localPath)
      .filter((p): p is string => typeof p === 'string' && p.length > 0);

    try {
      const result = await relay.runIdeQuickAction(id, {
        action: body.action,
        panel: body.panel,
        chatTitle: body.chatTitle,
        chatIndex: body.chatIndex,
        message: body.message,
        mediaPaths: mediaPaths.length > 0 ? mediaPaths : undefined,
        captureScreenshot: body.captureScreenshot,
        expectedProjectPath: body.expectedProjectPath,
        expectedApp: body.expectedApp,
        allowProjectMismatch: body.allowProjectMismatch,
        actor: 'phone',
      });

      // For send-message, also record in window channel history and watch for the live reply
      if (body.action === 'send-message' && (body.message?.trim() || attachments.length > 0) && result.ok && result.verified) {
        const userMsg: ChatMessage = {
          id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          channel: `window:${id}`,
          role: 'user',
          markdown: (body.message ?? '').trim(),
          timestamp: new Date().toISOString(),
          attachments: attachments.length > 0 ? attachments : undefined,
        };
        agent.appendMessage(userMsg);
        broadcast({ type: 'chat_message', payload: userMsg });

        const mediaLabel =
          attachments.length > 0
            ? ` with ${attachments.length} media attachment${attachments.length === 1 ? '' : 's'}`
            : '';
        const confirmMsg: ChatMessage = {
          id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          channel: `window:${id}`,
          role: 'steward',
          markdown: `Delivered directly to **${result.app}**${mediaLabel} (verified).`,
          timestamp: new Date().toISOString(),
          screenshotUrl: result.screenshotUrl,
          deliveryConfirmed: true,
        };
        agent.appendMessage(confirmMsg);
        broadcast({ type: 'chat_message', payload: confirmMsg });

        tasks.onWindowRelayed(id, (body.message ?? '').trim(), {
          taskId: body.taskId,
          chatTitle: result.selectedChat ?? body.chatTitle,
          chatPanel: result.panel ?? body.panel,
        });

        relay.watchForAgentReply(id, result.output?.contentHash, false, (output) => {
          const agentFollowup: ChatMessage = {
            id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
            channel: `window:${id}`,
            role: 'steward',
            markdown: `**${output.app} replied** (\`${output.status}\`):\n\n${output.markdown}`,
            timestamp: output.capturedAt,
          };
          agent.appendMessage(agentFollowup);
          broadcast({ type: 'chat_message', payload: agentFollowup });
          const liveWin = inventory.getWindow(id);
          if (liveWin) {
            tasks.onWindowOutputObserved(liveWin, output, 'watch_reply');
          }
        });
      }

      if (
        (body.action === 'new-chat' || body.action === 'switch-chat') &&
        body.taskId &&
        result.ok &&
        result.verified &&
        (result.selectedChat || result.panel || body.chatTitle || body.panel)
      ) {
        await tasks.updateTask(body.taskId, {
          ...(result.selectedChat || body.chatTitle ? { chatTitle: result.selectedChat ?? body.chatTitle } : {}),
          ...(result.panel || body.panel ? { chatPanel: result.panel ?? body.panel } : {}),
        });
      }

      if (!result.ok || !result.verified) {
        res.status(422).json(result);
        return;
      }
      res.json(result);
    } catch (err) {
      if (err instanceof ControlStateError) {
        res.status(423).json({ ok: false, verified: false, error: err.message, code: err.code });
        return;
      }
      const msg = err instanceof Error ? err.message : 'IDE action failed';
      const status = /not found/i.test(msg) ? 404 : 500;
      res.status(status).json({ ok: false, verified: false, error: msg });
    }
  });

  app.post('/api/windows/:id/screenshot', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    try {
      const targetId = id === 'fullscreen' ? undefined : id;
      const shot = await relay.takeScreenshot(targetId);
      const win = targetId ? inventory.getWindow(targetId) : undefined;
      await store.logAudit({
        actor: 'phone',
        action: 'screenshot',
        target: win ? `${win.app} (${id})` : id,
        summary: `Captured screenshot for ${win ? win.app : id}`,
        outcome: 'ok',
        controlState: control.getState(),
      });
      res.json({
        ...shot,
        windowId: id,
        app: win?.app,
        title: win?.title,
        capturedAt: new Date().toISOString(),
      });
    } catch (err) {
      if (err instanceof ControlStateError) {
        res.status(423).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : 'Screenshot failed' });
    }
  });

  app.post('/api/windows/:id/close', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    const win = inventory.getWindow(id);
    if (!win) {
      res.status(404).json({ error: 'Window not found' });
      return;
    }
    try {
      const result = await relay.closeApp(win.app, win.pid, {
        liveViewActive: hasActiveLiveView(),
      });
      res.json(result);
    } catch (err) {
      if (err instanceof ControlStateError) {
        res.status(423).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : 'Close failed' });
    }
  });

  app.post('/api/apps/open', requireAuth, async (req, res) => {
    const { appName, folderPath } = (req.body ?? {}) as { appName?: string; folderPath?: string };
    if (!appName?.trim()) {
      res.status(400).json({ error: 'appName required' });
      return;
    }
    try {
      const result = await relay.openApp(appName.trim(), folderPath?.trim(), {
        liveViewActive: hasActiveLiveView(),
      });
      res.json(result);
    } catch (err) {
      if (err instanceof ControlStateError) {
        res.status(423).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : 'Open app failed' });
    }
  });

  app.get('/api/screenshots/:file', requireAuth, (req, res) => {
    const safeName = path.basename(String(req.params.file));
    const fullPath = path.join(paths.screenshotsDir, safeName);
    if (!fs.existsSync(fullPath)) {
      res.status(404).json({ error: 'Screenshot not found' });
      return;
    }
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
    res.sendFile(fullPath);
  });

  // === Media Upload, Download & Listing ===
  const mediaJsonParser = express.json({ limit: '35mb' });
  const mediaRawParser = express.raw({ type: '*/*', limit: `${Math.ceil(MAX_MEDIA_BYTES / (1024 * 1024)) + 1}mb` });

  app.post(
    '/api/media/upload',
    requireAuth,
    (req, res, next) => {
      const parser = req.is('application/json') ? mediaJsonParser : mediaRawParser;
      parser(req, res, (err) => {
        if (err) {
          const status = (err as { status?: number }).status === 413 ? 413 : 400;
          res.status(status).json({
            error:
              status === 413
                ? `File exceeds maximum allowed size of ${Math.round(MAX_MEDIA_BYTES / (1024 * 1024))} MB.`
                : err instanceof Error
                  ? err.message
                  : 'Invalid upload payload',
          });
          return;
        }
        next();
      });
    },
    async (req, res) => {
      try {
        let buffer: Buffer;
        let originalName: string | undefined;
        let mimeType: string | undefined;
        let width: number | undefined;
        let height: number | undefined;

        if (req.is('application/json')) {
          const body = (req.body ?? {}) as {
            filename?: string;
            mimeType?: string;
            dataBase64?: string;
            width?: number;
            height?: number;
          };
          if (!body.dataBase64 || typeof body.dataBase64 !== 'string') {
            res.status(400).json({ error: 'dataBase64 is required for JSON upload' });
            return;
          }
          const stripped = body.dataBase64.replace(/^data:[^;]+;base64,/, '');
          buffer = Buffer.from(stripped, 'base64');
          originalName = body.filename;
          mimeType = body.mimeType;
          width = body.width;
          height = body.height;
        } else {
          buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
          const rawFilenameHeader = req.header('x-steward-filename') || req.header('x-filename');
          if (rawFilenameHeader) {
            try {
              originalName = decodeURIComponent(rawFilenameHeader);
            } catch {
              originalName = rawFilenameHeader;
            }
          }
          mimeType = req.header('x-steward-mime') || req.header('content-type') || undefined;
          const wHdr = Number(req.header('x-steward-width'));
          const hHdr = Number(req.header('x-steward-height'));
          if (Number.isFinite(wHdr) && wHdr > 0) width = wHdr;
          if (Number.isFinite(hHdr) && hHdr > 0) height = hHdr;
        }

        if (buffer.length === 0) {
          res.status(400).json({ error: 'Uploaded file is empty' });
          return;
        }
        if (buffer.length > MAX_MEDIA_BYTES) {
          res.status(413).json({
            error: `File exceeds maximum allowed size of ${Math.round(MAX_MEDIA_BYTES / (1024 * 1024))} MB.`,
          });
          return;
        }

        const saved = await media.saveUpload({
          buffer,
          originalName,
          mimeType,
          width,
          height,
          source: 'user',
        });

        await store.logAudit({
          actor: 'phone',
          action: 'media_upload',
          target: saved.originalName,
          summary: `Uploaded ${saved.kind} "${saved.originalName}" (${saved.mimeType}, ${saved.sizeBytes} bytes)`,
          details: { mediaId: saved.id, kind: saved.kind, mimeType: saved.mimeType, sizeBytes: saved.sizeBytes },
          outcome: 'ok',
          controlState: control.getState(),
        });

        res.status(201).json(saved);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Media upload failed';
        const status = /exceeds maximum/i.test(msg) ? 413 : 400;
        res.status(status).json({ error: msg });
      }
    },
  );

  app.get('/api/media', requireAuth, (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 40) || 40));
    res.json({ media: media.listRecent(limit) });
  });

  app.get('/api/media/:id', requireAuth, (req, res) => {
    const rawId = String(req.params.id);
    const meta = media.get(rawId);
    const fullPath = media.getFilePath(rawId);
    if (!fullPath || !fs.existsSync(fullPath)) {
      res.status(404).json({ error: 'Media not found' });
      return;
    }
    const forceDownload = req.query.download === '1' || req.query.download === 'true';
    const mime = meta?.mimeType || 'application/octet-stream';
    const dispositionType = !forceDownload && isInlineSafeMime(mime) ? 'inline' : 'attachment';
    const downloadName = (meta?.originalName || path.basename(fullPath)).replace(/["\r\n]/g, '_');

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `${dispositionType}; filename="${downloadName}"`);
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
    res.sendFile(fullPath);
  });

  // Live-frame compressed JPEG fallback (downscaled for low mobile bandwidth)
  app.get('/api/live-frame', requireAuth, async (req, res) => {
    const windowId = typeof req.query.windowId === 'string' && req.query.windowId ? req.query.windowId : undefined;
    const maxDim = Math.max(480, Math.min(2048, Number(req.query.maxDim ?? 1280) || 1280));
    const quality = Math.max(30, Math.min(92, Number(req.query.q ?? 72) || 72));
    try {
      if (process.platform === 'darwin') {
        await fs.promises.mkdir(paths.screenshotsDir, { recursive: true });
        const jpgPath = path.join(paths.screenshotsDir, `live_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.jpg`);
        const macMatch = windowId?.match(/^mac-(\d+)$/);
        try {
          if (macMatch) {
            await execFileAsync('screencapture', ['-x', '-o', '-t', 'jpg', '-l', macMatch[1], jpgPath], { timeout: 5000 });
          } else {
            await execFileAsync('screencapture', ['-x', '-t', 'jpg', jpgPath], { timeout: 5000 });
          }
          await execFileAsync('sips', ['-Z', String(maxDim), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), jpgPath], {
            timeout: 4000,
          }).catch(() => undefined);
          res.setHeader('Cache-Control', 'no-store');
          res.sendFile(jpgPath, () => {
            fs.unlink(jpgPath, () => undefined);
          });
          return;
        } catch {
          fs.unlink(jpgPath, () => undefined);
          if (macMatch) {
            // Never silently fall back to capturing a different Space's full desktop when a specific window failed
            res.status(409).json({ error: `Window ${windowId} could not be captured (may be on another Desktop or minimized).` });
            return;
          }
          // Fall through to standard full-screen screenshot helper only for full-desktop requests
        }
      }
      const shot = await relay.takeScreenshot(windowId);
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(shot.filePath, () => {
        fs.unlink(shot.filePath, () => undefined);
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Live frame unavailable' });
    }
  });

  // === General & Window Chat (with per-channel FIFO queue + live mid-run steering) ===
  const preAppendedTurnMeta = new Map<
    string,
    {
      userMsg: ChatMessage;
      resolvedTaskId?: string;
      attachments: MediaAttachment[];
      pendingAnswerPromise?: Promise<unknown>;
    }
  >();

  const recordUserTurnMessageSync = (
    ch: string,
    item: {
      message: string;
      taskContextId?: string;
      replyToMessageId?: string;
      selectedOptionIds?: string[];
      customAnswer?: string;
      attachments?: MediaAttachment[];
      attachmentIds?: string[];
    },
  ): { userMsg: ChatMessage; resolvedTaskId?: string; attachments: MediaAttachment[]; pendingAnswerPromise?: Promise<unknown> } => {
    const trimmedMessage = item.message.trim();
    const attachments =
      item.attachments && item.attachments.length > 0 ? item.attachments : media.resolveByIds(item.attachmentIds);
    let resolvedTaskId = item.taskContextId ?? (ch.startsWith('task:') ? ch.slice(5) : undefined);

    if (item.replyToMessageId) {
      const answeredMsg = agent.markInteractivePromptAnswered(item.replyToMessageId, {
        selectedOptionIds: item.selectedOptionIds,
        customAnswer: item.customAnswer,
      });
      if (answeredMsg?.interactivePrompt?.taskId && !resolvedTaskId) {
        resolvedTaskId = answeredMsg.interactivePrompt.taskId;
      }
      if (answeredMsg) {
        broadcast({ type: 'chat_message', payload: answeredMsg });
      }
    }

    const userMsg: ChatMessage = {
      id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      channel: ch,
      role: 'user',
      markdown: trimmedMessage,
      timestamp: new Date().toISOString(),
      attachments: attachments.length > 0 ? attachments : undefined,
      referencedTaskIds: resolvedTaskId ? [resolvedTaskId] : undefined,
    };
    agent.appendMessage(userMsg);
    broadcast({ type: 'chat_message', payload: userMsg });

    // If the user answered a task's pending waiting_user question via chat, also record the decision on the task
    let pendingAnswerPromise: Promise<unknown> | undefined;
    if (resolvedTaskId && (item.selectedOptionIds?.length || item.customAnswer)) {
      const targetTask = tasks.get(resolvedTaskId);
      if (targetTask?.pendingQuestion) {
        pendingAnswerPromise = tasks.answerQuestion(targetTask.id, {
          selectedOptionIds: item.selectedOptionIds,
          customAnswer: item.customAnswer,
          runImmediately: false,
        });
      }
    }

    return { userMsg, resolvedTaskId, attachments, pendingAnswerPromise };
  };

  const executeChatItem = async (ch: string, item: QueuedChatItem, rethrowErrors: boolean): Promise<ChatMessage | null> => {
    const pre = preAppendedTurnMeta.get(item.id);
    if (pre) {
      preAppendedTurnMeta.delete(item.id);
    }
    const meta = pre ?? recordUserTurnMessageSync(ch, item);
    if (meta.pendingAnswerPromise) {
      await meta.pendingAnswerPromise;
    }
    const trimmedMessage = item.message.trim();

    try {
      const turn = await agent.handleRequest(trimmedMessage, {
        liveViewActive: Boolean(item.liveViewActive || hasActiveLiveView()),
        channel: ch,
        taskContextId: meta.resolvedTaskId,
        attachments: meta.attachments.length > 0 ? meta.attachments : undefined,
        recoveryAction: item.recoveryAction,
        userMessageId: meta.userMsg.id,
        clientContext: item.clientContext,
      });

      if (turn.suppressedForShutdown) {
        return null;
      }

      const replyMsg: ChatMessage = {
        id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        channel: ch,
        role: 'steward',
        markdown: turn.markdown,
        timestamp: new Date().toISOString(),
        screenshots: turn.screenshots,
        screenshotUrl: turn.screenshotUrl,
        attachments: turn.attachments && turn.attachments.length > 0 ? turn.attachments : undefined,
        confirmationId: turn.confirmationId,
        steps: turn.steps,
        trace: turn.trace,
        durationMs: turn.durationMs,
        model: turn.model,
        interactivePrompt: turn.interactivePrompt,
        suggestedActions: turn.suggestedActions,
        proactiveAlerts: turn.proactiveAlerts,
        taskUpdates: turn.taskUpdates,
        referencedTaskIds: turn.referencedTaskIds,
        deliveryConfirmed: turn.deliveryConfirmed,
      };
      agent.appendMessage(replyMsg);
      broadcast({ type: 'chat_message', payload: replyMsg });

      // Mirror task creation/steering from General Chat into each affected task's dedicated thread
      if (ch === 'general' && turn.taskUpdates && turn.taskUpdates.length > 0) {
        for (const u of turn.taskUpdates) {
          if (u.action === 'deleted') continue;
          const mirrorLines = [
            u.action === 'created'
              ? `Task started from General Chat: **${u.title}**`
              : `Updated from General Chat (${u.action}): **${u.title}**`,
          ];
          if (u.summary) mirrorLines.push('', u.summary);
          agent.appendTaskMirrorNote(u.taskId, mirrorLines.join('\n'), [u]);
        }
      }

      return replyMsg;
    } catch (err) {
      if (rethrowErrors) throw err;
      console.error(`[steward-chat] [${ch}] unhandled turn error:`, err);
      const errMsg: ChatMessage = {
        id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        channel: ch,
        role: 'steward',
        markdown: 'Something went wrong before I could finish that request. Please try again.',
        timestamp: new Date().toISOString(),
        suggestedActions: [
          {
            id: `retry_${Date.now()}`,
            label: 'Retry',
            prompt: trimmedMessage,
            kind: 'retry_run',
            taskId: meta.resolvedTaskId,
          },
        ],
      };
      agent.appendMessage(errMsg);
      broadcast({ type: 'chat_message', payload: errMsg });
      return errMsg;
    }
  };

  const chatQueue = new ChatQueueManager({
    storagePath: path.join(paths.chatsDir, '.chat-queue.json'),
    executeItem: async (ch, item) => {
      await executeChatItem(ch, item, false);
    },
    steerItem: async (ch, item) => {
      const attachments =
        item.attachments && item.attachments.length > 0 ? item.attachments : media.resolveByIds(item.attachmentIds);
      const steered = agent.steerRun(ch, item.message, attachments);
      if (steered) {
        const meta = recordUserTurnMessageSync(ch, item);
        if (meta.pendingAnswerPromise) {
          await meta.pendingAnswerPromise;
        }
      }
      return steered;
    },
    onQueueChange: (ch, items) => {
      broadcast({ type: 'chat_queue', payload: { channel: ch, items } });
    },
  });

  // Recover any runs interrupted by a prior host restart/crash or unanswered trailing user messages
  const recoveredRuns = await agent.recoverInterruptedRunsOnStartup();
  if (recoveredRuns.length > 0) {
    console.log(
      `[steward-host] recovered ${recoveredRuns.length} interrupted run(s) on startup: ${recoveredRuns.map((r) => `${r.channel} (${r.source})`).join(', ')}`,
    );
  }

  app.get('/api/chat', requireAuth, (req, res) => {
    const channel = typeof req.query.channel === 'string' ? req.query.channel : 'general';
    res.json({
      messages: agent.getChatHistory(channel),
      activeRun: agent.getActiveRun(channel),
      queue: chatQueue.getQueue(channel),
    });
  });

  app.post('/api/chat/cancel', requireAuth, (req, res) => {
    const { channel } = (req.body ?? {}) as { channel?: string };
    const ch = channel || 'general';
    chatQueue.markCancelled(ch);
    const cancelled = agent.cancelRun(ch);
    cursor.clear();
    res.json({ cancelled, channel: ch });
  });

  app.post('/api/chat/reset', requireAuth, (req, res) => {
    const { channel, clearHistory } = (req.body ?? {}) as { channel?: string; clearHistory?: boolean };
    const ch = channel || 'general';
    chatQueue.markCancelled(ch);
    agent.cancelRun(ch);
    cursor.clear();
    const result = agent.resetChatSession(ch, Boolean(clearHistory));
    res.json({ ok: true, channel: ch, ...result });
  });

  app.post('/api/chat/compact', requireAuth, (req, res) => {
    const { channel } = (req.body ?? {}) as { channel?: string };
    const ch = channel || 'general';
    const result = agent.compactChatSession(ch);
    res.json({ ok: true, channel: ch, ...result });
  });

  app.delete('/api/chat/queue/:id', requireAuth, (req, res) => {
    const id = String(req.params.id);
    const ch = typeof req.query.channel === 'string' && req.query.channel ? req.query.channel : 'general';
    const result = chatQueue.deleteItem(ch, id);
    if (!result.deleted) {
      res.status(404).json({ error: 'Queued message not found', channel: ch, queue: result.queue });
      return;
    }
    res.json({ deleted: true, channel: ch, queue: result.queue });
  });

  app.post('/api/chat/queue/:id/send-now', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    const { channel } = (req.body ?? {}) as { channel?: string };
    const ch = channel || 'general';
    const result = await chatQueue.sendNow(ch, id);
    if (!result.found) {
      res.status(404).json({ error: 'Queued message not found', channel: ch, queue: result.queue });
      return;
    }
    res.json({ action: result.action, channel: ch, queue: result.queue });
  });

  app.post('/api/chat', requireAuth, async (req, res) => {
    const {
      message,
      liveViewActive,
      channel,
      async: runAsync,
      taskContextId,
      replyToMessageId,
      selectedOptionIds,
      customAnswer,
      attachmentIds,
      recoveryAction,
      clientContext: rawClientContext,
    } = (req.body ?? {}) as {
      message?: string;
      liveViewActive?: boolean;
      channel?: string;
      async?: boolean;
      taskContextId?: string;
      replyToMessageId?: string;
      selectedOptionIds?: string[];
      customAnswer?: string;
      attachmentIds?: string[];
      recoveryAction?: 'continue' | 'retry';
      clientContext?: ClientViewportContext;
    };
    const parsedClientCtx = rawClientContext ? ClientViewportContextSchema.safeParse(rawClientContext) : null;
    const validClientContext = parsedClientCtx?.success ? parsedClientCtx.data : undefined;
    const validRecoveryAction =
      recoveryAction === 'continue' || recoveryAction === 'retry' ? recoveryAction : undefined;
    const trimmedMessage = (message ?? '').trim();
    const attachments = media.resolveByIds(attachmentIds);
    if (!trimmedMessage && attachments.length === 0) {
      res.status(400).json({ error: 'Message or media attachment is required' });
      return;
    }
    const ch = channel || 'general';

    if (runAsync) {
      if (chatQueue.isRunning(ch)) {
        const submitted = chatQueue.submit(ch, {
          message: trimmedMessage,
          taskContextId,
          replyToMessageId,
          selectedOptionIds,
          customAnswer,
          attachments: attachments.length > 0 ? attachments : undefined,
          attachmentIds: attachmentIds && attachmentIds.length > 0 ? attachmentIds : undefined,
          liveViewActive: Boolean(liveViewActive || hasActiveLiveView()),
          recoveryAction: validRecoveryAction,
          clientContext: validClientContext,
        });
        res.status(202).json({
          accepted: true,
          queued: submitted.queued,
          queueItem: submitted.item,
          queue: submitted.queue,
        });
        return;
      }

      const itemId = `q_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const meta = recordUserTurnMessageSync(ch, {
        message: trimmedMessage,
        taskContextId,
        replyToMessageId,
        selectedOptionIds,
        customAnswer,
        attachments,
        attachmentIds,
      });
      preAppendedTurnMeta.set(itemId, meta);

      const submitted = chatQueue.submit(ch, {
        id: itemId,
        message: trimmedMessage,
        taskContextId,
        replyToMessageId,
        selectedOptionIds,
        customAnswer,
        attachments: attachments.length > 0 ? attachments : undefined,
        attachmentIds: attachmentIds && attachmentIds.length > 0 ? attachmentIds : undefined,
        liveViewActive: Boolean(liveViewActive || hasActiveLiveView()),
        recoveryAction: validRecoveryAction,
        clientContext: validClientContext,
      });

      res.status(202).json({
        accepted: true,
        queued: submitted.queued,
        userMessage: meta.userMsg,
        queue: submitted.queue,
      });
      return;
    }

    const meta = recordUserTurnMessageSync(ch, {
      message: trimmedMessage,
      taskContextId,
      replyToMessageId,
      selectedOptionIds,
      customAnswer,
      attachments,
      attachmentIds,
    });

    try {
      const syncItem: QueuedChatItem = {
        id: `sync_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        channel: ch,
        message: trimmedMessage,
        createdAt: new Date().toISOString(),
        taskContextId,
        replyToMessageId,
        selectedOptionIds,
        recoveryAction: validRecoveryAction,
        customAnswer,
        attachments: attachments.length > 0 ? attachments : undefined,
        attachmentIds: attachmentIds && attachmentIds.length > 0 ? attachmentIds : undefined,
        liveViewActive: Boolean(liveViewActive || hasActiveLiveView()),
        clientContext: validClientContext,
      };
      preAppendedTurnMeta.set(syncItem.id, meta);
      const replyMsg = await executeChatItem(ch, syncItem, true);
      res.json(replyMsg);
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'Request failed';
      res.status(500).json({ error: errText });
    }
  });

  // === Audit Log & Confirmations ===
  app.get('/api/audit', requireAuth, async (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 150)));
    const actor = typeof req.query.actor === 'string' && req.query.actor ? req.query.actor : undefined;
    const entries = await store.readAuditLog(limit, actor);
    res.json({ entries });
  });

  app.get('/api/confirmations', requireAuth, (_req, res) => {
    res.json({ confirmations: store.listConfirmations(false) });
  });

  app.post('/api/confirmations/:id/resolve', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    const { approve } = (req.body ?? {}) as { approve?: boolean };
    const resolved = await store.resolveConfirmation(id, Boolean(approve));
    if (!resolved) {
      res.status(404).json({ error: 'Pending confirmation not found' });
      return;
    }
    await store.logAudit({
      actor: 'phone',
      action: approve ? 'confirmation_approved' : 'confirmation_denied',
      target: resolved.title,
      summary: `${approve ? 'Approved' : 'Denied'}: ${resolved.commandOrTarget}`,
      outcome: approve ? 'ok' : 'denied',
      controlState: control.getState(),
    });
    res.json(resolved);
  });

  // === Fast, Zero-LLM Live State Recheck for Pending Nudges (Tasks, Confirmations, Chat Prompts) ===
  app.post('/api/pending/recheck', requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as Partial<PendingRecheckRequest>;
    const validScopes = new Set(['all', 'tasks', 'confirmations', 'prompts']);
    const scope =
      typeof body.scope === 'string' && validScopes.has(body.scope)
        ? (body.scope as PendingRecheckRequest['scope'])
        : 'all';
    const taskIds = Array.isArray(body.taskIds)
      ? body.taskIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : undefined;
    const channels = Array.isArray(body.channels)
      ? body.channels.filter((ch): ch is string => typeof ch === 'string' && ch.trim().length > 0)
      : undefined;
    try {
      const result = await pendingRecheck.recheck({
        scope,
        taskIds,
        channels,
        force: body.force === true,
      });
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Pending recheck failed' });
    }
  });

  // === Autonomous Tasks & Multi-Window Orchestration ===
  app.get('/api/tasks', requireAuth, (_req, res) => {
    res.json({ tasks: tasks.list() });
  });

  app.post('/api/tasks/cleanup', requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as { taskIds?: string[]; force?: boolean; refreshWindows?: boolean };
    const result = await tasks.sweepStaleTasks({
      force: body.force ?? true,
      taskIds: Array.isArray(body.taskIds) ? body.taskIds : undefined,
      refreshWindows: body.refreshWindows ?? true,
    });
    res.json({
      ...result,
      tasks: tasks.list(),
    });
  });

  app.post('/api/tasks', requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as Partial<CreateTaskInput> & { runImmediately?: boolean; panel?: string };
    if (!body.title?.trim() && !body.objective?.trim()) {
      res.status(400).json({ error: 'title or objective is required' });
      return;
    }
    const created = await tasks.createTask({
      title: (body.title?.trim() || body.objective?.trim() || 'Delegated objective').slice(0, 120),
      objective: body.objective?.trim() || body.title?.trim(),
      instructions: body.instructions?.trim() || body.objective?.trim() || body.title?.trim(),
      acceptanceCriteria: Array.isArray(body.acceptanceCriteria) ? body.acceptanceCriteria : undefined,
      milestones: Array.isArray(body.milestones) ? body.milestones : undefined,
      priority: body.priority,
      windowId: body.windowId,
      windowApp: body.windowApp,
      windowTitle: body.windowTitle,
      chatTitle: body.chatTitle,
      chatPanel: body.chatPanel ?? body.panel,
      projectPath: body.projectPath,
      schedule: body.schedule,
      nextPlannedAction: body.nextPlannedAction,
    });
    if (body.runImmediately) {
      void tasks.runCheck(created.id, 'manual');
    }
    res.status(201).json(created);
  });

  app.get('/api/tasks/:id', requireAuth, (req, res) => {
    const found = tasks.get(String(req.params.id));
    if (!found) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    res.json(found);
  });

  app.patch('/api/tasks/:id', requireAuth, async (req, res) => {
    const updated = await tasks.updateTask(String(req.params.id), (req.body ?? {}) as UpdateTaskInput);
    if (!updated) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    res.json(updated);
  });

  app.post('/api/tasks/:id/pause', requireAuth, async (req, res) => {
    const { reason } = (req.body ?? {}) as { reason?: string };
    const updated = await tasks.pauseTask(String(req.params.id), reason);
    if (!updated) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    res.json(updated);
  });

  app.post('/api/tasks/:id/resume', requireAuth, async (req, res) => {
    const { triggerSoon } = (req.body ?? {}) as { triggerSoon?: boolean };
    const updated = await tasks.resumeTask(String(req.params.id), Boolean(triggerSoon));
    if (!updated) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    res.json(updated);
  });

  app.post('/api/tasks/:id/run-now', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    const existing = tasks.get(id);
    if (!existing) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    const sync = req.body?.sync === true;
    if (sync) {
      const updated = await tasks.runCheck(id, 'manual');
      res.json(updated);
      return;
    }
    void tasks.runCheck(id, 'manual');
    res.status(202).json({ accepted: true, task: tasks.get(id) ?? existing });
  });

  app.post('/api/tasks/:id/complete', requireAuth, async (req, res) => {
    const { summary } = (req.body ?? {}) as { summary?: string };
    const updated = await tasks.completeTask(String(req.params.id), summary);
    if (!updated) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    const taskCh = `task:${updated.id}`;
    for (const m of agent.getChatHistory(taskCh)) {
      if (m.interactivePrompt && !m.interactivePrompt.answered) {
        const patched = agent.markInteractivePromptAnswered(m.id, {
          customAnswer: summary?.trim() || 'Marked complete',
        });
        if (patched) broadcast({ type: 'chat_message', payload: patched });
      }
    }
    res.json(updated);
  });

  app.post('/api/tasks/:id/answer', requireAuth, async (req, res) => {
    const taskId = String(req.params.id);
    const { selectedOptionIds, customAnswer, runImmediately } = (req.body ?? {}) as {
      selectedOptionIds?: string[];
      customAnswer?: string;
      runImmediately?: boolean;
    };
    const beforeTask = tasks.get(taskId);
    const updated = await tasks.answerQuestion(taskId, {
      selectedOptionIds,
      customAnswer,
      runImmediately,
    });
    if (!updated) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }

    // Mirror decision into the task's dedicated thread and mark any matching prompt card answered
    const taskCh = `task:${updated.id}`;
    const existingMsgs = agent.getChatHistory(taskCh);
    for (const m of existingMsgs) {
      if (m.interactivePrompt && !m.interactivePrompt.answered) {
        const patched = agent.markInteractivePromptAnswered(m.id, { selectedOptionIds, customAnswer });
        if (patched) broadcast({ type: 'chat_message', payload: patched });
      }
    }
    const chosenLabels = (selectedOptionIds ?? [])
      .map((oid) => beforeTask?.pendingQuestion?.options.find((o) => o.id === oid)?.label ?? oid)
      .filter(Boolean);
    const answerText = [chosenLabels.join(', '), customAnswer?.trim()].filter(Boolean).join(' — ');
    if (answerText) {
      const userAnsMsg: ChatMessage = {
        id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        channel: taskCh,
        role: 'user',
        markdown: answerText,
        timestamp: new Date().toISOString(),
        referencedTaskIds: [updated.id],
      };
      agent.appendMessage(userAnsMsg);
      broadcast({ type: 'chat_message', payload: userAnsMsg });
    }

    res.json(updated);
  });

  app.post('/api/tasks/:id/dismiss', requireAuth, async (req, res) => {
    const taskId = String(req.params.id);
    const { pause, reason } = (req.body ?? {}) as { pause?: boolean; reason?: string };
    const updated = await tasks.dismissTaskPrompt(taskId, { pause, reason });
    if (!updated) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    // Also mark any unanswered prompt cards in the task's dedicated thread as answered/dismissed
    const taskCh = `task:${updated.id}`;
    for (const m of agent.getChatHistory(taskCh)) {
      if (m.interactivePrompt && !m.interactivePrompt.answered) {
        const patched = agent.markInteractivePromptAnswered(m.id, {
          customAnswer: reason?.trim() || 'Dismissed by user',
        });
        if (patched) broadcast({ type: 'chat_message', payload: patched });
      }
    }
    res.json(updated);
  });

  app.post('/api/tasks/:id/recheck', requireAuth, async (req, res) => {
    const taskId = String(req.params.id);
    await inventory.refresh(false).catch(() => undefined);
    const updated = await tasks.runCheck(taskId, 'reconcile_startup');
    if (!updated) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    // If reconciliation cleared pendingQuestion or completed the task, mark stale thread prompts resolved
    if (!updated.pendingQuestion) {
      const taskCh = `task:${updated.id}`;
      for (const m of agent.getChatHistory(taskCh)) {
        if (m.interactivePrompt && !m.interactivePrompt.answered) {
          const patched = agent.markInteractivePromptAnswered(m.id, {
            customAnswer: updated.status === 'completed' ? 'Already completed on Mac' : 'Resolved on reality check',
          });
          if (patched) broadcast({ type: 'chat_message', payload: patched });
        }
      }
    }
    res.json(updated);
  });

  app.delete('/api/tasks/:id', requireAuth, async (req, res) => {
    const deleted = await tasks.deleteTask(String(req.params.id));
    res.json({ deleted });
  });

  // === Schedules & Reminders (A6) ===
  app.get('/api/schedules', requireAuth, (_req, res) => {
    res.json({ schedules: scheduler.list() });
  });

  app.post('/api/schedules', requireAuth, async (req, res) => {
    const { label, prompt, kind, runAt, cron } = (req.body ?? {}) as {
      label?: string;
      prompt?: string;
      kind?: 'once' | 'cron';
      runAt?: string;
      cron?: string;
    };
    if (!label?.trim() || !prompt?.trim()) {
      res.status(400).json({ error: 'label and prompt are required' });
      return;
    }
    const created = await scheduler.add({
      label: label.trim(),
      prompt: prompt.trim(),
      kind: kind ?? (cron ? 'cron' : 'once'),
      runAt,
      cron,
    });
    res.status(201).json(created);
  });

  app.patch('/api/schedules/:id', requireAuth, async (req, res) => {
    const updated = await scheduler.update(
      String(req.params.id),
      (req.body ?? {}) as {
        label?: string;
        prompt?: string;
        kind?: 'once' | 'cron';
        runAt?: string;
        cron?: string;
        enabled?: boolean;
      },
    );
    if (!updated) {
      res.status(404).json({ error: 'Schedule not found' });
      return;
    }
    res.json(updated);
  });

  app.post('/api/schedules/:id/run-now', requireAuth, async (req, res) => {
    const updated = await scheduler.runNow(String(req.params.id));
    if (!updated) {
      res.status(404).json({ error: 'Schedule not found' });
      return;
    }
    res.json(updated);
  });

  app.delete('/api/schedules/:id', requireAuth, async (req, res) => {
    const ok = await scheduler.remove(String(req.params.id));
    res.json({ deleted: ok });
  });

  // === Self-Evolution & Memory Hygiene (S1, S2) ===
  app.get('/api/recipes', requireAuth, async (_req, res) => {
    const recipes = await listSavedRecipes(paths.recipesDir);
    res.json({ recipesDir: paths.recipesDir, recipes });
  });

  app.post('/api/recipes/mine', requireAuth, async (_req, res) => {
    const result = await autoMineRecipesFromLogs({
      recipesDir: paths.recipesDir,
      tracesLogPath: paths.tracesLogPath,
      auditLogPath: paths.auditLogPath,
      onRecipeSaved: async (recipe, isNew) => {
        if (!isNew) return;
        await store
          .logAudit({
            actor: 'evolution',
            action: 'recipe_auto_saved',
            target: recipe.name,
            summary: `Auto-saved reusable 1-call recipe "${recipe.name}" (${recipe.sourceSequence?.join(' -> ') ?? 'repeated sequence'}, seen ${recipe.occurrences ?? 2}x)`,
            details: {
              recipe: recipe.name,
              usage: recipe.usage,
              sourceSequence: recipe.sourceSequence,
              occurrences: recipe.occurrences,
            },
            outcome: 'ok',
            controlState: control.getState(),
          })
          .catch(() => undefined);
      },
    });
    res.json(result);
  });

  app.post('/api/recipes/heal', requireAuth, async (_req, res) => {
    const outcomes = await recipeHealth.healBrokenRecipesNow();
    const recipes = await listSavedRecipes(paths.recipesDir);
    res.json({ outcomes, recipes });
  });

  app.get('/api/evolution', requireAuth, async (_req, res) => {
    const [skills, reviews, memory] = await Promise.all([
      evolution.listSkills(),
      evolution.listReviews(),
      evolution.readMemoryFiles(),
    ]);
    res.json({ skills, reviews, memory, cadenceDays: config.evolution.cadenceDays });
  });

  app.post('/api/evolution/review', requireAuth, async (_req, res) => {
    const report = await evolution.runReview();
    res.json(report);
  });

  app.post('/api/evolution/rollback', requireAuth, async (_req, res) => {
    const result = await evolution.rollbackLastReview();
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/evolution/skills/:name/status', requireAuth, async (req, res) => {
    const name = String(req.params.name);
    const { status } = (req.body ?? {}) as { status?: 'active' | 'pending_review' | 'disabled' };
    if (!status) {
      res.status(400).json({ error: 'status required' });
      return;
    }
    const updated = await evolution.setSkillStatus(name, status);
    if (!updated) {
      res.status(404).json({ error: 'Skill not found' });
      return;
    }
    res.json(updated);
  });

  // === Web Push Subscriptions (M5) ===
  app.get('/api/push/public-key', requireAuth, (_req, res) => {
    res.json({ publicKey: push.getPublicKey(), subscribers: push.getSubscriptionCount() });
  });

  app.post('/api/push/subscribe', requireAuth, async (req, res) => {
    await push.subscribe(req.body);
    res.json({ ok: true, subscribers: push.getSubscriptionCount() });
  });

  app.post('/api/push/unsubscribe', requireAuth, async (req, res) => {
    const { endpoint } = (req.body ?? {}) as { endpoint?: string };
    if (endpoint) await push.unsubscribe(endpoint);
    res.json({ ok: true, subscribers: push.getSubscriptionCount() });
  });

  // === Config Management (A2 model/provider swap, guardian thresholds, startup state) ===
  app.get('/api/config', requireAuth, (_req, res) => {
    res.json(config);
  });

  app.patch('/api/config', requireAuth, async (req, res) => {
    try {
      const updated = await applyConfigPatch(req.body as Record<string, unknown> | undefined);
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid config' });
    }
  });

  // === Serve Built React PWA ===
  const pwaDist = path.join(paths.repoRoot, 'packages', 'pwa', 'dist');
  if (fs.existsSync(pwaDist)) {
    app.use(express.static(pwaDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/internal/') || req.path.startsWith('/ws/')) {
        next();
        return;
      }
      res.sendFile(path.join(pwaDist, 'index.html'));
    });
  }

  // Create HTTPS server when Tailscale/TLS certs are configured, else HTTP
  let server: http.Server | https.Server;
  const useHttps = Boolean(
    config.tlsCertPath && config.tlsKeyPath && fs.existsSync(config.tlsCertPath) && fs.existsSync(config.tlsKeyPath),
  );
  if (useHttps && config.tlsCertPath && config.tlsKeyPath) {
    server = https.createServer(
      {
        cert: fs.readFileSync(config.tlsCertPath),
        key: fs.readFileSync(config.tlsKeyPath),
      },
      app,
    );
  } else {
    server = http.createServer(app);
  }
  serverRef = server;
  serverUseHttps = useHttps;

  const eventsWss = new WebSocketServer({ noServer: true });
  const vncWss = new WebSocketServer({ noServer: true });
  const streamWss = new WebSocketServer({ noServer: true });
  const sttWss = new WebSocketServer({ noServer: true });
  let wsHeartbeatTimer: NodeJS.Timeout | null = null;

  server.on('upgrade', (req, socket, head) => {
    const remoteIp = req.socket.remoteAddress;
    const rawXff = req.headers['x-forwarded-for'];
    const xff = (Array.isArray(rawXff) ? rawXff[0] : rawXff)?.split(',')[0]?.trim();
    if (!isClientAllowed(remoteIp, xff)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    const cookies = parseCookiesFromHeader(req.headers.cookie);
    const token = url.searchParams.get('token') || cookies.steward_session;
    if (!auth.verifySessionToken(token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    if (url.pathname === '/ws/events') {
      const viaTunnel = isTunnelUpgradeRequest({
        remoteAddress: remoteIp,
        headers: req.headers,
        allowCloudflareTunnel: Boolean(config.remoteAccess?.allowCloudflareTunnel),
        tunnelActive: keepAwake.isTunnelActive(),
        cloudflareHostname: config.remoteAccess?.cloudflareHostname,
      });
      eventsWss.handleUpgrade(req, socket, head, (ws) => {
        wsClients.add(ws);
        wsAlive.set(ws, true);
        ws.on('pong', () => wsAlive.set(ws, true));
        ws.on('message', (data, isBinary) => {
          if (isBinary) return;
          tunnelLatency.handleClientMessage(ws, data.toString('utf8'));
        });
        const cleanupClient = () => {
          wsClients.delete(ws);
          tunnelLatency.detachClient(ws);
        };
        ws.on('close', cleanupClient);
        ws.on('error', cleanupClient);
        const snap: WsEvent = {
          type: 'snapshot',
          payload: {
            control: control.getStatus(),
            keepAwake: keepAwake.getStatus(),
            stt: stt.getStatus(),
            viaTunnel,
            health: latestHealth,
            windows: inventory.getWindows(),
            confirmations: store.listConfirmations(true),
            activeRuns: agent.getActiveRuns(),
            chatQueues: chatQueue.getAllQueues(),
            tasks: tasks.list(),
            schedules: scheduler.list(),
            overlays: overlay.listActive(),
            live: config.live,
          },
        };
        ws.send(JSON.stringify(snap));
        tunnelLatency.attachClient(ws, viaTunnel);
      });
      return;
    }

    if (url.pathname === '/ws/vnc') {
      vncWss.handleUpgrade(req, socket, head, (ws) => {
        vncProxy.attach(ws, config.vncHost, config.vncPort);
      });
      return;
    }

    if (url.pathname === '/ws/stream') {
      streamWss.handleUpgrade(req, socket, head, (ws) => {
        screenStream.attach(ws);
      });
      return;
    }

    if (url.pathname === '/ws/stt') {
      sttWss.handleUpgrade(req, socket, head, (ws) => {
        let sessionId: string | null = null;
        let closed = false;
        let finishing = false;
        let flushing = false;
        let lastPartialAt = 0;
        let lastPartialText = '';
        let totalBytesReceived = 0;
        let pendingChunks: Buffer[] = [];

        const safeSend = (obj: Record<string, unknown>) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify(obj));
          }
        };

        const drainQueue = async () => {
          if (flushing || !sessionId || closed) return;
          flushing = true;
          try {
            while (!closed && sessionId && (pendingChunks.length > 0 || finishing)) {
              const batch = pendingChunks.length > 0 ? Buffer.concat(pendingChunks) : Buffer.alloc(0);
              pendingChunks = [];

              if (finishing) {
                const sid = sessionId;
                sessionId = null;
                const result = await stt.finishStreamSession(sid, batch);
                safeSend({
                  type: 'final',
                  text: result.text,
                  durationMs: result.durationMs,
                  modelId: result.modelId,
                  modelName: result.modelName,
                });
                try {
                  ws.close(1000, 'done');
                } catch {
                  // ignore
                }
                return;
              }

              const now = Date.now();
              const shouldTranscribe = totalBytesReceived >= 14_400 && now - lastPartialAt >= 550;
              if (shouldTranscribe) lastPartialAt = now;

              const res = await stt.pushStreamChunk(sessionId, batch, shouldTranscribe);
              if (typeof res.text === 'string' && res.text !== lastPartialText) {
                lastPartialText = res.text;
                if (res.text.trim().length >= 6) {
                  agent.prewarmForLiveVoice(res.text);
                }
                safeSend({ type: 'partial', text: res.text, durationMs: res.durationMs });
              }
            }
          } catch (err) {
            safeSend({
              type: 'error',
              error: err instanceof Error ? err.message : 'Streaming transcription failed',
            });
            try {
              ws.close(1011, 'stt_error');
            } catch {
              // ignore
            }
          } finally {
            flushing = false;
          }
        };

        ws.on('message', (data, isBinary) => {
          if (closed || finishing) return;
          if (isBinary) {
            const buf = Buffer.isBuffer(data)
              ? data
              : Array.isArray(data)
                ? Buffer.concat(data)
                : Buffer.from(data as ArrayBuffer);
            if (buf.length > 0) {
              // Cap total streamed PCM to ~12 MB (~3.5 min @ 16kHz Int16)
              if (totalBytesReceived + buf.length <= 12 * 1024 * 1024) {
                totalBytesReceived += buf.length;
                pendingChunks.push(buf);
                void drainQueue();
              }
            }
            return;
          }

          try {
            const msg = JSON.parse(data.toString('utf8')) as { type?: string };
            if (msg.type === 'finish') {
              finishing = true;
              void drainQueue();
            } else if (msg.type === 'cancel') {
              closed = true;
              if (sessionId) {
                stt.cancelStreamSession(sessionId);
                sessionId = null;
              }
              try {
                ws.close(1000, 'cancelled');
              } catch {
                // ignore
              }
            }
          } catch {
            // ignore malformed control JSON
          }
        });

        ws.on('close', () => {
          closed = true;
          pendingChunks = [];
          if (sessionId) {
            stt.cancelStreamSession(sessionId);
            sessionId = null;
          }
        });

        void stt
          .startStreamSession()
          .then((info) => {
            if (closed) {
              stt.cancelStreamSession(info.sessionId);
              return;
            }
            sessionId = info.sessionId;
            safeSend({ type: 'ready', modelId: info.modelId, modelName: info.modelName });
            if (pendingChunks.length > 0 || finishing) {
              void drainQueue();
            }
          })
          .catch((err) => {
            safeSend({
              type: 'error',
              error: err instanceof Error ? err.message : 'Could not start speech stream',
            });
            try {
              ws.close(1011, 'init_error');
            } catch {
              // ignore
            }
          });
      });
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  });

  const listen = async (): Promise<{ port: number; url: string }> => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    if (!options.disableBackgroundLoops) {
      void helperDaemon.ensureStarted().catch(() => undefined);
      void keepAwake.start();
      void stt.initialize().catch((err) => {
        console.error('[steward-stt] initialization failed:', err instanceof Error ? err.message : err);
      });
      inventory.start(config.pollIntervalMs);
      scheduler.start(20_000);
      tasks.start(15_000);
      // Startup reality check: after initial window inventory settles, reconcile stale waiting_user/blocked tasks
      startupReconcileTimer = setTimeout(() => {
        startupReconcileTimer = null;
        void tasks.reconcileStaleTasks('reconcile_startup').catch(() => undefined);
      }, 4000);
      fallbackHealthTimer = setInterval(() => {
        void refreshLocalFallbackHealth();
      }, 5000);
      void refreshLocalFallbackHealth();
      // Keep Cloudflare Tunnel / mobile WebSockets alive and reap half-open dead sockets
      wsHeartbeatTimer = setInterval(() => {
        for (const ws of wsClients) {
          if (wsAlive.get(ws) === false) {
            wsClients.delete(ws);
            tunnelLatency.detachClient(ws);
            try {
              ws.terminate();
            } catch {
              // ignore
            }
            continue;
          }
          wsAlive.set(ws, false);
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, 25_000);
      let wasHumanActiveAtMac = false;
      let lastHumanReturnReconcileAt = 0;
      control.startIdleMonitor(
        {
          getIdleSeconds: async () => {
            const out = await runner.runOsScript('idle-time', [], 3000);
            const parsed = Number.parseFloat(out);
            const idleSec = Number.isFinite(parsed) && parsed >= 0 ? parsed : 999;
            if (idleSec < 15) {
              wasHumanActiveAtMac = true;
            } else if (wasHumanActiveAtMac && idleSec >= 60) {
              wasHumanActiveAtMac = false;
              const nowMs = Date.now();
              if (nowMs - lastHumanReturnReconcileAt > 120_000) {
                lastHumanReturnReconcileAt = nowMs;
                void tasks.reconcileStaleTasks('reconcile_human_return', { maxTasks: 2 }).catch(() => undefined);
              }
            }
            return idleSec;
          },
        },
        1500,
      );
    } else if (options.keepAwakeBackend) {
      await keepAwake.start();
    }

    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
    const proto = useHttps ? 'https' : 'http';
    if (!options.disableBackgroundLoops) {
      agent.warmActiveAgentDaemon();
    }
    return { port: actualPort, url: `${proto}://${config.host}:${actualPort}` };
  };

  const close = async (closeOptions?: { drainTimeoutMs?: number }): Promise<void> => {
    closing = true;
    cursor.dispose();
    if (fallbackHealthTimer) {
      clearInterval(fallbackHealthTimer);
      fallbackHealthTimer = null;
    }
    if (wsHeartbeatTimer) {
      clearInterval(wsHeartbeatTimer);
      wsHeartbeatTimer = null;
    }
    if (startupReconcileTimer) {
      clearTimeout(startupReconcileTimer);
      startupReconcileTimer = null;
    }
    inventory.stop();
    scheduler.stop();
    tasks.stop();
    control.stopIdleMonitor();
    chatQueue.pauseAllForShutdown();
    const shutdownResult = await agent.prepareForShutdown({
      drainTimeoutMs: closeOptions?.drainTimeoutMs ?? 0,
    });
    if (shutdownResult.persistedCount > 0) {
      console.log(
        `[steward-host] persisted ${shutdownResult.persistedCount} in-flight run(s) for recovery: ${shutdownResult.persistedChannels.join(', ')}`,
      );
    }
    await keepAwake.dispose();
    stt.dispose();
    toolApprovalBridge.cancelAllPending();
    overlay.dispose();
    await helperDaemon.stop();
    vncProxy.closeAll();
    screenStream.closeAll();
    tunnelLatency.dispose();
    for (const ws of wsClients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    wsClients.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // C3: immediately sever all open HTTP keep-alive sockets so nothing remains connected
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
    await store.flushProjectMemory();
  };

  return {
    app,
    server,
    paths,
    get config() {
      return config;
    },
    internalToken,
    auth,
    control,
    keepAwake,
    stt,
    inventory,
    relay,
    agent,
    chatQueue,
    media,
    store,
    debugLog,
    evolution,
    recipeHealth,
    scheduler,
    tasks,
    pendingRecheck,
    push,
    vncProxy,
    screenStream,
    tunnelLatency,
    helperDaemon,
    overlay,
    livePerception,
    toolApprovalBridge,
    listen,
    close,
  };
}
