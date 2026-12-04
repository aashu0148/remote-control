import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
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
import { SelfEvolutionEngine } from './evolution.js';
import { WindowInventory } from './inventory.js';
import { PushNotificationManager } from './push.js';
import { RelayEngine } from './relay.js';
import { StewardScheduler } from './scheduler.js';
import { ScriptRunner } from './scripts-runner.js';
import { VncProxyManager } from './vnc-proxy.js';

export interface StewardHostOptions {
  homeDir?: string;
  repoRoot?: string;
  port?: number;
  host?: string;
  disableBackgroundLoops?: boolean;
  onQuit?: () => void;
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
  evolution: SelfEvolutionEngine;
  scheduler: StewardScheduler;
  push: PushNotificationManager;
  vncProxy: VncProxyManager;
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

  const control = new ControlManager(config.startupState, config.humanIdleResumeSeconds);
  const store = new AuditAndJournalStore(paths);
  const runner = new ScriptRunner(paths, control);
  const inventory = new WindowInventory(runner);
  const relay = new RelayEngine(paths, runner, inventory, control, store);
  const vncProxy = new VncProxyManager();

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
    kind: 'agent_waiting' | 'agent_finished' | 'agent_error' | 'memory_alert' | 'confirmation' | 'reminder' | 'review',
    title: string,
    body: string,
    windowId?: string,
  ) => {
    broadcast({
      type: 'notification',
      payload: { kind, title, body, windowId, timestamp: new Date().toISOString() },
    });
    void push.send({ kind, title, body, windowId, url: windowId ? `/?window=${encodeURIComponent(windowId)}` : '/' });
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
  );
  await scheduler.load();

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
      return { id: item.id, label: item.label, runAt: item.runAt };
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
  });

  // Wire live events
  control.on('change', (status) => {
    broadcast({ type: 'control', payload: status });
  });

  inventory.on('update', (wins) => {
    broadcast({ type: 'windows', payload: wins });
  });

  inventory.on('transition', (tr) => {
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
    res.json(control.getStatus());
  });

  app.get('/internal/status', requireInternal, (_req, res) => {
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
      config,
    });
  });

  app.post('/internal/windows/refresh', requireInternal, async (_req, res) => {
    const wins = await inventory.refresh(true);
    res.json({ windows: wins });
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
      });
      config = await saveStewardConfig(paths, merged);
      control.setStartupState(config.startupState);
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
                  { liveViewActive: vncProxy.getActiveViewerCount() > 0, actor: 'watchdog' },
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
    const windows = inventory.getWindows().length > 0 ? inventory.getWindows() : await inventory.refresh(false);
    res.json({
      control: control.getStatus(),
      health: latestHealth,
      windows,
      screenBounds: inventory.getScreenBounds(),
      confirmations: store.listConfirmations(true),
      vncConfigured: Boolean(config.vncPort),
    });
  });

  app.get('/api/health', requireAuth, (_req, res) => {
    res.json(latestHealth);
  });

  app.get('/api/control', requireAuth, (_req, res) => {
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

      const result = await relay.relayToWindow(id, message.trim(), {
        liveViewActive: Boolean(liveViewActive || vncProxy.getActiveViewerCount() > 0),
        actor: 'phone',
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
        deliveryConfirmed: result.delivered,
      };
      agent.appendMessage(stewardReply);
      broadcast({ type: 'chat_message', payload: stewardReply });

      // J5.3: watch target window asynchronously and stream the agent's reply once it responds
      const wantsScreenshot = /\bscreenshot\b/i.test(message);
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

  app.post('/api/windows/:id/screenshot', requireAuth, async (req, res) => {
    const id = String(req.params.id);
    try {
      const shot = await relay.takeScreenshot(id === 'fullscreen' ? undefined : id);
      await store.logAudit({
        actor: 'phone',
        action: 'screenshot',
        target: id,
        summary: `Captured screenshot for ${id}`,
        outcome: 'ok',
        controlState: control.getState(),
      });
      res.json(shot);
    } catch (err) {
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
        liveViewActive: vncProxy.getActiveViewerCount() > 0,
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
        liveViewActive: vncProxy.getActiveViewerCount() > 0,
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
    res.sendFile(fullPath);
  });

  // Live-frame JPEG/PNG fallback when VNC server isn't running on the host
  app.get('/api/live-frame', requireAuth, async (req, res) => {
    const windowId = typeof req.query.windowId === 'string' && req.query.windowId ? req.query.windowId : undefined;
    try {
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
    res.json({ messages: agent.getChatHistory(channel) });
  });

  app.post('/api/chat', requireAuth, async (req, res) => {
    const { message, liveViewActive, channel } = (req.body ?? {}) as {
      message?: string;
      liveViewActive?: boolean;
      channel?: string;
    };
    if (!message?.trim()) {
      res.status(400).json({ error: 'Message is required' });
      return;
    }
    const ch = channel || 'general';
    const userMsg: ChatMessage = {
      id: `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      channel: ch,
      role: 'user',
      markdown: message.trim(),
      timestamp: new Date().toISOString(),
    };
    agent.appendMessage(userMsg);
    broadcast({ type: 'chat_message', payload: userMsg });

    const turn = await agent.handleRequest(message.trim(), {
      liveViewActive: Boolean(liveViewActive || vncProxy.getActiveViewerCount() > 0),
      channel: ch,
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
    };
    agent.appendMessage(replyMsg);
    broadcast({ type: 'chat_message', payload: replyMsg });

    res.json(replyMsg);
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
      });
      config = await saveStewardConfig(paths, merged);
      control.setStartupState(config.startupState);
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
        ws.on('close', () => wsClients.delete(ws));
        const snap: WsEvent = {
          type: 'snapshot',
          payload: {
            control: control.getStatus(),
            health: latestHealth,
            windows: inventory.getWindows(),
            confirmations: store.listConfirmations(true),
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
      fallbackHealthTimer = setInterval(() => {
        void refreshLocalFallbackHealth();
      }, 5000);
      void refreshLocalFallbackHealth();
      control.startIdleMonitor(
        {
          getIdleSeconds: async () => {
            const out = await runner.runOsScript('idle-time', [], 3000);
            return Number(out) || 999;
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
    inventory.stop();
    scheduler.stop();
    control.stopIdleMonitor();
    vncProxy.closeAll();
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
    evolution,
    scheduler,
    push,
    vncProxy,
    listen,
    close,
  };
}
