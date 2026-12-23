// Explicit opt-in. Only the specified VS Code window may be activated.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';

const [flag, project, fault, ...extra] = process.argv.slice(2);
if (process.platform !== 'darwin' || flag !== '--live' || !/^[\w.-]{2,70}$/.test(project ?? '')
    || (fault && fault !== '--deny-first') || extra.length) {
  console.error('On macOS use --live PROJECT [--deny-first] to bring that open VS Code project forward.');
  process.exit(2);
}

const { createStewardHost } = await import('../packages/host/dist/index.js');
const homeDir = await mkdtemp(path.join(tmpdir(), 'steward-live-focus-'));
let host;
try {
  await writeFile(path.join(homeDir, 'config.json'), JSON.stringify({
    host: '127.0.0.1', port: 0, startupState: 'active', projectRoots: [homeDir],
  }));
  host = await createStewardHost({ homeDir, disableBackgroundLoops: true, host: '127.0.0.1', port: 0 });
  assert(await host.helperDaemon.ensureStarted(), 'Native helper unavailable');
  host.agent.executeClaudeTurn = async () => assert.fail('Unexpected model fallback');
  const windows = await host.inventory.refresh(false);
  const candidates = windows.filter(w => ['Code', 'Visual Studio Code'].includes(w.app)
    && (path.basename(w.projectPath ?? '') === project || w.title.split(/\s+[—-]\s+/).includes(project)));
  assert.equal(candidates.length, 1, 'Expected a unique VS Code project');
  const [target] = candidates;
  const before = windows.find(w => w.focused);
  if (fault) assert(!target.focused, 'Start on another window to test the fallback');

  const runner = host.inventory.runner;
  const run = runner.runOsScript.bind(runner);
  const focus = runner.focusViaHelper.bind(runner);
  let attempts = 0;
  let alternatives = 0;
  runner.runOsScript = async (action, ...args) => {
    if (action === 'list-windows') return run(action, ...args);
    assert.equal(action, 'focus-window');
    assert.equal(args[0][2], target.id);
    assert.equal(Number(args[0][0]), target.pid);
    assert.equal(++attempts, 1);
    if (fault) throw new Error('Operation not permitted (injected)');
    return run(action, ...args);
  };
  runner.focusViaHelper = async (pid, id, bundle) => {
    assert.equal(id, target.id);
    assert.equal(pid, target.pid);
    assert.equal(++alternatives, 1);
    return focus(pid, id, bundle);
  };
  const session = await request(host.app).post('/api/auth/pair')
    .send({ code: host.auth.getPairingCode(), passcode: '223344' });
  assert(session.body.token, 'Could not pair with the isolated host');
  const message = `Can you make the VS Code for ${project.replaceAll('-', ' ')} in front right now?`;
  const start = performance.now();
  const { body: result } = await request(host.app).post('/api/chat')
    .set('Authorization', `Bearer ${session.body.token}`)
    .send({ message, channel: 'general', async: false }).expect(200);
  const ms = Math.round(performance.now() - start);
  // Independent of both the in-memory window list and the host's helper socket.
  const observed = JSON.parse(execFileSync('native/macos/bin/steward-helper', ['list-windows'], {
    encoding: 'utf8', env: { ...process.env, STEWARD_HELPER_NO_SOCKET: '1' }, timeout: 8000,
  }));
  const active = observed.find(w => w.focused && w.onCurrentSpace && !w.minimized && !w.hidden);
  assert.equal(active?.id, target.id);
  assert.equal(active.pid, target.pid);
  assert.equal(attempts, 1);
  assert(result.steps.includes('focus-window'));
  const incident = (await host.store.readAuditLog()).find(e => e.action === 'focus_window_recovery');
  if (fault) {
    assert.equal(alternatives, 1);
    assert.equal(incident?.details?.recovered, true);
  }
  console.log({ ms, attempts, alternatives, startSpace: before?.spaceIndex, endSpace: active.spaceIndex,
    verified: true, recoveryLogged: incident?.details?.recovered === true });
} finally {
  await host?.close();
  await rm(homeDir, { recursive: true, force: true });
}
