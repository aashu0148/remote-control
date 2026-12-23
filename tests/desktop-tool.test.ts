import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDesktopTool } from '../packages/host/src/desktop-tool.js';
import { resolveStewardPaths } from '../packages/host/src/config.js';
import { ControlManager } from '../packages/host/src/control.js';
import { ScriptRunner } from '../packages/host/src/scripts-runner.js';
import { SessionContinuityStore } from '../packages/host/src/session-continuity.js';

describe('desktop access from read-only operator threads', () => {
  let home: string;
  beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-tool-')); });
  afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

  function options() {
    return {
      runner: { runOsScript: vi.fn(async () => '{"ok":true}') },
      guardEnv: { ...process.env, STEWARD_HOME: home },
      guardScriptPath: path.resolve('scripts/steward-tool-guard.mjs'),
      screenshotsDir: home, isActing: true, signal: new AbortController().signal,
    };
  }

  it('passes literal arguments through the guard and dispatcher, preserving nonzero receipts', async () => {
    const paths = resolveStewardPaths(home, home);
    const platform = process.platform === 'darwin' ? 'macos' : 'linux';
    const dir = path.join(paths.scriptsDir, platform);
    await fs.mkdir(dir, { recursive: true });
    await fs.copyFile('scripts/steward-os.sh', path.join(paths.scriptsDir, 'steward-os.sh'));
    await fs.writeFile(path.join(dir, 'hand-task.sh'), [
      '#!/usr/bin/env node',
      'const args = process.argv.slice(2);',
      'const ok = args[3] === "/demo";',
      'console.log(JSON.stringify({ok, args, verified:ok, delivered:ok, reason:ok ? undefined : "wrong_folder"}));',
      'process.exitCode = ok ? 0 : 1;',
    ].join('\n'), { mode: 0o755 });
    const runner = new ScriptRunner(paths, new ControlManager('active'));
    const opts = { ...options(), runner };
    const args = ['mac-42', "Check what's changed; $(echo test) && git status", '--repo', '/demo'];
    const sent = await runDesktopTool({ action: 'hand-task', args }, opts);
    expect(sent.success).toBe(true);
    expect(JSON.parse(sent.text)).toMatchObject({ args, delivered: true });
    args[3] = '/other';
    const refused = await runDesktopTool({ action: 'hand-task', args }, opts);
    expect(refused.success).toBe(false);
    expect(JSON.parse(refused.text)).toMatchObject({ reason: 'wrong_folder', delivered: false });
  });

  it('allows observation while paused and blocks mutations, cancellation and invalid input', async () => {
    const opts = { ...options(), isActing: false };
    expect((await runDesktopTool({ action: 'list-windows', args: [] }, opts)).success).toBe(true);
    for (const action of ['open-app', 'hand-task', 'batch-act', 'type-text', 'mouse-click', 'hotkey', 'close-app']) {
      expect((await runDesktopTool({ action, args: ['demo'] }, opts)).success).toBe(false);
    }
    opts.isActing = true;
    for (const input of [
      { action: '../run', args: [] }, { action: 'hand-task', args: ['--allow-project-mismatch'] },
      { action: 'chrome', args: [{}] }, { action: 'screenshot', args: ['/tmp/example.jpg'] },
      { action: 'hand-task', args: ['demo'], shell: true },
    ]) expect((await runDesktopTool(input, opts)).success).toBe(false);
    await runDesktopTool({ action: 'open-app', args: ['demo'] }, { ...opts, signal: AbortSignal.abort() });
    expect(opts.runner.runOsScript).toHaveBeenCalledTimes(1);
  });

  it('runs basic controls through one guard and treats failed JSON as failure even with exit zero', async () => {
    const opts = options();
    for (const [action, ...args] of [
      ['chrome', 'list-tabs'], ['read-window', '123', 'Demo', 'mac-42', '--no-ocr'],
      ['ide-action', 'read-reply', 'vscode', '123', 'Code', 'mac-42'],
      ['open-app', 'Calculator'], ['switch-window', 'mac-42'], ['close-app', 'Calculator'],
      ['batch-act', '[{"switchWindow":"mac-42"},{"read":true}]'], ['hotkey', 'cmd+t'],
      ['type-text', 'hello'], ['mouse-click', '100', '100'], ['inspect-ui', '123', 'mac-42'],
    ]) {
      expect((await runDesktopTool({ action, args }, opts)).success).toBe(true);
      expect(opts.runner.runOsScript).toHaveBeenLastCalledWith(action, args, expect.any(Number), expect.any(Object));
    }
    opts.runner.runOsScript.mockResolvedValueOnce('{"ok":false,"reason":"focus_lost"}');
    expect((await runDesktopTool({ action: 'batch-act', args: ['[]'] }, opts)).success).toBe(false);
  });

  it('rolls over legacy Codex sessions once and keeps the previous conversation summary', async () => {
    const meta = { cliKind: 'codex' as const, model: 'test', cwd: home };
    const old = { ...meta, sessionId: 'old', recentTurnSummaries: ['Selected demo'], updatedAt: new Date().toISOString() };
    await fs.writeFile(path.join(home, 'sessions.json'), JSON.stringify({ sessions: { general: old } }));
    const store = new SessionContinuityStore(home);
    const turn = store.resolveForTurn('general', meta);
    expect(turn.isResumed).toBe(false);
    expect(turn.carryOverSummary).toContain('Selected demo');
    store.recordCompletedTurn('general', { ...meta, sessionId: 'new', promptText: 'List windows', replyText: 'Demo' });
    await store.flush();
    expect(new SessionContinuityStore(home).resolveForTurn('general', meta).resumeSessionId).toBe('new');
  });
});
