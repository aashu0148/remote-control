import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/index.js';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function startTestHost(vncPort = 5999): Promise<StewardHostRuntime> {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-e2e-'));
  tempDirs.push(homeDir);

  // Pre-seed config pointing to test VNC port & paused startup state
  await fs.writeFile(
    path.join(homeDir, 'config.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: 0,
      startupState: 'paused',
      vncHost: '127.0.0.1',
      vncPort,
    }),
    'utf8',
  );

  const runtime = await createStewardHost({
    homeDir,
    port: 0,
    host: '127.0.0.1',
    disableBackgroundLoops: true,
  });

  // Mock OS script execution deterministically for fast reliable E2E tests
  const runner = (runtime.inventory as unknown as { runner: { runOsScript: (action: string, args?: string[]) => Promise<string> } }).runner;
  const mockWindows = [
    {
      id: 'mac-101',
      app: 'Antigravity',
      bundleId: 'com.google.antigravity',
      pid: 4101,
      title: 'invoicer — workspace',
      x: 100,
      y: 80,
      width: 1100,
      height: 760,
      focused: true,
    },
    {
      id: 'mac-102',
      app: 'Codex',
      bundleId: 'com.openai.codex',
      pid: 4102,
      title: 'auth-refactor',
      x: 200,
      y: 120,
      width: 960,
      height: 700,
      focused: false,
    },
  ];
  let relayedMessages: string[] = [];

  vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
    // Preserve real control state enforcement!
    if (['focus-window', 'relay-message', 'open-app', 'close-app', 'mouse-click', 'type-text'].includes(action)) {
      runtime.control.assertCanAct();
      runtime.control.markSyntheticInput();
    }
    switch (action) {
      case 'list-windows':
        return JSON.stringify(mockWindows);
      case 'read-window': {
        const extra = relayedMessages.length > 0 ? `\nUser: ${relayedMessages[relayedMessages.length - 1]}\nFixing login test now...` : '';
        return JSON.stringify({
          source: 'accessibility',
          text: `## Login Test Failure\n\n- \`auth.test.ts:42\` expected 200, got 401\n\n\`\`\`ts\nexpect(res.status).toBe(200);\n\`\`\`\n\nDo you want me to patch the token expiry check? [y/n]${extra}`,
          dialogs: [],
        });
      }
      case 'relay-message':
        relayedMessages.push(args[2] ?? '');
        return JSON.stringify({ sent: true });
      case 'screenshot': {
        const outPath = args[0];
        // Tiny valid 1x1 PNG header
        const png = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          'base64',
        );
        await fs.writeFile(outPath, png);
        return outPath;
      }
      case 'open-app':
        return JSON.stringify({ ok: true, opened: true, pid: 4101, windowId: 'mac-101' });
      case 'close-app':
        return JSON.stringify({ closed: true });
      case 'idle-time':
        return '120.00';
      default:
        return '{}';
    }
  });

  runtimes.push(runtime);
  return runtime;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop()!;
    await rt.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true });
  }
});

describe('Steward Host End-to-End (Auth, Control States, Glance, Relay, V3 Screenshots, VNC Proxy, Watchdog IPC, Kill Switch)', () => {
  it('completes full pairing, read-only paused guard, active relay with before/after screenshots, human yield, reminders, destructive confirmation, VNC proxy, and quit kill-switch', async () => {
    // 1. Start mock VNC RFB TCP server
    const vncServer = net.createServer((sock) => {
      sock.write(Buffer.from('RFB 003.008\n'));
      sock.on('data', (chunk) => {
        if (chunk.toString('utf8').startsWith('RFB')) {
          sock.write(Buffer.from([1, 1])); // Security types reply
        }
      });
    });
    await new Promise<void>((r) => vncServer.listen(0, '127.0.0.1', () => r()));
    const vncPort = (vncServer.address() as net.AddressInfo).port;

    const host = await startTestHost(vncPort);
    const { port } = await host.listen();

    try {
      // Unauthenticated request rejected
      const unauthRes = await request(host.app).get('/api/snapshot');
      expect(unauthRes.status).toBe(401);

      // Pair with one-time code & passcode (M1, Security)
      const pairCode = host.auth.getPairingCode();
      const pairRes = await request(host.app)
        .post('/api/auth/pair')
        .send({ code: pairCode, passcode: '998877' });
      expect(pairRes.status).toBe(200);
      const token = pairRes.body.token as string;
      expect(token).toBeTruthy();

      // Verify Glance snapshot loads fast (< 2s NFR) and starts in Paused state
      const t0 = Date.now();
      const snapRes = await request(host.app)
        .get('/api/snapshot')
        .set('Authorization', `Bearer ${token}`);
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(snapRes.status).toBe(200);
      expect(snapRes.body.control.state).toBe('paused');
      expect(snapRes.body.windows.length).toBe(2);
      expect(snapRes.body.windows[0].app).toBe('Antigravity');

      // J3: Read window output works even while Paused (read-only!) and preserves Markdown + detects waiting_for_input
      const outRes = await request(host.app)
        .get('/api/windows/mac-101/output')
        .set('Authorization', `Bearer ${token}`);
      expect(outRes.status).toBe(200);
      expect(outRes.body.source).toBe('accessibility');
      expect(outRes.body.markdown).toContain('```ts');
      expect(outRes.body.status).toBe('waiting_for_input');

      // C2 / Paused state invariant: mutating relay is strictly BLOCKED (423) while Paused
      const blockedRelay = await request(host.app)
        .post('/api/windows/mac-101/relay')
        .set('Authorization', `Bearer ${token}`)
        .send({ message: 'fix the login test' });
      expect(blockedRelay.status).toBe(423);
      expect(blockedRelay.body.code).toBe('PAUSED');

      // Remote resume from phone (J7, C2)
      const resumeRes = await request(host.app)
        .post('/api/control/resume')
        .set('Authorization', `Bearer ${token}`);
      expect(resumeRes.status).toBe(200);
      expect(resumeRes.body.state).toBe('active');
      expect(resumeRes.body.effectiveActing).toBe(true);

      // J5 / R1 / V3: Active routine relay succeeds & confirms delivery WITHOUT spamming before/after screenshots
      const tRelay = Date.now();
      const relayRes = await request(host.app)
        .post('/api/windows/mac-101/relay')
        .set('Authorization', `Bearer ${token}`)
        .send({ message: 'fix the failing login test, and keep memory low', liveViewActive: false });
      expect(Date.now() - tRelay).toBeLessThan(3000);
      expect(relayRes.status).toBe(200);
      expect(relayRes.body.delivered).toBe(true);
      expect(relayRes.body.screenshots).toBeUndefined();
      expect(relayRes.body.screenshotUrl).toBeUndefined();

      // Explicit before/after request DOES capture and return compressed before/after screenshots
      const relayBeforeAfterRes = await request(host.app)
        .post('/api/windows/mac-101/relay')
        .set('Authorization', `Bearer ${token}`)
        .send({ message: 'patch the test and show before and after screenshots', liveViewActive: false });
      expect(relayBeforeAfterRes.status).toBe(200);
      expect(relayBeforeAfterRes.body.delivered).toBe(true);
      expect(relayBeforeAfterRes.body.screenshots.beforeUrl).toMatch(/^\/api\/screenshots\/shot_.*\.webp$/);
      expect(relayBeforeAfterRes.body.screenshots.afterUrl).toMatch(/^\/api\/screenshots\/shot_.*\.webp$/);

      // Verify screenshot artifact is actually downloadable with immutable cache header
      const shotRes = await request(host.app)
        .get(relayBeforeAfterRes.body.screenshots.afterUrl)
        .set('Authorization', `Bearer ${token}`);
      expect(shotRes.status).toBe(200);
      expect(shotRes.headers['content-type']).toContain('image/webp');
      expect(shotRes.headers['cache-control']).toContain('immutable');

      // Local Mac input MUST NEVER take control away from the phone; only explicit Pause does
      host.control.updateIdleSeconds(0.4, Date.now() + 5000);
      expect(host.control.getStatus().state).toBe('active');
      expect(host.control.getStatus().humanActive).toBe(false);
      expect(host.control.getStatus().effectiveActing).toBe(true);
      const activeDuringMacInput = await request(host.app)
        .post('/api/windows/mac-101/relay')
        .set('Authorization', `Bearer ${token}`)
        .send({ message: 'still works while Mac is touched' });
      expect(activeDuringMacInput.status).toBe(200);

      // Explicit Pause from Mac menu bar DOES pause control and blocks relays
      const hostPauseRes = await request(host.app)
        .post('/internal/control/pause')
        .set('x-steward-internal-token', host.internalToken);
      expect(hostPauseRes.status).toBe(200);
      expect(hostPauseRes.body.state).toBe('paused');
      const pausedRelayAfterHostPause = await request(host.app)
        .post('/api/windows/mac-101/relay')
        .set('Authorization', `Bearer ${token}`)
        .send({ message: 'blocked by explicit pause' });
      expect(pausedRelayAfterHostPause.status).toBe(423);
      expect(pausedRelayAfterHostPause.body.code).toBe('PAUSED');

      // Explicit Resume restores active control
      const resumeAgainRes = await request(host.app)
        .post('/api/control/resume')
        .set('Authorization', `Bearer ${token}`);
      expect(resumeAgainRes.status).toBe(200);
      expect(resumeAgainRes.body.effectiveActing).toBe(true);

      // J6: Reminder & Open App via General Chat + Destructive Gate + J8 Away Summary
      const remRes = await request(host.app)
        .post('/api/chat')
        .set('Authorization', `Bearer ${token}`)
        .send({ message: 'remind me in 20 minutes to check the Codex run' });
      expect(remRes.status).toBe(200);
      expect(remRes.body.markdown).toContain('Scheduled check/reminder');

      const openRes = await request(host.app)
        .post('/api/chat')
        .set('Authorization', `Bearer ${token}`)
        .send({ message: 'open Antigravity on a new folder called invoicer' });
      expect(openRes.status).toBe(200);
      expect(openRes.body.markdown).toContain('Antigravity');

      const destructiveRes = await request(host.app)
        .post('/api/chat')
        .set('Authorization', `Bearer ${token}`)
        .send({ message: 'git push origin main --force' });
      expect(destructiveRes.status).toBe(200);
      expect(destructiveRes.body.confirmationId).toBeTruthy();

      const summaryRes = await request(host.app)
        .post('/api/chat')
        .set('Authorization', `Bearer ${token}`)
        .send({ message: 'summarize everything since I left' });
      expect(summaryRes.status).toBe(200);
      expect(summaryRes.body.markdown).toContain('Summary Since You Left');

      // V2: Authenticated WebSocket VNC proxy low-latency handshake (< 500ms target)
      const vncLatencyMs = await new Promise<number>((resolve, reject) => {
        const start = Date.now();
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/vnc?token=${encodeURIComponent(token)}`);
        ws.on('message', (data) => {
          const text = data.toString('utf8');
          if (text.startsWith('RFB 003.008')) {
            const elapsed = Date.now() - start;
            ws.close();
            resolve(elapsed);
          }
        });
        ws.on('error', reject);
      });
      expect(vncLatencyMs).toBeLessThan(500);

      // Watchdog IPC report + internal banner control auth check
      const badBanner = await request(host.app).get('/internal/control');
      expect(badBanner.status).toBe(403);

      const goodBanner = await request(host.app)
        .get('/internal/control')
        .set('x-steward-internal-token', host.internalToken);
      expect(goodBanner.status).toBe(200);
      expect(goodBanner.body.state).toBe('active');

      const guardianReport = await request(host.app)
        .post('/internal/guardian/report')
        .set('x-steward-internal-token', host.internalToken)
        .send({
          events: [
            {
              level: 'warn',
              action: 'warn_agent_session',
              processName: 'Antigravity',
              pid: 4101,
              reason: 'Warn: 13% free',
              timestamp: new Date().toISOString(),
            },
          ],
        });
      expect(guardianReport.status).toBe(200);

      // M6: Audit log captured every action
      const auditRes = await request(host.app)
        .get('/api/audit')
        .set('Authorization', `Bearer ${token}`);
      expect(auditRes.status).toBe(200);
      expect(auditRes.body.entries.length).toBeGreaterThanOrEqual(6);

      // C3: Quitting host ends all remote access immediately
      const quitRes = await request(host.app)
        .post('/api/control/quit')
        .set('Authorization', `Bearer ${token}`);
      expect(quitRes.status).toBe(200);
      expect(quitRes.body.state).toBe('quit');

      // Wait briefly for close() and verify server is unreachable
      await new Promise((r) => setTimeout(r, 180));
      await expect(fetch(`http://127.0.0.1:${port}/api/auth/status`)).rejects.toThrow();

      // Footprint NFR: Steward process stays far under 1 GB (1024 MB)
      const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
      expect(rssMb).toBeLessThan(1024);
    } finally {
      vncServer.close();
    }
  });
});
