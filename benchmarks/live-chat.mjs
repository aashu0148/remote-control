// Opt in to paid production-model calls on a disposable Calculator instance.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';

if (process.platform !== 'darwin' || process.argv.length !== 3 || process.argv[2] !== '--live') {
  console.error('On macOS use --live with Calculator closed. Uses Codex and the real desktop.');
  process.exit(2);
}
const helper = (...args) => JSON.parse(execFileSync('native/macos/bin/steward-helper', args, {
  encoding: 'utf8', timeout: 8000, env: { ...process.env, STEWARD_HELPER_NO_SOCKET: '1' },
}));
const stopped = () => spawnSync('/usr/bin/pgrep', ['-x', 'Calculator']).status === 1;
assert(stopped(), 'Calculator already running');
// The isolated host disables background polling. Enable its production RPC transport explicitly.
process.env.STEWARD_CODEX_APP_SERVER = '1';
const { createStewardHost } = await import('../packages/host/dist/index.js');
const homeDir = await mkdtemp(path.join(tmpdir(), 'steward-live-chat-'));
let host, owned;
const results = [];
try {
  await writeFile(path.join(homeDir, 'config.json'), JSON.stringify({
    host: '127.0.0.1', port: 0, startupState: 'active', projectRoots: [homeDir],
    claude: { binary: 'codex', timeoutMs: 30000, maxRunMs: 60000 },
  }));
  host = await createStewardHost({ homeDir, disableBackgroundLoops: true, host: '127.0.0.1', port: 0 });
  assert(await host.helperDaemon.ensureStarted());
  await Promise.all([host.inventory.refresh(false), host.agent.awaitWarmActiveAgentDaemon()]);
  const session = await request(host.app).post('/api/auth/pair')
    .send({ code: host.auth.getPairingCode(), passcode: '223344' }).expect(200);
  assert(session.body.token);
  const turn = async (name, message) => {
    const wallStart = Date.now();
    const start = performance.now();
    const { body } = await request(host.app).post('/api/chat')
      .set('Authorization', 'Bearer ' + session.body.token)
      .send({ message, channel: 'general', async: false }).expect(200);
    const ms = Math.round(performance.now() - start);
    const model = (await host.store.readAuditLog()).some(e =>
      e.action === 'claude_cli_request' && e.target === message.slice(0, 120) && e.outcome === 'ok');
    const trace = model && JSON.parse((await readFile(path.join(homeDir, 'logs/traces.jsonl'), 'utf8')).trim().split('\n').at(-1));
    const first = trace?.toolEvents?.find(e => e.kind === 'tool_use');
    results.push({ name, ms, firstToolMs: first && Date.parse(first.timestamp) - wallStart, model: trace?.claudeModel || false, steps: body.steps?.length,
      tools: trace?.toolEvents?.filter(e => e.kind === 'tool_use').map(e => e.name) });
    return body;
  };
  const opened = await turn('open', 'Open Calculator');
  const windows = helper('list-windows').filter(w => w.app === 'Calculator');
  assert.equal(windows.length, 1);
  owned = windows[0];
  assert(opened.steps.includes('open-app'));
  for (const [a, b] of [[8, 4], [6, 9]]) {
    const reply = await turn('multiply', 'Using the open Calculator window, clear the display, click ' + a
      + ' times ' + b + ' and equals, then tell me the displayed result. Leave Calculator open.');
    const reading = helper('read-ax', String(owned.pid), owned.id);
    const display = reading.text?.replace(/[\u200e\u200f]/g, '').trim().split('\n').at(-1);
    assert.match(results.at(-1).model, /^codex:/);
    assert.equal(results.at(-1).tools?.length, 1, 'Expected one batch with readback');
    assert.equal(display, String(a*b), 'Unexpected Calculator display');
    assert.doesNotMatch(reply.markdown, /blocked|couldn.t|unable|failed/i);
    assert(new RegExp('\\b' + (a*b) + '\\b').test(reply.markdown), 'Incorrect reply');
  }
  assert(helper('list-windows').some(w => w.id === owned.id && w.pid === owned.pid));
  await turn('quit', 'Quit Calculator');
  assert(stopped(), 'Still running');
  // Observe the tab ID from the real dispatcher so cleanup cannot close a user's tab.
  const runner = host.inventory.runner;
  const run = runner.runOsScript.bind(runner);
  const tabs = async () => JSON.parse(await run('chrome', ['list-tabs'])).filter(t => t.browser === 'Google Chrome');
  const before = new Set((await tabs()).map(t => t.tabId));
  if (before.size) {
    let newId;
    runner.runOsScript = async (action, args, ...rest) => {
      const raw = await run(action, args, ...rest);
      if (action === 'chrome' && args[0] === 'open-url') {
        const tab = JSON.parse(raw);
        if (tab.tabId && !before.has(tab.tabId)) newId = tab.tabId;
      }
      return raw;
    };
    try {
      const response = await turn('new ChatGPT tab', 'Open ChatGPT in a new Chrome tab');
      assert(response.steps.includes('chrome:open-url') && newId);
      await run('chrome', ['wait', newId]);
      const opened = (await tabs()).find(t => t.tabId === newId);
      assert(opened?.active && new URL(opened.url).hostname === 'chatgpt.com');
    } finally {
      runner.runOsScript = run;
      if (newId) {
        await run('chrome', ['close', newId]);
        assert(!(await tabs()).some(t => t.tabId === newId));
      }
    }
  } else results.push({ name: 'new ChatGPT tab', skipped: 'No Chrome window' });
  console.log(JSON.stringify({ verified: true, results }));
} catch (e) {
  console.error(JSON.stringify({ verified: false, results, error: e.code || e.name,
    at: e.stack?.match(/live-chat\.mjs:(\d+)/)?.[1] }));
  process.exitCode = 1;
} finally {
  try {
    if (owned && helper('list-windows').some(w => w.pid === owned.pid && w.id === owned.id)) {
      await host.inventory.runner.runOsScript('close-app', ['Calculator', String(owned.pid)], 8000);
    }
  } finally {
    await host?.close();
    await rm(homeDir, { recursive: true, force: true });
  }
}
