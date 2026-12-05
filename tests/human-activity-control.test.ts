import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ControlManager,
  createStewardHost,
  isSyntheticInputBashCommand,
  ScriptRunner,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';
import { isControlReadOnly, mergeControlStatus } from '../packages/pwa/src/controlSync.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Human Activity Detection & Synthetic Input Suppression', () => {
  it('suppresses humanActive throughout long-running in-flight synthetic actions and during post-action settling', () => {
    const control = new ControlManager('active', 60, {
      syntheticGraceMs: 4000,
      handoffGraceMs: 4500,
    });

    const t0 = 100_000;
    const finish = control.beginSyntheticAction(t0);

    // Even 12 seconds into a slow relay-message typing action (> grace window),
    // OS idle readings of 0.05s MUST NOT trigger humanActive.
    control.updateIdleSeconds(0.05, t0 + 2_000);
    expect(control.getStatus().humanActive).toBe(false);
    control.updateIdleSeconds(0.02, t0 + 12_000);
    expect(control.getStatus().humanActive).toBe(false);
    expect(control.getStatus().effectiveActing).toBe(true);

    // Finish the synthetic action at t0 + 12_500 -> grace runs until t0 + 16_500
    finish(t0 + 12_500);

    // Inside post-action settling window (t0 + 15_500 < t0 + 16_500): ignored
    control.updateIdleSeconds(0.2, t0 + 15_500);
    expect(control.getStatus().humanActive).toBe(false);

    // Right after grace ends (t0 + 16_700), a lingering OS event whose inferred timestamp
    // (16_700 - 800 = 15_900 <= 16_500) fell inside the settling window is STILL ignored!
    control.updateIdleSeconds(0.8, t0 + 16_700);
    expect(control.getStatus().humanActive).toBe(false);

    // Real physical keyboard/mouse input strictly AFTER the settling window
    // (17_500 - 300 = 17_200 > 16_500) DOES yield control.
    control.updateIdleSeconds(0.3, t0 + 17_500);
    expect(control.getStatus().humanActive).toBe(true);
    expect(control.getStatus().effectiveActing).toBe(false);
  });

  it('does not bounce control back to laptop after explicit handoff unless fresh physical input arrives after grace', () => {
    const control = new ControlManager('paused', 60, {
      syntheticGraceMs: 4000,
      handoffGraceMs: 4500,
    });

    const tResume = 200_000;
    control.resume('phone', tResume);
    expect(control.getStatus().state).toBe('active');
    expect(control.getStatus().humanActive).toBe(false);

    // Residual/pre-handoff input or input inside handoff grace is ignored
    control.updateIdleSeconds(0.1, tResume + 1_500);
    expect(control.getStatus().humanActive).toBe(false);

    // At tResume + 5_000, an event from 1.2s earlier (tResume + 3_800 <= tResume + 4_500) is ignored
    control.updateIdleSeconds(1.2, tResume + 5_000);
    expect(control.getStatus().humanActive).toBe(false);

    // Genuine fresh physical input after handoff grace (tResume + 6_000 - 200 = tResume + 5_800 > tResume + 4_500)
    control.updateIdleSeconds(0.2, tResume + 6_000);
    expect(control.getStatus().humanActive).toBe(true);
  });

  it('tracks out-of-process steward-os.sh mutating actions via $STEWARD_HOME/.synthetic-activity leases', async () => {
    const homeDir = await makeTempDir('steward-syn-home-');
    const repoDir = await makeTempDir('steward-syn-repo-');
    const osSubdir = process.platform === 'darwin' ? 'macos' : 'linux';
    const scriptsDir = path.join(repoDir, 'scripts');
    const osDir = path.join(scriptsDir, osSubdir);
    await fs.mkdir(osDir, { recursive: true });

    // Copy the real steward-os.sh dispatcher into the temp repo
    const realDispatcher = path.resolve(import.meta.dirname, '../scripts/steward-os.sh');
    const tempDispatcher = path.join(scriptsDir, 'steward-os.sh');
    await fs.copyFile(realDispatcher, tempDispatcher);
    await fs.chmod(tempDispatcher, 0o755);

    // Create a mock mutating relay-message.sh that signals readiness and waits for release
    const readyFile = path.join(homeDir, 'relay-ready');
    const releaseFile = path.join(homeDir, 'relay-release');
    const relayScript = path.join(osDir, 'relay-message.sh');
    await fs.writeFile(
      relayScript,
      [
        '#!/usr/bin/env bash',
        `touch "${readyFile}"`,
        `while [[ ! -f "${releaseFile}" ]]; do sleep 0.02; done`,
        'echo \'{"sent":true}\'',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const activityDir = path.join(homeDir, '.synthetic-activity');
    const control = new ControlManager('active', 60, {
      syntheticGraceMs: 4000,
      syntheticActivityDir: activityDir,
    });

    // Launch steward-os.sh DIRECTLY (simulating Claude CLI Bash tool bypassing ScriptRunner!)
    const childPromise = execFileAsync(tempDispatcher, ['relay-message', '123', 'Antigravity', 'hello'], {
      env: { ...process.env, STEWARD_HOME: homeDir },
    });

    try {
      // Wait deterministically until the child script is actively executing
      for (let i = 0; i < 150; i++) {
        try {
          await fs.access(readyFile);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      expect(control.isSyntheticSuppressed()).toBe(true);
      control.updateIdleSeconds(0.05);
      expect(control.getStatus().humanActive).toBe(false);
    } finally {
      await fs.writeFile(releaseFile, 'go\n', 'utf8');
    }

    const { stdout } = await childPromise;
    expect(stdout.trim()).toBe('{"sent":true}');

    // Active lease file must be cleaned up on exit, while `last` marker remains for post-action grace
    const filesAfter = await fs.readdir(activityDir);
    expect(filesAfter.some((f) => f.startsWith('active.'))).toBe(false);
    expect(filesAfter).toContain('last');

    // Immediately after subprocess exit, low idle readings remain suppressed
    control.updateIdleSeconds(0.1);
    expect(control.getStatus().humanActive).toBe(false);

    // After the post-action grace window expires, genuine physical input is detected again
    control.updateIdleSeconds(0.2, Date.now() + 5_500);
    expect(control.getStatus().humanActive).toBe(true);
  });

  it('cleans up stale dead-PID external lease files so detection never gets stuck', async () => {
    const homeDir = await makeTempDir('steward-stale-lease-');
    const activityDir = path.join(homeDir, '.synthetic-activity');
    await fs.mkdir(activityDir, { recursive: true });

    // Create a fake lease for a non-existent PID
    const deadLease = path.join(activityDir, 'active.999999.1234');
    await fs.writeFile(deadLease, '', 'utf8');

    const control = new ControlManager('active', 60, {
      syntheticGraceMs: 4000,
      syntheticActivityDir: activityDir,
    });

    control.updateIdleSeconds(0.2, Date.now() + 5_000);
    expect(control.getStatus().humanActive).toBe(true);

    const remaining = await fs.readdir(activityDir);
    expect(remaining).not.toContain('active.999999.1234');
  });

  it('holds an in-flight lease throughout ScriptRunner.runOsScript mutating calls', async () => {
    const homeDir = await makeTempDir('steward-runner-home-');
    const repoDir = await makeTempDir('steward-runner-repo-');
    const osSubdir = process.platform === 'darwin' ? 'macos' : 'linux';
    const scriptsDir = path.join(repoDir, 'scripts');
    const osDir = path.join(scriptsDir, osSubdir);
    await fs.mkdir(osDir, { recursive: true });

    await fs.copyFile(path.resolve(import.meta.dirname, '../scripts/steward-os.sh'), path.join(scriptsDir, 'steward-os.sh'));
    await fs.chmod(path.join(scriptsDir, 'steward-os.sh'), 0o755);
    await fs.writeFile(
      path.join(osDir, 'type-text.sh'),
      ['#!/usr/bin/env bash', 'sleep 0.25', 'echo ok'].join('\n') + '\n',
      { mode: 0o755 },
    );

    const control = new ControlManager('active', 60, {
      syntheticGraceMs: 100, // deliberately tiny grace to prove in-flight lease (not grace) suppresses mid-action!
      syntheticActivityDir: path.join(homeDir, '.synthetic-activity'),
    });
    const runner = new ScriptRunner(
      {
        homeDir,
        repoRoot: repoDir,
        scriptsDir,
      } as ConstructorParameters<typeof ScriptRunner>[0],
      control,
    );

    const p = runner.runOsScript('type-text', ['hello world'], 5000);
    await new Promise((r) => setTimeout(r, 150)); // > 100ms grace, still running!
    control.updateIdleSeconds(0.01);
    expect(control.getStatus().humanActive).toBe(false);
    await p;
  });

  it('classifies synthetic OS Bash commands accurately and suppresses during Claude CLI Bash tool execution', async () => {
    expect(isSyntheticInputBashCommand('/repo/scripts/steward-os.sh relay-message 101 Antigravity "hi"')).toBe(true);
    expect(isSyntheticInputBashCommand('/repo/scripts/steward-os.sh mouse-click 200 300')).toBe(true);
    expect(isSyntheticInputBashCommand('/repo/scripts/steward-os.sh focus-window 101 Cursor')).toBe(true);
    expect(isSyntheticInputBashCommand('/repo/scripts/steward-os.sh hotkey cmd+k')).toBe(true);
    expect(isSyntheticInputBashCommand('native/macos/bin/steward-helper type "hello" --enter')).toBe(true);
    expect(isSyntheticInputBashCommand('osascript -e \'tell application "Cursor" to activate\'')).toBe(true);
    expect(isSyntheticInputBashCommand('open -a "Google Chrome"')).toBe(true);

    // Passive/read-only commands must NOT be classified as synthetic OS input
    expect(isSyntheticInputBashCommand('git status')).toBe(false);
    expect(isSyntheticInputBashCommand('npm test')).toBe(false);
    expect(isSyntheticInputBashCommand('/repo/scripts/steward-os.sh list-windows')).toBe(false);
    expect(isSyntheticInputBashCommand('/repo/scripts/steward-os.sh idle-time')).toBe(false);
    expect(isSyntheticInputBashCommand('/repo/scripts/steward-os.sh read-window 101')).toBe(false);

    // End-to-end with mock Claude CLI streaming a slow steward-os.sh Bash tool call
    const homeDir = await makeTempDir('steward-cli-syn-');
    const releaseCliFile = path.join(homeDir, 'cli-release');
    const mockBin = path.join(homeDir, 'mock-claude.mjs');
    await fs.writeFile(
      mockBin,
      [
        '#!/usr/bin/env node',
        'import fs from "node:fs";',
        'fs.readFileSync(0, "utf8");',
        'console.log(JSON.stringify({',
        '  type: "assistant",',
        '  message: {',
        '    content: [{',
        '      type: "tool_use",',
        '      id: "toolu_relay_1",',
        '      name: "Bash",',
        '      input: { command: "./scripts/steward-os.sh relay-message 101 Antigravity \\"build and test\\"" }',
        '    }]',
        '  }',
        '}));',
        `const releasePath = ${JSON.stringify(releaseCliFile)};`,
        'const poll = setInterval(() => {',
        '  if (!fs.existsSync(releasePath)) return;',
        '  clearInterval(poll);',
        '  console.log(JSON.stringify({',
        '    type: "user",',
        '    message: { content: [{ type: "tool_result", tool_use_id: "toolu_relay_1", content: "{\\"sent\\":true}" }] }',
        '  }));',
        '  console.log(JSON.stringify({ type: "result", result: "Relayed to Antigravity." }));',
        '}, 20);',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.control.resume('phone', Date.now() - 20_000); // well past initial handoff grace

    let sawToolStart!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      sawToolStart = resolve;
    });

    const cliPromise = host.agent.invokeClaudeCli('tell Antigravity to build and test', 'sys', 1, true, {
      onUpdate: (u) => {
        if (u.phase === 'tool') sawToolStart();
      },
    });

    try {
      await toolStarted;
      // Mid-tool-call, OS reports 0.05s idle -> MUST stay false because tool lease is active!
      host.control.updateIdleSeconds(0.05);
      expect(host.control.getStatus().humanActive).toBe(false);
    } finally {
      await fs.writeFile(releaseCliFile, 'go\n', 'utf8');
    }

    const out = await cliPromise;
    expect(out.text).toBe('Relayed to Antigravity.');

    // Immediately after tool finishes, still inside settling grace -> stays false
    host.control.updateIdleSeconds(0.1);
    expect(host.control.getStatus().humanActive).toBe(false);

    // After grace expires, real physical input yields normally
    host.control.updateIdleSeconds(0.2, Date.now() + 5_500);
    expect(host.control.getStatus().humanActive).toBe(true);
  });

  it('touches .synthetic-activity/last in steward-tool-guard.mjs before allowing mutating OS Bash calls', async () => {
    const homeDir = await makeTempDir('steward-guard-syn-');
    const guardScript = path.resolve(import.meta.dirname, '../scripts/steward-tool-guard.mjs');
    const payload = JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: './scripts/steward-os.sh relay-message 101 Cursor "run tests"' },
    });

    await new Promise<void>((resolve, reject) => {
      const child = execFile(process.execPath, [guardScript], {
        env: { ...process.env, STEWARD_HOME: homeDir },
      }, (err) => {
        if (err) reject(err);
        else resolve();
      });
      child.stdin?.end(payload);
    });

    const lastPath = path.join(homeDir, '.synthetic-activity', 'last');
    const stat = await fs.stat(lastPath);
    expect(stat.mtimeMs).toBeGreaterThan(Date.now() - 5_000);
  });

  it('ignores tainted idle samples when a synthetic action overlaps an in-flight async idle-time poll', async () => {
    const control = new ControlManager('active', 60, { syntheticGraceMs: 4000 });
    let resolveSample!: (val: number) => void;
    let pollCount = 0;

    control.startIdleMonitor(
      {
        getIdleSeconds: () =>
          new Promise<number>((resolve) => {
            pollCount += 1;
            if (pollCount === 1) {
              resolveSample = resolve;
            } else {
              resolve(999);
            }
          }),
      },
      40,
    );

    try {
      // Wait for first poll to start
      await new Promise((r) => setTimeout(r, 60));
      expect(pollCount).toBe(1);

      // Synthetic action runs while poll #1 is still waiting for idle-time to return
      const release = control.beginSyntheticAction();
      release();

      // Poll #1 now resolves with 0.05s (from the synthetic action!) -> must be ignored as tainted
      resolveSample(0.05);
      await new Promise((r) => setTimeout(r, 40));
      expect(control.getStatus().humanActive).toBe(false);
    } finally {
      control.stopIdleMonitor();
    }
  });

  it('supports disabling automatic detection via autoYieldOnHumanInput config API so control only changes manually', async () => {
    const homeDir = await makeTempDir('steward-autoyield-off-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);

    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '4321' });
    const token = pairRes.body.token as string;

    // Start active with default autoYieldOnHumanInput = true
    host.control.resume('phone', Date.now() - 20_000);
    expect(host.control.getStatus().autoYieldOnHumanInput).toBe(true);

    // Physical input flips humanActive = true when enabled
    host.control.updateIdleSeconds(0.2);
    expect(host.control.getStatus().humanActive).toBe(true);

    // Turn auto-detection OFF via PATCH /api/config
    const patchOff = await request(host.app)
      .patch('/api/config')
      .set('Authorization', `Bearer ${token}`)
      .send({ autoYieldOnHumanInput: false });
    expect(patchOff.status).toBe(200);
    expect(patchOff.body.autoYieldOnHumanInput).toBe(false);

    // Turning auto-detection off immediately clears humanActive so phone regains control
    expect(host.control.getStatus().autoYieldOnHumanInput).toBe(false);
    expect(host.control.getStatus().humanActive).toBe(false);
    expect(host.control.getStatus().effectiveActing).toBe(true);

    // Subsequent low idle readings NEVER auto-revert control to laptop
    host.control.updateIdleSeconds(0.05, Date.now() + 30_000);
    expect(host.control.getStatus().humanActive).toBe(false);
    expect(host.control.getStatus().effectiveActing).toBe(true);

    // Manual pause still works normally
    const pauseRes = await request(host.app)
      .post('/api/control/pause')
      .set('Authorization', `Bearer ${token}`);
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.state).toBe('paused');
    expect(pauseRes.body.effectiveActing).toBe(false);

    // Persisted in config.json
    const savedConfig = JSON.parse(await fs.readFile(host.paths.configPath, 'utf8')) as {
      autoYieldOnHumanInput?: boolean;
    };
    expect(savedConfig.autoYieldOnHumanInput).toBe(false);

    // Re-enabling via internal config endpoint restores automatic detection
    const patchOn = await request(host.app)
      .patch('/internal/config')
      .set('x-steward-internal-token', host.internalToken)
      .send({ autoYieldOnHumanInput: true });
    expect(patchOn.status).toBe(200);
    expect(patchOn.body.autoYieldOnHumanInput).toBe(true);
    host.control.resume('phone', Date.now() - 20_000);
    host.control.updateIdleSeconds(0.2);
    expect(host.control.getStatus().humanActive).toBe(true);
  });

  it('prevents stale HTTP snapshots from overwriting newer active control state in the mobile PWA', () => {
    const activeFresh = {
      state: 'active' as const,
      humanActive: false,
      humanIdleSeconds: 120,
      effectiveActing: true,
      updatedAt: '2026-12-05T02:35:10.000Z',
      updatedBy: 'phone',
      startupState: 'paused' as const,
      autoYieldOnHumanInput: true,
    };

    const staleHumanYield = {
      ...activeFresh,
      humanActive: true,
      humanIdleSeconds: 0,
      effectiveActing: false,
      updatedAt: '2026-12-05T02:35:04.000Z',
      updatedBy: 'idle',
    };

    const stalePaused = {
      ...activeFresh,
      state: 'paused' as const,
      effectiveActing: false,
      updatedAt: '2026-12-05T02:34:00.000Z',
      updatedBy: 'host',
    };

    // Stale snapshots arriving out-of-order MUST NOT revert the phone back to read-only / Take Back
    const afterStaleYield = mergeControlStatus(activeFresh, staleHumanYield);
    expect(afterStaleYield).toBe(activeFresh);
    expect(isControlReadOnly(afterStaleYield)).toBe(false);

    const afterStalePaused = mergeControlStatus(activeFresh, stalePaused);
    expect(afterStalePaused).toBe(activeFresh);

    // Newer host transitions ARE applied immediately
    const newerYield = {
      ...staleHumanYield,
      updatedAt: '2026-12-05T02:36:00.000Z',
    };
    const afterNewerYield = mergeControlStatus(activeFresh, newerYield);
    expect(afterNewerYield.humanActive).toBe(true);
    expect(isControlReadOnly(afterNewerYield)).toBe(true);

    const newerCleared = {
      ...activeFresh,
      updatedAt: '2026-12-05T02:37:00.000Z',
      updatedBy: 'idle',
    };
    const afterCleared = mergeControlStatus(afterNewerYield, newerCleared);
    expect(afterCleared.humanActive).toBe(false);
    expect(isControlReadOnly(afterCleared)).toBe(false);
  });

  it('serves /api/control, /api/snapshot, and /internal/control with Cache-Control: no-store', async () => {
    const homeDir = await makeTempDir('steward-nostore-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);

    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '4321' });
    const token = pairRes.body.token as string;

    const ctrlRes = await request(host.app)
      .get('/api/control')
      .set('Authorization', `Bearer ${token}`);
    expect(ctrlRes.status).toBe(200);
    expect(ctrlRes.headers['cache-control']).toContain('no-store');

    const snapRes = await request(host.app)
      .get('/api/snapshot')
      .set('Authorization', `Bearer ${token}`);
    expect(snapRes.status).toBe(200);
    expect(snapRes.headers['cache-control']).toContain('no-store');

    const internalRes = await request(host.app)
      .get('/internal/control')
      .set('x-steward-internal-token', host.internalToken);
    expect(internalRes.status).toBe(200);
    expect(internalRes.headers['cache-control']).toContain('no-store');
  });

  it('honors numeric epoch-ms timestamps written inside .synthetic-activity/last by steward-helper', async () => {
    const homeDir = await makeTempDir('steward-helper-marker-');
    const activityDir = path.join(homeDir, '.synthetic-activity');
    await fs.mkdir(activityDir, { recursive: true });

    const now = Date.now();
    const lastPath = path.join(activityDir, 'last');
    await fs.writeFile(lastPath, `${now}\n`, 'utf8');
    // Simulate a coarse filesystem mtime rounded back 2 seconds while file contents hold exact ms
    const pastSec = (now - 2000) / 1000;
    await fs.utimes(lastPath, pastSec, pastSec);

    const control = new ControlManager('active', 60, {
      syntheticGraceMs: 4000,
      syntheticActivityDir: activityDir,
    });

    // At now + 3500ms, mtime+4000 would have already expired (now+2000),
    // but exact ms content+4000 (now+4000) keeps suppression active!
    control.updateIdleSeconds(0.1, now + 3500);
    expect(control.getStatus().humanActive).toBe(false);

    // After exact ms + 4000ms, real physical input triggers humanActive
    control.updateIdleSeconds(0.2, now + 5000);
    expect(control.getStatus().humanActive).toBe(true);
  });
});
