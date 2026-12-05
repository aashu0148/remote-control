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
  isPrivateOrTailscaleIp,
  StewardConfigSchema,
  type ChatMessage,
  type HostHealth,
  type StewardConfig,
  type WsEvent,
} from '@steward/shared';
import { StewardAgent } from './agent.js';
import { AuditAndJournalStore } from './audit.js';
import { AuthManager } from './auth.js';
import { initializeStewardHome, resolveStewardPaths, saveStewardConfig, type StewardPaths } from './config.js';
import { ControlManager, ControlStateError } from './control.js';
import { DebugTraceLogger } from './debug-log.js';
import { SelfEvolutionEngine } from './evolution.js';
import { WindowInventory } from './inventory.js';
import { PushNotificationManager } from './push.js';
import { detectScreenshotIntent, RelayEngine } from './relay.js';
import { StewardScheduler } from './scheduler.js';
import { ScriptRunner } from './scripts-runner.js';
import { ScreenStreamManager, type CaptureBackendFactory } from './screen-stream.js';
import { TaskOrchestrator, type CreateTaskInput, type UpdateTaskInput } from './tasks.js';
import { VncProxyManager } from './vnc-proxy.js';
import { WindowContextEnricher } from './window-context.js';

const execFileAsync = promisify(execFile);

export interface StewardHostOptions {
  homeDir?: string;
  repoRoot?: string;
  port?: number;
  host?: string;
  disableBackgroundLoops?: boolean;
  onQuit?: () => void;
  streamBackendFactory?: CaptureBackendFactory;
}

export interface StewardHostRuntime {
  app: express.Express;
  server: http.Server | https.Server;
  paths: StewardPaths;
  config: StewardConfig;
  internalToken: string;
  auth: AuthManager;
  control: ControlManager;
  inventory: WindowInventory;
  relay: RelayEngine;
  agent: StewardAgent;
  store: AuditAndJournalStore;
  debugLog: DebugTraceLogger;
  evolution: SelfEvolutionEngine;
  scheduler: StewardScheduler;
  tasks: TaskOrchestrator;
  push: PushNotificationManager;
  vncProxy: VncProxyManager;
  screenStream: ScreenStreamManager;
  listen: () => Promise<{ port: number; url: string }>;
  close: () => Promise<void>;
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

  const control = new ControlManager(config.startupState, config.humanIdleResumeSeconds, {
    autoYieldOnHumanInput: config.autoYieldOnHumanInput,
    syntheticActivityDir: path.join(paths.homeDir, '.synthetic-activity'),
  });
  const store = new AuditAndJournalStore(paths);
  const debugLog = new DebugTraceLogger(paths);
  const runner = new ScriptRunner(paths, control);
  const contextEnricher = new WindowContextEnricher(() => config.projectRoots);
  const inventory = new WindowInventory(runner, {
    contextEnricher,
    onProjectObserved: (win) => {
      if (!win.projectPath) return;
      void store.upsertProjectMemory({
        name: win.projectName ?? path.basename(win.projectPath),
        projectPath: win.projectPath,
        tool: win.app,
        branch: win.gitBranch,
        rootEntries: win.rootEntries,
      });
    },
  });
  const relay = new RelayEngine(paths, runner, inventory, control, store, () => config.screenshots);
  const vncProxy = new VncProxyManager();
  const screenStream = new ScreenStreamManager(paths, options.streamBackendFactory);
  const hasActiveLiveView = () => vncProxy.getActiveViewerCount() > 0 || screenStream.getActiveViewerCount() > 0;

  let latestHealth: HostHealth = defaultHealth();
  const wsClients = new Set<WebSocket>();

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
      ? `/?task=${encodeURIComponent(taskId)}`
      : windowId
        ? `/?window=${encodeURIComponent(windowId)}`
        : '/';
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

  const tasks = new TaskOrchestrator(paths, control, inventory, relay, store, {
    executeTaskCheck: (ctx) => agent.runAutonomousTaskCheck(ctx),
    onTasksChanged: (all) => broadcast({ type: 'tasks', payload: all }),
    onTaskUpdated: (task) => broadcast({ type: 'task_updated', payload: task }),
    onChatMessage: (msg) => {
      agent.appendMessage(msg);
      broadcast({ type: 'chat_message', payload: msg });
    },
    onNotify: (kind, title, body, meta) => emitNotification(kind, title, body, meta?.windowId, meta?.taskId),
  });
  await tasks.load();

  agent = new StewardAgent(paths, control, runner, inventory, relay, store, {
    getConfig: () => config,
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
    listSchedules: () => scheduler.list(),
  }, debugLog);

  // Wire live events
  control.on('change', (status) => {
    console.log(
      `[steward-control] state=${status.state} humanActive=${status.humanActive} effectiveActing=${status.effectiveActing} idle=${status.humanIdleSeconds}s by=${status.updatedBy} autoYield=${status.autoYieldOnHumanInput}`,
    );
    broadcast({ type: 'control', payload: status });
  });

  inventory.on('update', (wins) => {
    broadcast({ type: 'windows', payload: wins });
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
  app.use(express.json({ limit: '2mb' }));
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
    latestHealth = base;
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
    const isSecure = req.secure || req.header('x-forwarded-proto') === 'https';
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
    res.json({
      ...control.getStatus(),
      paired: auth.isPaired(),
      pairingCode: auth.isPaired() ? null : auth.getPairingCode(),
      windowCount: inventory.getWindows().length,
      memoryFreePercent: latestHealth.memoryFreePercent,
      guardianLevel: latestHealth.guardianLevel,
      port: config.port,
    });
  });

  app.get('/internal/dashboard', requireInternal, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const audit = await store.readAuditLog(60);
    res.json({
      control: control.getStatus(),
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

  app.patch('/internal/config', requireInternal, async (req, res) => {
    try {
      const merged = StewardConfigSchema.parse({
        ...config,
        ...req.body,
        claude: { ...config.claude, ...(req.body?.claude ?? {}) },
        guardian: { ...config.guardian, ...(req.body?.guardian ?? {}) },
        evolution: { ...config.evolution, ...(req.body?.evolution ?? {}) },
        remoteAccess: { ...config.remoteAccess, ...(req.body?.remoteAccess ?? {}) },
        screenshots: { ...config.screenshots, ...(req.body?.screenshots ?? {}) },
      });
      config = await saveStewardConfig(paths, merged);
      control.setStartupState(config.startupState);
      control.setAutoYieldOnHumanInput(config.autoYieldOnHumanInput);
      res.json(config);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid config' });
    }
  });

  app.post('/internal/control/pause', requireInternal, async (_req, res) => {
    const status = control.pause('host');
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
      latestHealth = body.health;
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

        // Warn tier: agent relays memory reduction prompt into offending session if Active!
        if (ev.action === 'warn_agent_session') {
          emitNotification('memory_alert', 'Memory Warning', ev.reason);
          if (control.getStatus().effectiveActing && ev.processName) {
            const offendingWin = inventory.findWindowByApp(ev.processName) ?? inventory.getWindows().find((w) => w.isAgentApp);
            if (offendingWin) {
              void relay
                .relayToWindow(
                  offendingWin.id,
                  'you are using a lot of memory, keep working but reduce usage',
                  { liveViewActive: hasActiveLiveView(), actor: 'watchdog' },
                )
                .catch(() => undefined);
            }
          }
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

  // === Public Auth Endpoints (Private Network Only) ===
  app.get('/api/auth/status', (req, res) => {
    const token = getTokenFromReq(req);
    res.json({
      paired: auth.isPaired(),
      hasPasskey: auth.hasPasskey(),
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

  const resolveRpContext = (req: Request): { rpId: string; origin: string } => {
    const fwdHost = req.header('x-forwarded-host') || req.header('host');
    const rpId = (fwdHost || req.hostname || config.rpId).split(':')[0];
    const proto = req.header('x-forwarded-proto') || (req.secure ? 'https' : 'http');
    const origin = req.header('origin') || (fwdHost ? `${proto}://${fwdHost}` : config.rpOrigin);
    return { rpId, origin };
  };

  app.post('/api/auth/passkey/register/options', requireAuth, async (req, res) => {
    try {
      const { rpId } = resolveRpContext(req);
      const opts = await auth.beginPasskeyRegistration(rpId);
      res.json(opts);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start passkey registration' });
    }
  });

  app.post('/api/auth/passkey/register/verify', requireAuth, async (req, res) => {
    try {
      const { rpId, origin } = resolveRpContext(req);
      const out = await auth.finishPasskeyRegistration(req.body, rpId, origin);
      res.json(out);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Passkey registration failed' });
    }
  });

  app.post('/api/auth/passkey/auth/options', async (req, res) => {
    try {
      const { rpId } = resolveRpContext(req);
      const opts = await auth.beginPasskeyAuthentication(rpId);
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
      health: latestHealth,
      windows,
      screenBounds: inventory.getScreenBounds(),
      confirmations: store.listConfirmations(true),
      tasks: tasks.list(),
      schedules: scheduler.list(),
      vncConfigured: Boolean(config.vncPort),
    });
  });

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
    await store.logAudit({
      actor: 'phone',
      action: 'control_pause',
      summary: 'Paused Steward from phone (read-only mode)',
      outcome: 'ok',
      controlState: status.state,
    });
    res.json(status);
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
    const args = win.projectPath ? [String(win.pid), win.projectPath] : [String(win.pid)];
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
    const { message, liveViewActive } = (req.body ?? {}) as { message?: string; liveViewActive?: boolean };
    if (!message?.trim()) {
      res.status(400).json({ error: 'Message is required' });
      return;
    }
    try {
      const userMsg: ChatMessage = {
        id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        channel: `window:${id}`,
        role: 'user',
        markdown: message.trim(),
        timestamp: new Date().toISOString(),
      };
      agent.appendMessage(userMsg);
      broadcast({ type: 'chat_message', payload: userMsg });

      // Pure screenshot request from window chat: capture window screenshot directly without typing into agent
      if (/^(?:please\s+)?(?:take|send|show)(?:\s+me)?\s+(?:a\s+)?screenshot$/i.test(message.trim()) || /^screenshot$/i.test(message.trim())) {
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

      const shotIntent = detectScreenshotIntent(message.trim());
      const result = await relay.relayToWindow(id, message.trim(), {
        liveViewActive: Boolean(liveViewActive || hasActiveLiveView()),
        actor: 'phone',
        // For window chat, if the user asked for a single screenshot, watchForAgentReply
        // attaches the fresh screenshot once the agent responds; before/after captures immediately.
        screenshotMode: shotIntent === 'before_after' ? 'before_after' : 'none',
      });

      const stewardReply: ChatMessage = {
        id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        channel: `window:${id}`,
        role: 'steward',
        markdown: result.modalHandled
          ? `Delivered to **${result.app}**. _${result.modalHandled}_`
          : `Delivered to **${result.app}** (${result.delivered ? 'confirmed' : 'sent'}).`,
        timestamp: new Date().toISOString(),
        screenshots: result.screenshots,
        screenshotUrl: result.screenshotUrl,
        deliveryConfirmed: result.delivered,
      };
      agent.appendMessage(stewardReply);
      broadcast({ type: 'chat_message', payload: stewardReply });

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
      captureScreenshot?: boolean;
    };
    const allowedActions = new Set(['new-chat', 'list-chats', 'switch-chat', 'send-message', 'read-reply']);
    if (!body.action || !allowedActions.has(body.action)) {
      res.status(400).json({ ok: false, verified: false, error: 'Valid IDE action is required' });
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
        actor: 'phone',
      });

      // For send-message, also record in window channel history and watch for the live reply
      if (body.action === 'send-message' && body.message?.trim() && result.ok && result.verified) {
        const userMsg: ChatMessage = {
          id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          channel: `window:${id}`,
          role: 'user',
          markdown: body.message.trim(),
          timestamp: new Date().toISOString(),
        };
        agent.appendMessage(userMsg);
        broadcast({ type: 'chat_message', payload: userMsg });

        const confirmMsg: ChatMessage = {
          id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          channel: `window:${id}`,
          role: 'steward',
          markdown: `Delivered directly to **${result.app}** (verified).`,
          timestamp: new Date().toISOString(),
          screenshotUrl: result.screenshotUrl,
          deliveryConfirmed: true,
        };
        agent.appendMessage(confirmMsg);
        broadcast({ type: 'chat_message', payload: confirmMsg });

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

  // Live-frame compressed JPEG fallback (downscaled for low mobile bandwidth)
  app.get('/api/live-frame', requireAuth, async (req, res) => {
    const windowId = typeof req.query.windowId === 'string' && req.query.windowId ? req.query.windowId : undefined;
    const maxDim = Math.max(480, Math.min(1440, Number(req.query.maxDim ?? 960) || 960));
    const quality = Math.max(30, Math.min(85, Number(req.query.q ?? 62) || 62));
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

  // === General & Window Chat ===
  app.get('/api/chat', requireAuth, (req, res) => {
    const channel = typeof req.query.channel === 'string' ? req.query.channel : 'general';
    res.json({ messages: agent.getChatHistory(channel), activeRun: agent.getActiveRun(channel) });
  });

  app.post('/api/chat/cancel', requireAuth, (req, res) => {
    const { channel } = (req.body ?? {}) as { channel?: string };
    const ch = channel || 'general';
    const cancelled = agent.cancelRun(ch);
    res.json({ cancelled, channel: ch });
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
    } = (req.body ?? {}) as {
      message?: string;
      liveViewActive?: boolean;
      channel?: string;
      async?: boolean;
      taskContextId?: string;
      replyToMessageId?: string;
      selectedOptionIds?: string[];
      customAnswer?: string;
    };
    if (!message?.trim()) {
      res.status(400).json({ error: 'Message is required' });
      return;
    }
    const ch = channel || 'general';

    // If replying to an interactive question card, mark it answered in chat history
    let resolvedTaskId = taskContextId;
    if (replyToMessageId) {
      const answeredMsg = agent.markInteractivePromptAnswered(replyToMessageId, {
        selectedOptionIds,
        customAnswer,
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
      markdown: message.trim(),
      timestamp: new Date().toISOString(),
      referencedTaskIds: resolvedTaskId ? [resolvedTaskId] : undefined,
    };
    agent.appendMessage(userMsg);
    broadcast({ type: 'chat_message', payload: userMsg });

    // If the user answered a task's pending waiting_user question via chat, also record the decision on the task
    if (resolvedTaskId && (selectedOptionIds?.length || customAnswer)) {
      const targetTask = tasks.get(resolvedTaskId);
      if (targetTask?.pendingQuestion) {
        await tasks.answerQuestion(targetTask.id, {
          selectedOptionIds,
          customAnswer,
          runImmediately: false,
        });
      }
    }

    const executeTurn = async (): Promise<ChatMessage> => {
      const turn = await agent.handleRequest(message.trim(), {
        liveViewActive: Boolean(liveViewActive || hasActiveLiveView()),
        channel: ch,
        taskContextId: resolvedTaskId,
      });

      const replyMsg: ChatMessage = {
        id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
        channel: ch,
        role: 'steward',
        markdown: turn.markdown,
        timestamp: new Date().toISOString(),
        screenshots: turn.screenshots,
        screenshotUrl: turn.screenshotUrl,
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
      };
      agent.appendMessage(replyMsg);
      broadcast({ type: 'chat_message', payload: replyMsg });
      return replyMsg;
    };

    if (runAsync) {
      res.status(202).json({ accepted: true, userMessage: userMsg });
      void executeTurn().catch((err) => {
        const errText = err instanceof Error ? err.message : 'Request failed';
        const errMsg: ChatMessage = {
          id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          channel: ch,
          role: 'steward',
          markdown: `Request failed:\n\n\`\`\`\n${errText}\n\`\`\``,
          timestamp: new Date().toISOString(),
        };
        agent.appendMessage(errMsg);
        broadcast({ type: 'chat_message', payload: errMsg });
      });
      return;
    }

    try {
      const replyMsg = await executeTurn();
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

  // === Autonomous Tasks & Multi-Window Orchestration ===
  app.get('/api/tasks', requireAuth, (_req, res) => {
    res.json({ tasks: tasks.list() });
  });

  app.post('/api/tasks', requireAuth, async (req, res) => {
    const body = (req.body ?? {}) as Partial<CreateTaskInput> & { runImmediately?: boolean };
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
    res.json(updated);
  });

  app.post('/api/tasks/:id/answer', requireAuth, async (req, res) => {
    const { selectedOptionIds, customAnswer, runImmediately } = (req.body ?? {}) as {
      selectedOptionIds?: string[];
      customAnswer?: string;
      runImmediately?: boolean;
    };
    const updated = await tasks.answerQuestion(String(req.params.id), {
      selectedOptionIds,
      customAnswer,
      runImmediately,
    });
    if (!updated) {
      res.status(404).json({ error: 'Task not found' });
      return;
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
      const merged = StewardConfigSchema.parse({
        ...config,
        ...req.body,
        claude: { ...config.claude, ...(req.body?.claude ?? {}) },
        guardian: { ...config.guardian, ...(req.body?.guardian ?? {}) },
        evolution: { ...config.evolution, ...(req.body?.evolution ?? {}) },
        remoteAccess: { ...config.remoteAccess, ...(req.body?.remoteAccess ?? {}) },
        screenshots: { ...config.screenshots, ...(req.body?.screenshots ?? {}) },
      });
      config = await saveStewardConfig(paths, merged);
      control.setStartupState(config.startupState);
      control.setAutoYieldOnHumanInput(config.autoYieldOnHumanInput);
      res.json(config);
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

  const eventsWss = new WebSocketServer({ noServer: true });
  const vncWss = new WebSocketServer({ noServer: true });
  const streamWss = new WebSocketServer({ noServer: true });
  const wsAlive = new WeakMap<WebSocket, boolean>();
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
      eventsWss.handleUpgrade(req, socket, head, (ws) => {
        wsClients.add(ws);
        wsAlive.set(ws, true);
        ws.on('pong', () => wsAlive.set(ws, true));
        ws.on('close', () => wsClients.delete(ws));
        const snap: WsEvent = {
          type: 'snapshot',
          payload: {
            control: control.getStatus(),
            health: latestHealth,
            windows: inventory.getWindows(),
            confirmations: store.listConfirmations(true),
            activeRuns: agent.getActiveRuns(),
            tasks: tasks.list(),
            schedules: scheduler.list(),
          },
        };
        ws.send(JSON.stringify(snap));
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
      inventory.start(config.pollIntervalMs);
      scheduler.start(20_000);
      tasks.start(15_000);
      fallbackHealthTimer = setInterval(() => {
        void refreshLocalFallbackHealth();
      }, 5000);
      void refreshLocalFallbackHealth();
      // Keep Cloudflare Tunnel / mobile WebSockets alive and reap half-open dead sockets
      wsHeartbeatTimer = setInterval(() => {
        for (const ws of wsClients) {
          if (wsAlive.get(ws) === false) {
            wsClients.delete(ws);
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
      control.startIdleMonitor(
        {
          getIdleSeconds: async () => {
            const out = await runner.runOsScript('idle-time', [], 3000);
            const parsed = Number.parseFloat(out);
            return Number.isFinite(parsed) && parsed >= 0 ? parsed : 999;
          },
        },
        1500,
      );
    }

    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
    const proto = useHttps ? 'https' : 'http';
    return { port: actualPort, url: `${proto}://${config.host}:${actualPort}` };
  };

  const close = async (): Promise<void> => {
    if (fallbackHealthTimer) {
      clearInterval(fallbackHealthTimer);
      fallbackHealthTimer = null;
    }
    if (wsHeartbeatTimer) {
      clearInterval(wsHeartbeatTimer);
      wsHeartbeatTimer = null;
    }
    inventory.stop();
    scheduler.stop();
    tasks.stop();
    control.stopIdleMonitor();
    vncProxy.closeAll();
    screenStream.closeAll();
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
  };

  return {
    app,
    server,
    paths,
    config,
    internalToken,
    auth,
    control,
    inventory,
    relay,
    agent,
    store,
    debugLog,
    evolution,
    scheduler,
    tasks,
    push,
    vncProxy,
    screenStream,
    listen,
    close,
  };
}
