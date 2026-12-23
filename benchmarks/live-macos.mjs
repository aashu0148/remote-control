// Explicit, fixed desktop actions only. No LLM output or shell text is executed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

if (process.argv.length !== 3 || process.argv[2] !== '--live' || process.platform !== 'darwin') {
  console.log('macOS only. Use --live to switch Spaces, operate Calculator and open temporary Chrome tabs.');
  process.exit(0);
}

const { createStewardHost, ScriptRunner } = await import('../packages/host/dist/index.js');
const homeDir = await mkdtemp(path.join(tmpdir(), 'steward-live-bench-'));
let host;
const running = name => spawnSync('/usr/bin/pgrep', ['-x', name]).status === 0;
const results = [];
const timed = async (name, operation) => {
  const start = performance.now();
  const result = await operation();
  results.push({ name, ms: Math.round(performance.now() - start),
    ...(result.outcomes && { stepsMs: result.outcomes.map(o => o.durationMs) }) });
  return result;
};

async function exercise() {
  await writeFile(path.join(homeDir, 'config.json'), JSON.stringify({
    host: '127.0.0.1', port: 0, startupState: 'active', projectRoots: [homeDir],
  }));
  host = await createStewardHost({ homeDir, disableBackgroundLoops: true, host: '127.0.0.1', port: 0 });
  assert(await host.helperDaemon.ensureStarted(), 'Native helper unavailable');
  const runner = new ScriptRunner(host.paths, host.control, { helperDaemon: host.helperDaemon });
  const run = (action, ...args) => runner.runOsScript(action, args, 20000);
  const windows = async () => JSON.parse(await run('list-windows'));
  const tabs = async () => JSON.parse(await run('chrome', 'list-tabs')).filter(t => t.browser === 'Google Chrome');
  const batch = async steps => {
    const result = JSON.parse(await run('batch-act', JSON.stringify(steps)).catch(err => {
      if (err.stdout) return err.stdout;
      throw err;
    }));
    if (!result.ok) {
      const reason = result.abortedReason || '';
      console.error('Batch stopped', result.completedCount, reason.match(/timeout|No open window|unverified|focus|timed out|No element/i)?.[0] || 'other');
    }
    assert(result.ok && result.completedCount === steps.length);
    return result;
  };
  const initial = await windows();
  const initialFocus = initial.find(w => w.focused && w.onCurrentSpace);
  const ide = initial.find(w => w.app === 'Antigravity IDE');
  if (ide) {
    // Local transcripts only. Do not switch conversations or export their contents.
    const result = await timed('Antigravity local history', async () => JSON.parse(await run(
      'ide-action', 'read-chats', 'antigravity', String(ide.pid), ide.app, ide.id, ide.bundleId || '',
      JSON.stringify({ limit: 3, readOnlyMode: true, localOnly: true }),
    )));
    assert(result.verified && result.source === 'local_transcripts' && result.chats.length === 3);
  } else results.push({ name: 'Antigravity local history', skipped: 'No Antigravity IDE window' });
  if (running('Calculator')) {
    results.push({ name: 'calculator', skipped: 'Already running' });
  } else {
    let pid;
    try {
      const initial = await timed('launch Calculator', async () => JSON.parse(await run('open-app', 'Calculator')));
      assert(initial.ok && initial.app === 'Calculator' && initial.pid && initial.windowId);
      pid = initial.pid;
      const calc = await timed('ten clicks and two reads', () => batch([
        { switchWindow: initial.windowId, focus: false },
        { sequence: ['Clear', '7', 'Multiply', '8', 'Equals'], read: true },
        { containsLabels: ['Clear'] },
        { sequence: ['9', 'Plus', '6', 'Equals'], read: true },
      ]));
      assert.deepEqual(calc.readings.map(r => r.text.trim().split('\n').at(-1)), ['56', '15']);
    } finally {
      if (pid) {
        await timed('quit Calculator', () => run('close-app', 'Calculator', String(pid)));
        assert(!running('Calculator'));
      }
    }
  }
  if (running('Google Chrome') && (await tabs()).length) {
    const before = new Set((await tabs()).map(t => t.tabId));
    let own;
    try {
      const tab = await timed('new ChatGPT tab', async () =>
        JSON.parse(await run('chrome', 'open-url', 'https://chatgpt.com/')));
      assert(tab.ok && tab.tabId && !before.has(tab.tabId));
      own = tab.tabId;
      await timed('wait for page load', () => run('chrome', 'wait', own));
      const after = await timed('list tabs', tabs);
      assert(after.some(t => t.tabId === own && new URL(t.url).hostname === 'chatgpt.com'), 'tab not listed');
      const read = await timed('read new tab hostname', () => batch([
        { chrome: { op: 'js', tabId: own, code: 'location.hostname' } },
      ]));
      assert.equal(read.readings[0].text, 'chatgpt.com', 'wrong page');
    } finally {
      if (own) {
        await timed('close new tab', () => run('chrome', 'close', own));
        assert(!(await tabs()).some(t => t.tabId === own), 'tab still open');
      }
    }
  } else results.push({ name: 'browser', skipped: 'No Chrome window' });

  // Select a live pair immediately before switching. A previously closed
  // Calculator may linger briefly in the window server after its process exits.
  const snapshot = await windows();
  const original = initialFocus
    ? snapshot.find(w => w.id === initialFocus.id && w.pid === initialFocus.pid)
    : snapshot.find(w => w.focused && w.onCurrentSpace && !w.minimized && !w.hidden);
  if (initialFocus) assert(original, 'Original target disappeared before Space test');
  const other = snapshot.find(w => w.spaceIndex && original?.spaceIndex && w.spaceIndex !== original.spaceIndex
    && !w.minimized && !w.hidden && !w.onCurrentSpace && w.app === 'Google Chrome');

  if (other && original) {
    console.log(JSON.stringify({ from: original.spaceIndex, to: other.spaceIndex, origin: original.id, destination: other.id }));
    const focused = async target => (await windows()).some(w => w.id === target.id && w.pid === target.pid && w.focused && w.onCurrentSpace);
    try {
      await timed('switch Spaces', () => batch([{ switchWindow: other.id }]));
      assert(await focused(other), 'Wrong destination');
    } finally {
      await timed('return to original window', () => batch([{ switchWindow: original.id }]));
      assert(await focused(original), 'Did not return');
    }
  } else results.push({ name: 'Spaces', skipped: 'No Chrome window on another desktop' });
}

try {
  await exercise();
  console.log(JSON.stringify({ verified: true, results }));
} catch (error) {
  console.error(JSON.stringify({ verified: false, results, error: error.code || error.name,
    at: error.stack?.match(/live-macos\.mjs:(\d+)/)?.[1] }));
  process.exitCode = 1;
} finally {
  await host?.close();
  await rm(homeDir, { recursive: true, force: true });
}
