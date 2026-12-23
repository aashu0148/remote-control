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

describe('Control State & Local Mac Input Isolation', () => {
  it('never switches control state or blocks acting when local Mac keyboard/mouse input occurs', () => {
    const control = new ControlManager('active', 60, {
      autoYieldOnHumanInput: true, // even if legacy option is passed true, auto-takeover must stay off
      syntheticGraceMs: 4000,
      handoffGraceMs: 4500,
    });

    const changeEvents: unknown[] = [];
    control.on('change', (status) => changeEvents.push(status));

    const t0 = 100_000;

    // Immediate and repeated physical Mac input (0s, 0.05s, 0.2s) well outside any grace window
    control.updateIdleSeconds(0, t0);
    control.updateIdleSeconds(0.05, t0 + 10_000);
    control.updateIdleSeconds(0.2, t0 + 30_000);

    const statusAfterInput = control.getStatus();
    expect(statusAfterInput.state).toBe('active');
    expect(statusAfterInput.humanActive).toBe(false);
    expect(statusAfterInput.effectiveActing).toBe(true);
    expect(statusAfterInput.autoYieldOnHumanInput).toBe(false);
    // Idle time is still recorded as informational telemetry
    expect(statusAfterInput.humanIdleSeconds).toBe(0);
    // Local input MUST NOT emit a control state change
    expect(changeEvents).toHaveLength(0);
    // Acting MUST remain permitted
    expect(() => control.assertCanAct()).not.toThrow();

    // Informational idle seconds update as Mac goes idle, still without emitting control changes
    control.updateIdleSeconds(42, t0 + 72_000);
    expect(control.getStatus().humanIdleSeconds).toBe(42);
    expect(control.getStatus().state).toBe('active');
    expect(control.getStatus().effectiveActing).toBe(true);
    expect(changeEvents).toHaveLength(0);

    // Only explicit Pause switches control to paused (read-only)
    control.pause('host');
    expect(control.getStatus().state).toBe('paused');
    expect(control.getStatus().effectiveActing).toBe(false);
    expect(changeEvents).toHaveLength(1);
    expect(() => control.assertCanAct()).toThrow(/paused/i);

    // Explicit Resume restores active control
    control.resume('phone', t0 + 80_000);
    expect(control.getStatus().state).toBe('active');
    expect(control.getStatus().effectiveActing).toBe(true);
    expect(changeEvents).toHaveLength(2);
    expect(() => control.assertCanAct()).not.toThrow();
  });

  it('keeps control active after explicit handoff even when fresh Mac input arrives after grace', () => {
    const control = new ControlManager('paused', 60, {
      syntheticGraceMs: 4000,
      handoffGraceMs: 4500,
    });

    const tResume = 200_000;
    control.resume('phone', tResume);
    expect(control.getStatus().state).toBe('active');
    expect(control.getStatus().humanActive).toBe(false);
    expect(control.getStatus().effectiveActing).toBe(true);

    // Residual input inside grace and genuine physical input long after grace both leave control active
    control.updateIdleSeconds(0.1, tResume + 1_500);
    control.updateIdleSeconds(0.2, tResume + 6_000);
    control.updateIdleSeconds(0.0, tResume + 60_000);
    expect(control.getStatus().state).toBe('active');
    expect(control.getStatus().humanActive).toBe(false);
    expect(control.getStatus().effectiveActing).toBe(true);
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

    // After the post-action grace window expires, low idle readings STILL never flip control state
    control.updateIdleSeconds(0.2, Date.now() + 5_500);
    expect(control.getStatus().humanActive).toBe(false);
    expect(control.getStatus().effectiveActing).toBe(true);
  });

  it('cleans up stale dead-PID external lease files without flipping control state', async () => {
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
    expect(control.getStatus().humanActive).toBe(false);
    expect(control.getStatus().effectiveActing).toBe(true);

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

    const p = runner.runOsScript('type-text', ['hello world'], 15000);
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

    // After grace expires, local Mac input STILL never takes control away from phone
    host.control.updateIdleSeconds(0.2, Date.now() + 5_500);
    expect(host.control.getStatus().humanActive).toBe(false);
    expect(host.control.getStatus().effectiveActing).toBe(true);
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

  it('keeps idle monitor purely informational and never flips control even with repeated 0s Mac input', async () => {
    const control = new ControlManager('active', 60, { syntheticGraceMs: 0, handoffGraceMs: 0 });
    const changes: unknown[] = [];
    control.on('change', (s) => changes.push(s));

    let pollCount = 0;
    control.startIdleMonitor(
      {
        getIdleSeconds: async () => {
          pollCount += 1;
          return pollCount % 2 === 1 ? 0.05 : 15;
        },
      },
      25,
    );

    try {
      await new Promise((r) => setTimeout(r, 110));
      expect(pollCount).toBeGreaterThanOrEqual(2);
      expect(control.getStatus().state).toBe('active');
      expect(control.getStatus().humanActive).toBe(false);
      expect(control.getStatus().effectiveActing).toBe(true);
      expect(changes).toHaveLength(0);
    } finally {
      control.stopIdleMonitor();
    }
  });

  it('only changes control state via explicit Pause/Resume (phone or Mac menu bar), ignoring legacy autoYieldOnHumanInput config', async () => {
    const homeDir = await makeTempDir('steward-manual-control-only-');
    // Pre-seed a legacy config.json with autoYieldOnHumanInput: true to prove upgrades cannot re-enable auto-takeover
    await fs.writeFile(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ startupState: 'paused', autoYieldOnHumanInput: true }, null, 2),
      'utf8',
    );
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);

    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '4321' });
    const token = pairRes.body.token as string;

    // Start active; autoYieldOnHumanInput is normalized to false even with legacy config.json
    host.control.resume('phone', Date.now() - 20_000);
    expect(host.control.getStatus().autoYieldOnHumanInput).toBe(false);
    expect(host.control.getStatus().state).toBe('active');
    expect(host.control.getStatus().effectiveActing).toBe(true);

    // Physical Mac input NEVER flips humanActive or disables effectiveActing
    host.control.updateIdleSeconds(0.1, Date.now() + 10_000);
    expect(host.control.getStatus().humanActive).toBe(false);
    expect(host.control.getStatus().effectiveActing).toBe(true);

    // Even if an older client attempts to PATCH autoYieldOnHumanInput: true, auto-takeover stays disabled
    const patchPhone = await request(host.app)
      .patch('/api/config')
      .set('Authorization', `Bearer ${token}`)
      .send({ autoYieldOnHumanInput: true });
    expect(patchPhone.status).toBe(200);
    expect(patchPhone.body.autoYieldOnHumanInput).toBe(false);

    const patchHost = await request(host.app)
      .patch('/internal/config')
      .set('x-steward-internal-token', host.internalToken)
      .send({ autoYieldOnHumanInput: true });
    expect(patchHost.status).toBe(200);
    expect(patchHost.body.autoYieldOnHumanInput).toBe(false);

    host.control.updateIdleSeconds(0.05, Date.now() + 30_000);
    expect(host.control.getStatus().humanActive).toBe(false);
    expect(host.control.getStatus().effectiveActing).toBe(true);

    // Explicit Pause from phone switches to paused (read-only)
    const pausePhone = await request(host.app)
      .post('/api/control/pause')
      .set('Authorization', `Bearer ${token}`);
    expect(pausePhone.status).toBe(200);
    expect(pausePhone.body.state).toBe('paused');
    expect(pausePhone.body.effectiveActing).toBe(false);

    // Explicit Resume from phone restores active control
    const resumePhone = await request(host.app)
      .post('/api/control/resume')
      .set('Authorization', `Bearer ${token}`);
    expect(resumePhone.status).toBe(200);
    expect(resumePhone.body.state).toBe('active');
    expect(resumePhone.body.effectiveActing).toBe(true);

    // Explicit Pause from Mac menu bar / internal endpoint switches to paused (read-only)
    const pauseHost = await request(host.app)
      .post('/internal/control/pause')
      .set('x-steward-internal-token', host.internalToken);
    expect(pauseHost.status).toBe(200);
    expect(pauseHost.body.state).toBe('paused');
    expect(pauseHost.body.effectiveActing).toBe(false);

    // Persisted config.json keeps autoYieldOnHumanInput = false
    const savedConfig = JSON.parse(await fs.readFile(host.paths.configPath, 'utf8')) as {
      autoYieldOnHumanInput?: boolean;
    };
    expect(savedConfig.autoYieldOnHumanInput).toBe(false);
  });

  it('prevents stale HTTP snapshots from overwriting newer active control state in the mobile PWA and ignores humanActive for read-only gating', () => {
    const activeFresh = {
      state: 'active' as const,
      humanActive: false,
      humanIdleSeconds: 120,
      effectiveActing: true,
      updatedAt: '2026-12-05T02:35:10.000Z',
      updatedBy: 'phone',
      startupState: 'paused' as const,
      autoYieldOnHumanInput: false,
    };

    const stalePaused = {
      ...activeFresh,
      state: 'paused' as const,
      effectiveActing: false,
      updatedAt: '2026-12-05T02:34:00.000Z',
      updatedBy: 'host',
    };

    // Stale snapshots arriving out-of-order MUST NOT revert the phone back to read-only
    const afterStalePaused = mergeControlStatus(activeFresh, stalePaused);
    expect(afterStalePaused).toBe(activeFresh);
    expect(isControlReadOnly(afterStalePaused)).toBe(false);

    // Even if a legacy payload sets humanActive: true while state === 'active', PWA does NOT treat it as read-only
    const activeWithHumanFlag = {
      ...activeFresh,
      humanActive: true,
      updatedAt: '2026-12-05T02:35:30.000Z',
    };
    expect(isControlReadOnly(activeWithHumanFlag)).toBe(false);

    // Newer explicit pause IS applied immediately
    const newerPaused = {
      ...stalePaused,
      updatedAt: '2026-12-05T02:36:00.000Z',
    };
    const afterNewerPaused = mergeControlStatus(activeFresh, newerPaused);
    expect(afterNewerPaused.state).toBe('paused');
    expect(isControlReadOnly(afterNewerPaused)).toBe(true);

    const newerResumed = {
      ...activeFresh,
      updatedAt: '2026-12-05T02:37:00.000Z',
      updatedBy: 'phone',
    };
    const afterResumed = mergeControlStatus(afterNewerPaused, newerResumed);
    expect(afterResumed.state).toBe('active');
    expect(isControlReadOnly(afterResumed)).toBe(false);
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
    // but exact ms content+4000 (now+4000) keeps synthetic suppression active!
    expect(control.isSyntheticSuppressed(now + 3500)).toBe(true);

    // After exact ms + 4000ms, synthetic suppression expires, while control state remains active
    expect(control.isSyntheticSuppressed(now + 5000)).toBe(false);
    control.updateIdleSeconds(0.2, now + 5000);
    expect(control.getStatus().humanActive).toBe(false);
    expect(control.getStatus().effectiveActing).toBe(true);
  });
});
