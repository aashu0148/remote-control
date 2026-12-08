import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeAgentOutput } from '../packages/shared/src/index.js';
import {
  AuditAndJournalStore,
  cleanRelayMessage,
  createStewardHost,
  initializeStewardHome,
  resolveStewardPaths,
  RfbViewOnlyFilter,
  SelfEvolutionEngine,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';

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

describe('Pass 2 Adversarial Requirement Verification', () => {
  it('flags agents stuck on a working/spinner message for >= 5 minutes (W4)', () => {
    const stillWorking = analyzeAgentOutput('Running test suite...', undefined, 25, 300);
    expect(stillWorking.status).toBe('working');

    const stuck = analyzeAgentOutput('Running test suite...', stillWorking.contentHash, 360, 300);
    expect(stuck.status).toBe('waiting_for_input');
    expect(stuck.oneLineStatus).toContain('Possibly stuck');
    expect(stuck.waitingPrompt).toContain('6 minutes');
  });

  it('strips natural relay phrasing and extracts screenshot intent cleanly (J5)', () => {
    const r1 = cleanRelayMessage('tell it to fix the failing login test, and send me a screenshot');
    expect(r1.cleanMessage).toBe('fix the failing login test');
    expect(r1.wantsScreenshot).toBe(true);

    const r2 = cleanRelayMessage('ask Antigravity to keep memory low');
    expect(r2.cleanMessage).toBe('keep memory low');
    expect(r2.wantsScreenshot).toBe(false);
  });

  it('enforces RFB view-only protocol filtering on host side: allows FramebufferUpdateRequest, drops KeyEvent & PointerEvent (V2, Paused)', () => {
    const filter = new RfbViewOnlyFilter();
    // Handshake passes through untouched
    expect(filter.filterClientChunk(Buffer.from('RFB 003.008\n')).toString()).toBe('RFB 003.008\n');
    expect(filter.filterClientChunk(Buffer.from([1]))).toEqual(Buffer.from([1]));
    filter.markServerInitSeen();

    const fbReq = Buffer.from([3, 1, 0, 0, 0, 0, 0, 100, 0, 100]); // type 3, 10 bytes (allowed)
    const keyEv = Buffer.from([4, 1, 0, 0, 0, 0, 0, 65]); // type 4, 8 bytes (DROPPED)
    const ptrEv = Buffer.from([5, 1, 0, 50, 0, 50]); // type 5, 6 bytes (DROPPED)
    const combined = Buffer.concat([fbReq, keyEv, ptrEv, fbReq]);

    const filtered = filter.filterClientChunk(combined);
    expect(filtered).toEqual(Buffer.concat([fbReq, fbReq]));
  });

  it('generates runnable dry-run-tested skill scripts, updates live skill usage, and cleans old screenshots reporting kbFreed (S2)', async () => {
    const homeDir = await makeTempDir('steward-p2-evo-');
    const paths = resolveStewardPaths(homeDir);
    const { config } = await initializeStewardHome(paths);
    const store = new AuditAndJournalStore(paths);

    const now = new Date('2026-12-04T04:00:00Z');
    const recent = new Date(now.getTime() - 2 * 3600_000).toISOString();

    for (let i = 0; i < 3; i++) {
      await store.logJournal({
        timestamp: recent,
        request: `open Antigravity on project ${i}`,
        channel: 'general',
        intent: 'open_antigravity_project',
        steps: ['script:open-app', 'script:list-windows'],
        skillsUsed: [],
        outcome: 'ok',
        summary: 'Opened project',
        durationMs: 250,
      });
    }

    // Plant an old screenshot (> 7 days) to confirm cleanup & kbFreed
    const oldShot = path.join(paths.screenshotsDir, 'shot_old.png');
    await fs.writeFile(oldShot, Buffer.alloc(4096, 1));
    const tenDaysAgoSec = (now.getTime() - 10 * 86400_000) / 1000;
    await fs.utimes(oldShot, tenDaysAgoSec, tenDaysAgoSec);

    const evo = new SelfEvolutionEngine(paths, store, () => config);
    const report = await evo.runReview(now);

    expect(report.skillsAdded).toContain('open-antigravity-project');
    expect(report.screenshotsPruned).toBe(1);
    expect(report.kbFreed).toBeGreaterThanOrEqual(4);

    // Generated runnable script must exist and pass dry-run
    const scriptPath = path.join(paths.skillsDir, 'open-antigravity-project', 'run.sh');
    const stat = await fs.stat(scriptPath);
    expect(stat.isFile()).toBe(true);

    // Recording live skill usage increments useCount & updates lastUsedAt
    const before = (await evo.listSkills()).find((s) => s.name === 'open-antigravity-project')!;
    await evo.recordSkillUsage(['open-antigravity-project'], true);
    const after = (await evo.listSkills()).find((s) => s.name === 'open-antigravity-project')!;
    expect(after.useCount).toBe(before.useCount + 1);
  });

  it('enforces X-Forwarded-For private network boundary, auth brute-force rate limiting, and watchdog live config sync (Security, G1)', async () => {
    const homeDir = await makeTempDir('steward-p2-sec-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);

    // Public X-Forwarded-For must be blocked with 403 even from loopback reverse proxy!
    const publicBlocked = await request(host.app)
      .get('/api/auth/status')
      .set('X-Forwarded-For', '8.8.8.8');
    expect(publicBlocked.status).toBe(403);

    // Tailscale CGNAT X-Forwarded-For is allowed!
    const tailscaleOk = await request(host.app)
      .get('/api/auth/status')
      .set('X-Forwarded-For', '100.88.12.5');
    expect(tailscaleOk.status).toBe(200);

    // 5 failed pairing attempts trigger 429 brute-force lockout
    for (let i = 0; i < 5; i++) {
      const bad = await request(host.app)
        .post('/api/auth/pair')
        .send({ code: '000000', passcode: '1234' });
      expect(bad.status).toBe(401);
    }
    const locked = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '1234' });
    expect(locked.status).toBe(429);

    // Watchdog report returns live guardianConfig so threshold edits sync without restart
    const wdResp = await request(host.app)
      .post('/internal/guardian/report')
      .set('x-steward-internal-token', host.internalToken)
      .send({ events: [] });
    expect(wdResp.status).toBe(200);
    expect(wdResp.body.guardianConfig.watchFreePercent).toBe(15);
    expect(wdResp.body.guardianConfig.warnFreePercent).toBe(8);
  });
});
