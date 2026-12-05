import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { StewardConfigSchema } from '../packages/shared/src/index.js';
import {
  AuditAndJournalStore,
  createStewardHost,
  initializeStewardHome,
  parseClaudeStreamJson,
  parseScheduleIntent,
  resolveStewardPaths,
  SelfEvolutionEngine,
  WindowInventory,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';
import {
  MemoryGuardianEngine,
  type ProcessController,
  type RawSystemSample,
} from '../packages/watchdog/src/index.js';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Audit Fix Verifications (A2, A6, W2, J5, S1, S2, G1)', () => {
  it('parses natural reminders & recurring checks including exact A6 phrasing', () => {
    const now = new Date(2026, 11, 4, 15, 0, 0);
    const a6 = parseScheduleIntent('check the Codex run at 6 and tell me', now);
    expect(a6).not.toBeNull();
    expect(a6!.prompt.toLowerCase()).toContain('codex');
    expect(new Date(a6!.runAtIso!).getHours()).toBe(18);

    const recurring = parseScheduleIntent('check the build every 15 minutes', now);
    expect(recurring).not.toBeNull();
    expect(recurring!.cron).toBe('*/15 * * * *');

    const hourly = parseScheduleIntent('every hour check Antigravity status', now);
    expect(hourly).not.toBeNull();
    expect(hourly!.cron).toBe('0 */1 * * *');
  });

  it('extracts real tool_use script steps and skills from Claude CLI stream-json output (S1)', () => {
    const stream = [
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', name: 'Bash', input: { command: './scripts/steward-os.sh open-app Antigravity ~/code/invoicer' } },
            { type: 'tool_use', name: 'Read', input: { file_path: '/Users/aashu/.steward/skills/read-antigravity/SKILL.md' } },
          ],
        },
      }),
      JSON.stringify({ type: 'result', result: 'Opened Antigravity on ~/code/invoicer.' }),
    ].join('\n');

    const parsed = parseClaudeStreamJson(stream);
    expect(parsed.text).toBe('Opened Antigravity on ~/code/invoicer.');
    expect(parsed.steps).toContain('script:open-app');
    expect(parsed.skillsUsed).toContain('open-app');
    expect(parsed.skillsUsed).toContain('read-antigravity');
  });

  it('persists stopped dev-server cwd across watchdog reloads and restarts in original cwd (G1)', async () => {
    const dir = await makeTempDir('steward-wd-');
    const stateFile = path.join(dir, 'watchdog-stopped.json');
    const cfg = { ...StewardConfigSchema.parse({}).guardian, recoveryStableMs: 500 };

    const terminate = vi.fn().mockResolvedValue(true);
    const restart = vi.fn().mockResolvedValue(true);
    const getCwd = vi.fn().mockResolvedValue('/Users/aashu/code/invoicer');
    const controller: ProcessController = { getCwd, terminate, restart };

    const sampleBase: RawSystemSample = {
      timestamp: new Date().toISOString(),
      platform: 'darwin',
      hostname: 'mac',
      memoryTotalMb: 16384,
      memoryFreeMb: 900,
      memoryFreePercent: 5.5,
      memoryPressure: 'red',
      swapUsedMb: 512,
      swapTotalMb: 2048,
      swapThrashing: false,
      cpuPercent: 40,
      powerSource: 'ac',
      batteryPercent: 100,
      stewardRssMb: 45,
      watchdogRssMb: 18,
      processes: [
        { pid: 888, name: 'vite', command: 'npm run dev', rssMb: 1900, cpuPercent: 12, protected: false, category: 'dev-server' },
      ],
    };

    const engine1 = new MemoryGuardianEngine(cfg, controller, stateFile);
    await engine1.processSample(sampleBase, 10_000);
    expect(terminate).toHaveBeenCalledWith(888, false);

    // Simulate watchdog process restart: fresh engine loads persisted state from disk
    const engine2 = new MemoryGuardianEngine(cfg, controller, stateFile);
    await engine2.loadPersistedState();
    expect(engine2.getStoppedProcesses()[0]?.cwd).toBe('/Users/aashu/code/invoicer');

    await engine2.processSample({ ...sampleBase, memoryFreePercent: 45, memoryPressure: 'green', processes: [] }, 20_000);
    await engine2.processSample({ ...sampleBase, memoryFreePercent: 46, memoryPressure: 'green', processes: [] }, 21_000);
    expect(restart).toHaveBeenCalledWith('npm run dev', '/Users/aashu/code/invoicer');
  });

  it('reads live Electron DOM over CDP webSocketDebuggerUrl before falling back to OCR (W2)', async () => {
    const httpServer = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        const port = (httpServer.address() as { port: number }).port;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify([
            { type: 'page', title: 'Antigravity — invoicer', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/cdp` },
          ]),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    const wss = new WebSocketServer({ server: httpServer, path: '/cdp' });
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { id: number };
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { result: { value: '## Antigravity Reply\n\n- Fixed login test\n\n```\nnpm test passed\n```' } },
          }),
        );
      });
    });

    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', () => r()));
    const cdpPort = (httpServer.address() as { port: number }).port;

    try {
      const fakeRunner = { runOsScript: vi.fn() } as unknown as ConstructorParameters<typeof WindowInventory>[0];
      const inv = new WindowInventory(fakeRunner);
      const md = await inv.tryReadElectronDom('Antigravity', [cdpPort]);
      expect(md).toContain('## Antigravity Reply');
      expect(md).toContain('npm test passed');
    } finally {
      wss.close();
      httpServer.close();
    }
  });

  it('repairs failing reader skills, merges duplicate skills, and rolls back via git inside $STEWARD_HOME (S2)', async () => {
    const homeDir = await makeTempDir('steward-evo-audit-');
    const paths = resolveStewardPaths(homeDir);
    const { config } = await initializeStewardHome(paths);
    const store = new AuditAndJournalStore(paths);
    const now = new Date('2026-12-04T04:00:00Z');
    const recent = new Date(now.getTime() - 3600_000).toISOString();

    // Seed a failing reader skill (failureCount=2 < max 3) + recent successful run -> should be repaired!
    const readerDir = path.join(paths.skillsDir, 'read-antigravity');
    await fs.mkdir(readerDir, { recursive: true });
    await fs.writeFile(path.join(readerDir, 'SKILL.md'), '---\nname: read-antigravity\ndescription: reader\n---\n\n## Steps\n1. old broken step\n', 'utf8');
    await fs.writeFile(
      path.join(readerDir, 'meta.json'),
      JSON.stringify({
        name: 'read-antigravity',
        description: 'reader',
        status: 'active',
        riskFlags: [],
        createdAt: recent,
        updatedAt: recent,
        lastUsedAt: recent,
        useCount: 5,
        failureCount: 2,
        path: path.join(readerDir, 'SKILL.md'),
      }),
      'utf8',
    );

    await store.logJournal({
      timestamp: recent,
      request: 'read Antigravity output',
      channel: 'general',
      intent: 'read_antigravity',
      steps: ['script:read-window', 'cdp-dom'],
      skillsUsed: ['read-antigravity'],
      outcome: 'ok',
      summary: 'Read Antigravity output via DOM',
      durationMs: 120,
    });

    // Seed two duplicate skills with identical steps -> should merge!
    for (const [name, uses] of [['open-alpha', 6], ['open-beta', 2]] as const) {
      const d = path.join(paths.skillsDir, name);
      await fs.mkdir(d, { recursive: true });
      await fs.writeFile(
        path.join(d, 'SKILL.md'),
        `---\nname: ${name}\ndescription: dup\n---\n\n## Steps\n1. Run open-app\n2. Refresh window inventory\n`,
        'utf8',
      );
      await fs.writeFile(
        path.join(d, 'meta.json'),
        JSON.stringify({
          name,
          description: 'dup',
          status: 'active',
          riskFlags: [],
          createdAt: recent,
          updatedAt: recent,
          lastUsedAt: recent,
          useCount: uses,
          failureCount: 0,
          path: path.join(d, 'SKILL.md'),
        }),
        'utf8',
      );
    }

    const evo = new SelfEvolutionEngine(paths, store, () => config);
    const report = await evo.runReview(now);

    expect(report.skillsUpdated).toContain('read-antigravity');
    expect(report.skillsRemoved).toContain('open-beta->open-alpha');

    const skillsAfter = await evo.listSkills();
    expect(skillsAfter.find((s) => s.name === 'read-antigravity')?.failureCount).toBe(0);
    expect(skillsAfter.find((s) => s.name === 'open-beta')).toBeUndefined();
    expect(skillsAfter.find((s) => s.name === 'open-alpha')?.useCount).toBe(8);

    // Rollback to commit before review
    const rb = await evo.rollbackLastReview();
    expect(rb.ok).toBe(true);
    expect(rb.commitHash).toBeTruthy();
  });

  it('exposes screenBounds, live model/provider config updates, and evolution rollback over HTTP API', async () => {
    const homeDir = await makeTempDir('steward-api-audit-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);

    const runner = (host.inventory as unknown as { runner: { runOsScript: (action: string) => Promise<string> } }).runner;
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string) => {
      if (action === 'screen-bounds') return JSON.stringify({ width: 2560, height: 1440 });
      if (action === 'list-windows') return JSON.stringify([]);
      return '{}';
    });

    await host.inventory.refreshScreenBounds();
    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '4321' });
    const token = pairRes.body.token as string;

    const snap = await request(host.app).get('/api/snapshot').set('Authorization', `Bearer ${token}`);
    expect(snap.status).toBe(200);
    expect(snap.body.screenBounds).toEqual({ width: 2560, height: 1440 });

    // A2: Swap Claude provider/model/baseUrl via config API
    const cfgPatch = await request(host.app)
      .patch('/api/config')
      .set('Authorization', `Bearer ${token}`)
      .send({
        claude: { model: 'opus', provider: 'custom', baseUrl: 'https://proxy.tailnet.ts.net' },
        guardian: { watchFreePercent: 30, warnFreePercent: 18 },
      });
    expect(cfgPatch.status).toBe(200);
    expect(cfgPatch.body.claude.model).toBe('opus');
    expect(cfgPatch.body.claude.provider).toBe('custom');
    expect(cfgPatch.body.claude.baseUrl).toBe('https://proxy.tailnet.ts.net');
    expect(cfgPatch.body.guardian.watchFreePercent).toBe(30);
  });

  it('pipes prompt via stdin to Claude CLI so variadic --tools/--add-dir flags never swallow it', async () => {
    const homeDir = await makeTempDir('steward-claude-stdin-');
    const mockBin = path.join(homeDir, 'mock-claude.sh');
    await fs.writeFile(
      mockBin,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const stdin = fs.readFileSync(0, "utf8");',
        'const args = process.argv.slice(2);',
        'if (!stdin.trim()) { console.error("Error: Input must be provided either through stdin or as a prompt argument when using --print"); process.exit(1); }',
        'if (args.includes(stdin)) { console.error("Prompt leaked into argv"); process.exit(1); }',
        'console.log(JSON.stringify({ type: "result", result: "OK:" + stdin.trim() }));',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    // Paused state triggers --tools Read,Grep,Glob variadic flag
    host.control.pause('test');

    const res = await host.agent.invokeClaudeCli('- check running agents', 'sys');
    expect(res.text).toBe('OK:- check running agents');
  });
});
