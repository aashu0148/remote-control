import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/index.js';
import { parseRoute, serializeRoute } from '../packages/pwa/src/router.js';
import { isVoiceStopCommand } from '../packages/pwa/src/components/VoiceInputButton.js';
// @ts-expect-error ESM .mjs guard helper
import { inspectReadOnlyBashCommand } from '../scripts/steward-tool-guard.mjs';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

// Minimal valid 1x1 PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

async function createMockStreamClaudeScript(dir: string, logPath: string): Promise<string> {
  const scriptPath = path.join(dir, 'claude');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
const resumeIdx = args.indexOf('--resume');
const modelIdx = args.indexOf('--model');
const sysIdx = args.indexOf('--append-system-prompt');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.once('line', (firstLine) => {
  let parsedLine = { raw: firstLine };
  try { parsedLine = JSON.parse(firstLine); } catch {}
  const record = {
    args,
    resumeSessionId: resumeIdx !== -1 ? args[resumeIdx + 1] : null,
    model: modelIdx !== -1 ? args[modelIdx + 1] : null,
    systemPrompt: sysIdx !== -1 ? args[sysIdx + 1] : '',
    stdinLines: [parsedLine],
  };
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(record) + '\\n', 'utf8');
  const sessionId = record.resumeSessionId || 'sess_live_e2e_101';
  const reply = 'Completed live turn (' + (record.resumeSessionId ? 'resumed' : 'fresh') + ')';
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model: record.model || 'sonnet' }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'assistant',
    session_id: sessionId,
    message: {
      model: record.model || 'sonnet',
      content: [{ type: 'text', text: reply }],
    },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionId,
    result: reply,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`;
  await fs.writeFile(scriptPath, script, { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
}

async function startLiveTestHost(): Promise<{
  runtime: StewardHostRuntime;
  url: string;
  token: string;
  claudeLogPath: string;
}> {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-live-e2e-'));
  tempDirs.push(homeDir);
  const claudeLogPath = path.join(homeDir, 'claude-invocations.jsonl');
  const mockClaudeBin = await createMockStreamClaudeScript(homeDir, claudeLogPath);

  await fs.writeFile(
    path.join(homeDir, 'config.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: 0,
      startupState: 'active',
      claude: {
        binary: mockClaudeBin,
        model: 'opus',
        inputFormat: 'stream-json',
        skipPermissions: true,
      },
      live: {
        modelSpeed: 'balanced',
        fastModel: 'sonnet',
        actionSpeed: 'balanced',
        verifyUiDelta: true,
        annotationsEnabled: true,
        handsFreeVoice: false,
      },
    }),
    'utf8',
  );

  const runtime = await createStewardHost({
    homeDir,
    port: 0,
    host: '127.0.0.1',
    disableBackgroundLoops: true,
  });

  const runner = (
    runtime.inventory as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }
  ).runner;
  vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string) => {
    if (action === 'list-windows') {
      return JSON.stringify([
        {
          id: 'mac-501',
          app: 'Google Chrome',
          bundleId: 'com.google.Chrome',
          pid: 5501,
          title: 'Steward Live Docs',
          x: 40,
          y: 40,
          width: 1280,
          height: 800,
          focused: true,
        },
      ]);
    }
    if (action === 'idle-time') return '999.0';
    return '{}';
  });

  const { url } = await runtime.listen();
  runtimes.push(runtime);

  const pairCode = runtime.auth.getPairingCode()!;
  const pairRes = await request(runtime.app)
    .post('/api/auth/pair')
    .send({ code: pairCode, passcode: 'LivePass2026!' })
    .expect(200);

  return {
    runtime,
    url,
    token: pairRes.body.token as string,
    claudeLogPath,
  };
}

function connectEventsWs(baseHttpUrl: string, token: string): {
  ws: WebSocket;
  events: Array<{ type: string; payload: unknown }>;
  waitForEvent: (predicate: (ev: { type: string; payload: unknown }) => boolean, timeoutMs?: number) => Promise<{ type: string; payload: unknown }>;
} {
  const wsUrl = `${baseHttpUrl.replace(/^http/, 'ws')}/ws/events?token=${encodeURIComponent(token)}`;
  const ws = new WebSocket(wsUrl);
  const events: Array<{ type: string; payload: unknown }> = [];
  const waiters = new Set<(ev: { type: string; payload: unknown }) => void>();

  ws.on('message', (raw) => {
    try {
      const parsed = JSON.parse(raw.toString('utf8')) as { type: string; payload: unknown };
      events.push(parsed);
      for (const fn of [...waiters]) fn(parsed);
    } catch {
      // ignore
    }
  });

  const waitForEvent = (
    predicate: (ev: { type: string; payload: unknown }) => boolean,
    timeoutMs = 5000,
  ) => {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<{ type: string; payload: unknown }>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(onEv);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS event (seen: ${events.map((e) => e.type).join(',')})`));
      }, timeoutMs);
      const onEv = (ev: { type: string; payload: unknown }) => {
        if (predicate(ev)) {
          clearTimeout(timer);
          waiters.delete(onEv);
          resolve(ev);
        }
      };
      waiters.add(onEv);
    });
  };

  return { ws, events, waitForEvent };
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

describe('Steward Live Engine End-to-End Integration', () => {
  it('syncs LiveConfig speed controls and "Show vs. Do" overlays across REST, internal banner API, and /ws/events', async () => {
    const { runtime, url, token } = await startLiveTestHost();
    const client = connectEventsWs(url, token);

    try {
      const snapEv = await client.waitForEvent((e) => e.type === 'snapshot');
      const snapPayload = snapEv.payload as { live?: { modelSpeed: string }; overlays?: unknown[] };
      expect(snapPayload.live?.modelSpeed).toBe('balanced');
      expect(snapPayload.overlays).toEqual([]);

      // 1. Add a "Show vs. Do" callout annotation via phone API (including 'cyan' color alignment)
      const addRes = await request(runtime.app)
        .post('/api/overlay')
        .set('Authorization', `Bearer ${token}`)
        .send({
          kind: 'box',
          x: 320,
          y: 180,
          width: 220,
          height: 56,
          label: 'Click Export CSV here',
          color: 'cyan',
          ttlMs: 12000,
        })
        .expect(200);
      expect(addRes.body.ok).toBe(true);
      expect(addRes.body.annotation.label).toBe('Click Export CSV here');
      expect(addRes.body.annotation.color).toBe('cyan');

      const overlayWs = await client.waitForEvent(
        (e) => e.type === 'overlay_updated' && Array.isArray(e.payload) && e.payload.length === 1,
      );
      expect((overlayWs.payload as Array<{ label: string }>)[0].label).toBe('Click Export CSV here');

      // 2. macOS StewardBanner polls /internal/overlay with x-steward-internal-token
      const bannerPoll = await request(runtime.app)
        .get('/internal/overlay')
        .set('x-steward-internal-token', runtime.internalToken)
        .expect(200);
      expect(bannerPoll.body.overlays).toHaveLength(1);
      expect(bannerPoll.body.overlays[0].kind).toBe('box');

      // 3. Update LiveConfig concurrently (rapid two-tap race test: modelSpeed + handsFreeVoice) and verify both persist
      await Promise.all([
        request(runtime.app)
          .patch('/api/config')
          .set('Authorization', `Bearer ${token}`)
          .send({ live: { modelSpeed: 'fast', actionSpeed: 'deliberate' } })
          .expect(200),
        request(runtime.app)
          .patch('/api/config')
          .set('Authorization', `Bearer ${token}`)
          .send({ live: { handsFreeVoice: true } })
          .expect(200),
      ]);
      expect(runtime.config.live.modelSpeed).toBe('fast');
      expect(runtime.config.live.actionSpeed).toBe('deliberate');
      expect(runtime.config.live.handsFreeVoice).toBe(true);

      const liveCfgWs = await client.waitForEvent((e) => e.type === 'live_config');
      expect((liveCfgWs.payload as { modelSpeed: string; actionSpeed: string }).modelSpeed).toBe('fast');

      // 4. Disabling annotationsEnabled clears active overlays automatically
      await request(runtime.app)
        .patch('/api/config')
        .set('Authorization', `Bearer ${token}`)
        .send({ live: { annotationsEnabled: false } })
        .expect(200);

      const afterDisable = await request(runtime.app)
        .get('/api/overlay')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(afterDisable.body.overlays).toEqual([]);
    } finally {
      client.ws.close();
    }
  });

  it('maintains warm multi-turn --resume continuity, routes fast vs deep models, injects inline Turn-0 images, and supports /api/chat/compact & /api/chat/reset', async () => {
    const { runtime, token, claudeLogPath } = await startLiveTestHost();

    // Upload a real PNG image attachment for Turn 1
    const uploadRes = await request(runtime.app)
      .post('/api/media/upload')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'dialog.png',
        mimeType: 'image/png',
        dataBase64: TINY_PNG.toString('base64'),
        width: 1,
        height: 1,
      })
      .expect(201);
    const mediaId = uploadRes.body.id as string;

    // Turn 1: short interactive prompt with image -> balanced mode selects fastModel ('sonnet') and injects inline base64 image
    const turn1 = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        channel: 'general',
        message: 'Click the Export button in this dialog',
        attachmentIds: [mediaId],
        async: false,
      })
      .expect(200);
    expect(turn1.body.markdown).toContain('Completed live turn (fresh)');

    // Turn 2: follow-up UI turn -> automatically resumes sess_live_e2e_101 via --resume!
    const turn2 = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        channel: 'general',
        message: 'Now scroll down and click Save',
        async: false,
      })
      .expect(200);
    expect(turn2.body.markdown).toContain('Completed live turn (resumed)');

    // Compact session via /api/chat/compact -> clears warm sessionId and carries forward compressed summary
    const compactRes = await request(runtime.app)
      .post('/api/chat/compact')
      .set('Authorization', `Bearer ${token}`)
      .send({ channel: 'general' })
      .expect(200);
    expect(compactRes.body.compacted).toBe(true);
    expect(compactRes.body.summary).toContain('Compacted Prior Session Context');

    // Turn 3: architectural prompt after compact -> balanced mode upgrades to primary 'opus' (invalidates/starts clean with carry-over summary)
    await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        channel: 'general',
        message: 'Design a refactor architecture and root cause investigation for the streaming module',
        async: false,
      })
      .expect(200);

    // Reset session via /api/chat/reset and verify Turn 4 runs fresh without --resume or carry-over
    const resetRes = await request(runtime.app)
      .post('/api/chat/reset')
      .set('Authorization', `Bearer ${token}`)
      .send({ channel: 'general', clearHistory: false })
      .expect(200);
    expect(resetRes.body.ok).toBe(true);

    await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        channel: 'general',
        message: 'Check battery status',
        async: false,
      })
      .expect(200);

    const rawLines = (await fs.readFile(claudeLogPath, 'utf8')).trim().split('\n');
    expect(rawLines).toHaveLength(4);
    const logs = rawLines.map((l) => JSON.parse(l) as {
      resumeSessionId: string | null;
      model: string | null;
      systemPrompt: string;
      stdinLines: Array<{ message?: { content?: unknown } }>;
    });

    // Turn 1: fresh session, fastModel 'sonnet', multimodal content array with inline image block
    expect(logs[0].resumeSessionId).toBeNull();
    expect(logs[0].model).toBe('sonnet');
    const turn1Content = logs[0].stdinLines[0]?.message?.content;
    expect(Array.isArray(turn1Content)).toBe(true);
    expect((turn1Content as Array<{ type: string }>).some((b) => b.type === 'image')).toBe(true);

    // Turn 2: warm --resume with sess_live_e2e_101
    expect(logs[1].resumeSessionId).toBe('sess_live_e2e_101');
    expect(logs[1].model).toBe('sonnet');

    // Turn 3: after /compact + architectural prompt -> fresh session on 'opus' with carry-over summary
    expect(logs[2].resumeSessionId).toBeNull();
    expect(logs[2].model).toBe('opus');
    expect(logs[2].systemPrompt).toContain('Compacted Prior Session Context');

    // Turn 4: after /reset -> completely clean session
    expect(logs[3].resumeSessionId).toBeNull();
    expect(logs[3].systemPrompt).not.toContain('Compacted Prior Session Context');
  });

  it('bridges mid-turn steward-tool-guard blocks to phone confirmation over /ws/events and aborts pending approvals immediately on Pause', async () => {
    const { runtime, url, token } = await startLiveTestHost();
    const client = connectEventsWs(url, token);
    const guardScript = path.resolve(process.cwd(), 'scripts/steward-tool-guard.mjs');
    const outsideTarget = path.join(os.homedir(), 'Desktop', 'steward-e2e-never-written.txt');

    const runGuard = (payload: Record<string, unknown>) =>
      new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [guardScript], {
          env: {
            ...process.env,
            STEWARD_HOME: runtime.paths.homeDir,
            STEWARD_PROJECT_ROOTS: runtime.paths.homeDir,
            STEWARD_APPROVAL_URL: `${url}/internal/tool-approval`,
            STEWARD_INTERNAL_TOKEN: runtime.internalToken,
            STEWARD_CHANNEL: 'general',
            STEWARD_ENFORCE_LIVE_PAUSE: '1',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf8');
        });
        child.on('close', (code) => resolve({ code, stderr }));
        child.stdin.write(JSON.stringify(payload));
        child.stdin.end();
      });

    try {
      await client.waitForEvent((e) => e.type === 'snapshot');

      // 1. Launch guard for a Write outside projectRoots -> waits for phone confirmation
      const guardPromise1 = runGuard({
        tool_name: 'Write',
        tool_input: { file_path: outsideTarget, content: 'hello' },
      });

      const confEv = await client.waitForEvent(
        (e) =>
          e.type === 'confirmation' &&
          (e.payload as { status?: string; commandOrTarget?: string }).status === 'pending' &&
          Boolean((e.payload as { commandOrTarget?: string }).commandOrTarget?.includes('steward-e2e-never-written.txt')),
      );
      const confId = (confEv.payload as { id: string }).id;

      // Approve from phone API
      await request(runtime.app)
        .post(`/api/confirmations/${confId}/resolve`)
        .set('Authorization', `Bearer ${token}`)
        .send({ approve: true })
        .expect(200);

      const res1 = await guardPromise1;
      expect(res1.code).toBe(0);

      // 2. Repeating the exact approved action on the same channel auto-approves from session cache
      const resCached = await runGuard({
        tool_name: 'Write',
        tool_input: { file_path: outsideTarget, content: 'hello again' },
      });
      expect(resCached.code).toBe(0);

      // 3. Different guarded action while user taps Pause -> immediately cancelled and blocked (exit code 2)
      const secondOutside = path.join(os.homedir(), 'Desktop', 'steward-e2e-paused-block.txt');
      const guardPromise2 = runGuard({
        tool_name: 'Edit',
        tool_input: { file_path: secondOutside },
      });

      await client.waitForEvent(
        (e) =>
          e.type === 'confirmation' &&
          (e.payload as { status?: string; commandOrTarget?: string }).status === 'pending' &&
          Boolean((e.payload as { commandOrTarget?: string }).commandOrTarget?.includes('steward-e2e-paused-block.txt')),
      );

      await request(runtime.app)
        .post('/api/control/pause')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      const res2 = await guardPromise2;
      expect(res2.code).toBe(2);
      expect(res2.stderr).toContain('BLOCKED_REQUIRES_PHONE_CONFIRMATION');

      // 4. In Paused read-only mode, read-only chrome/ide-action/menu-click --search are allowed while recipe run is blocked
      expect(inspectReadOnlyBashCommand('steward-os.sh chrome list-tabs')).toEqual([]);
      expect(inspectReadOnlyBashCommand('steward-os.sh ide-action read-reply cursor mac-101')).toEqual([]);
      expect(inspectReadOnlyBashCommand('steward-os.sh menu-click 123 "Dark" --search')).toEqual([]);
      expect(inspectReadOnlyBashCommand('steward-os.sh menu-click 123 "View > Dark"').length).toBeGreaterThan(0);

      const stewardOsScript = path.resolve(process.cwd(), 'scripts/steward-os.sh');
      const runStewardOs = (args: string[]) =>
        new Promise<{ code: number | null; stdout: string }>((resolve) => {
          const child = spawn('bash', [stewardOsScript, ...args], {
            env: {
              ...process.env,
              STEWARD_HOME: runtime.paths.homeDir,
              STEWARD_ENFORCE_LIVE_PAUSE: '1',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          child.stdout.on('data', (d: Buffer) => {
            stdout += d.toString('utf8');
          });
          child.on('close', (code) => resolve({ code, stdout }));
        });

      const listRecipesWhilePaused = await runStewardOs(['recipe', 'list']);
      expect(listRecipesWhilePaused.code).toBe(0);

      const runRecipeWhilePaused = await runStewardOs(['recipe', 'run', 'any-slug']);
      expect(runRecipeWhilePaused.code).toBe(3);
      expect(runRecipeWhilePaused.stdout).toContain('"reason":"steward_paused"');
    } finally {
      client.ws.close();
    }
  });

  it('serves the built mobile-only PWA shell, parses live-speed sheet routes, and enforces zero desktop breakpoints', async () => {
    const { runtime } = await startLiveTestHost();

    // Built PWA dist/index.html is served by the Express host
    const htmlRes = await request(runtime.app).get('/').expect(200);
    expect(htmlRes.text).toContain('viewport');
    expect(htmlRes.text).toContain('<div id="root">');

    // Router round-trips /live?sheet=live-speed and /chat?sheet=live-speed
    const parsedLive = parseRoute('/live', '?sheet=live-speed');
    expect(parsedLive.page.kind).toBe('live');
    expect(parsedLive.sheet?.kind).toBe('live-speed');
    expect(serializeRoute(parsedLive)).toBe('/live?sheet=live-speed');

    // Voice emergency stop commands match cleanly without false-positiving on normal commands
    expect(isVoiceStopCommand('stop')).toBe(true);
    expect(isVoiceStopCommand('Stop Steward!')).toBe(true);
    expect(isVoiceStopCommand('cancel that')).toBe(true);
    expect(isVoiceStopCommand('stop the docker container in terminal')).toBe(false);

    // Enforce AGENTS.md mobile-only rule across all new & touched PWA components
    const pwaFiles = [
      'packages/pwa/src/components/LiveOverlayLayer.tsx',
      'packages/pwa/src/components/LiveSpeedSheet.tsx',
      'packages/pwa/src/components/LiveView.tsx',
      'packages/pwa/src/components/LiveViewSheets.tsx',
      'packages/pwa/src/components/GeneralChat.tsx',
      'packages/pwa/src/components/VoiceInputButton.tsx',
      'packages/pwa/src/App.tsx',
    ];
    for (const rel of pwaFiles) {
      const src = await fs.readFile(path.resolve(process.cwd(), rel), 'utf8');
      expect(src, `${rel} must not contain desktop breakpoints or hover-only utilities`).not.toMatch(
        /\b(?:md|lg|xl|2xl|hover):/,
      );
    }

    const overlayLayerSrc = await fs.readFile(
      path.resolve(process.cwd(), 'packages/pwa/src/components/LiveOverlayLayer.tsx'),
      'utf8',
    );
    expect(overlayLayerSrc).toContain('cyan:');

    const liveViewLines = (
      await fs.readFile(path.resolve(process.cwd(), 'packages/pwa/src/components/LiveView.tsx'), 'utf8')
    ).split('\n').length;
    expect(liveViewLines).toBeLessThan(1000);
  });
});
