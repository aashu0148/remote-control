// Run real host routing, control checks, verification and disk-backed incident
// logging. The two OS transports are isolated. Never run an actual model here.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStewardHost, type ScriptRunner, type StewardHostRuntime, parseSwitchWindowIntent } from '../packages/host/src/index.js';
import { executePlaybookLifecycleStep } from '../scripts/lib/live-playbook-steps.mjs';
import { cases } from '../benchmarks/cases.js';

const spoken = 'Can you make the VS code for blue moon in front right now?';
let host: StewardHostRuntime;
let home: string;
let front: string;
let fault: 'none' | 'denied' | 'lying' | 'timeout' | 'closed' | 'blocked' | 'pid-change' | 'lost-inventory';
let actions: string[];
let runner: ScriptRunner;
let windows: Array<{ app: string; id: string; pid: number; title: string }>;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-focus-bench-'));
  await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ startupState: 'active', projectRoots: [home] }));
  host = await createStewardHost({ homeDir: home, disableBackgroundLoops: true, host: '127.0.0.1', port: 0 });
  runner = (host.inventory as unknown as {runner: ScriptRunner}).runner;
  front = 'mac-2';
  actions = [];
  fault = 'none';
  windows = [
    { id: 'mac-1', app: 'Code', pid: 1001, title: 'preview.png — blue-moon' },
    { id: 'mac-2', app: 'Code', pid: 1001, title: 'lake' },
    { id: 'mac-3', app: 'Cursor', pid: 1003, title: 'blue-moon' },
  ];
  vi.spyOn(host.agent as any, 'executeClaudeTurn').mockRejectedValue(new Error('Unexpected model call'));
  vi.spyOn(runner, 'runOsScript').mockImplementation(async (action, args = []) => {
    if (action === 'list-windows' && actions.length && fault === 'lost-inventory') throw new Error('Inventory offline');
    if (action === 'list-windows') return JSON.stringify(windows.map(w => ({
      ...w, x: 0, y: 0, width: 800, height: 600, focused: front === w.id, onCurrentSpace: front === w.id,
    })));
    if (action !== 'focus-window') throw new Error('Unexpected script: ' + action);
    actions.push('script ' + args[2]);
    if (fault === 'closed') windows = windows.filter(w => w.id !== args[2]);
    if (fault === 'pid-change') windows[0].pid++;
    if (fault === 'denied' || fault === 'blocked') throw new Error('Operation not permitted');
    if (fault !== 'lying') front = args[2];
    if (fault === 'timeout') throw new Error('Timed out waiting for Space transition');
    return JSON.stringify({ verified: true, focused: true });
  });
  vi.spyOn(runner, 'focusViaHelper').mockImplementation(async (pid, id) => {
    actions.push('helper ' + id);
    if (fault === 'blocked' || pid !== 1001) throw new Error('Native focus unavailable');
    front = id;
    return '{"verified":true,"focused":true}';
  });
});

afterEach(async () => {
  await host.close();
  await fs.rm(home, { recursive: true, force: true });
});

describe('Host window benchmark', () => {
  function codingTargets() {
    const targets = windows.map((w, i) => ({
      ...w, isAgentApp: true, agentKind: i === 2 ? 'antigravity' : 'vscode',
      spaceIndex: i + 2,
      app: i === 2 ? 'Antigravity IDE' : w.app, projectPath: i === 1 ? '/demo/lake' : '/demo/blue-moon',
      focused: w.id === front, onCurrentSpace: w.id === front,
    }));
    vi.spyOn(host.inventory, 'refresh').mockImplementation(async () => targets as Awaited<ReturnType<typeof host.inventory.refresh>>);
    const focus = vi.spyOn(host.relay, 'focusWindow').mockImplementation(async id => {
      for (const w of targets) w.onCurrentSpace = w.focused = w.id === id;
      return { ok: true, focused: true, verified: true };
    });
    const send = vi.spyOn(host.relay, 'handTaskToWindow').mockResolvedValue({
      delivered: true, windowId: 'mac-1', app: 'Code', title: 'blue-moon', message: 'sent', newChatOpened: false,
    });
    return { targets, focus, send, chat: (text: string) => host.agent.handleRequest(text) };
  }
  it('keeps an exact project title ambiguous when another editor also displays that project', async () => {
    const { focus, chat } = codingTargets();
    expect((await chat('Focus blue-moon')).interactivePrompt?.options).toHaveLength(2);
    await chat('Actually, the VS Code one.');
    expect(focus).toHaveBeenCalledExactlyOnceWith('mac-1', expect.anything());
  });
  it('selects by desktop from live windows or a conversational clarification', async () => {
    const { focus, chat } = codingTargets();
    await chat('Bring VS Code on Desktop 2 forward');
    expect(focus).toHaveBeenCalledExactlyOnceWith('mac-1', expect.anything());
    const question = await chat('Bring VS Code forward');
    expect(question.interactivePrompt?.options[1].description).toContain('Desktop 3');
    await chat('The one on Desktop 3.');
    expect(focus).toHaveBeenLastCalledWith('mac-2', expect.anything());
  });
  it('rejects a stale desktop choice after the window moves', async () => {
    const { targets, chat, send } = codingTargets();
    await chat('Run the tests');
    targets[0].spaceIndex = 5;
    expect((await chat('Desktop 2')).deliveryConfirmed).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  it('resolves a spoken project name within an app picker and carries verified focus into an unqualified instruction', async () => {
    const { focus, send, chat } = codingTargets();
    await chat('Bring VS Code forward');
    await chat('I mean the blue moon one.');
    expect(focus).toHaveBeenCalledExactlyOnceWith('mac-1', expect.anything());
    await chat('Can you commit everything that is uncommitted?');
    expect(send).toHaveBeenCalledExactlyOnceWith('mac-1', 'Can you commit everything that is uncommitted?',
      expect.objectContaining({ expectedApp: 'Code', expectedProjectPath: '/demo/blue-moon' }));
    expect((await chat('Commit all changes')).interactivePrompt?.options).toHaveLength(3);
  });
  it('honors a different spoken workspace in preference to the last focus', async () => {
    const { send, chat } = codingTargets();
    await chat('Switch to mac-2');
    expect((await chat('Commit changes in blue moon')).interactivePrompt?.options).toHaveLength(2);
    await chat('Antigravity IDE');
    expect(send).toHaveBeenCalledExactlyOnceWith('mac-3', 'Commit changes in blue moon',
      expect.objectContaining({ expectedProjectPath: '/demo/blue-moon', expectedApp: 'Antigravity IDE' }));
  });
  it('retains the task through a two-part agent clarification without a model call', async () => {
    const { focus, send, chat } = codingTargets();
    const work = 'Run the tests';
    expect((await chat(work)).interactivePrompt?.options).toHaveLength(3);
    expect((await chat('VS Code')).interactivePrompt?.options).toHaveLength(2);
    expect(send).not.toHaveBeenCalled();
    await chat('The blue moon one.');
    expect(send).toHaveBeenCalledExactlyOnceWith('mac-1', work, expect.objectContaining({ expectedProjectPath: '/demo/blue-moon' }));
    expect(focus).not.toHaveBeenCalled();
    expect(host.agent['executeClaudeTurn']).not.toHaveBeenCalled();
  });
  it.each(['spoken', 'tapped'])('refuses a %s coding choice after the project changes', async mode => {
    const { targets, send, chat } = codingTargets();
    const first = await chat('Commit the changes in VS Code');
    const reply = mode === 'spoken' ? 'The blue moon one' : first.interactivePrompt!.options[0].value!;
    targets[0].projectPath = '/demo/elsewhere';
    expect((await chat(reply)).deliveryConfirmed).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  it('does not delegate work when a focus instruction interrupts an agent picker', async () => {
    const { focus, send, chat } = codingTargets();
    await chat('Commit all changes');
    await chat('Switch to mac-1');
    expect(focus).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });
  it('sends a tapped task exactly once even if a delayed tap is repeated', async () => {
    const { send, chat } = codingTargets();
    const work = 'Run the tests';
    const pick = (await chat(work)).interactivePrompt!.options[0].value!;
    expect((await chat(pick)).deliveryConfirmed).toBe(true);
    expect((await chat(pick)).deliveryConfirmed).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith('mac-1', work, expect.anything());
  });
  it('drops cancelled requests both mid-sentence and during agent selection', async () => {
    const { send, chat } = codingTargets();
    await chat('Switch to mac-1');
    expect((await chat('Commit everything, wait, actually scratch that.')).steps).toContain('cancel-coding-request');
    const pick = (await chat('Commit everything')).interactivePrompt!.options[0].value!;
    expect((await chat('Never mind.')).steps).toContain('cancel-window-choice');
    expect((await chat(pick)).deliveryConfirmed).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  // Run the exact model benchmark prompts through real chat routing as well.
  // Only the OS is simulated. An unexpected model handoff fails the test.
  it.runIf(process.platform === 'darwin').each(cases.filter(c => c.group === 'focus'))('routes $id through the host', async scenario => {
    const fixtures = { CodeBlue: windows[0], CodeLake: windows[1], OtherBlue: windows[2],
      Music: { id: 'mac-4', app: 'Music', pid: 1004, title: 'Shoreline' } };
    windows = scenario.initial.map(name => fixtures[name as keyof typeof fixtures]);
    const original = front = windows[0].id;
    const target = scenario.focus && fixtures[scenario.focus as keyof typeof fixtures];
    switch (scenario.fixture) {
      case 'denied-switch': fault = 'denied'; break;
      case 'false-success': fault = 'lying'; break;
      case 'late-success': fault = 'timeout'; break;
      case 'no-focus': fault = 'blocked'; break;
    }
    const result = await host.agent.handleRequest(scenario.prompt);
    if (!target) {
      expect(result.interactivePrompt?.options).toHaveLength(2);
      expect(actions).toEqual([]);
      return;
    }
    const blocked = fault === 'blocked';
    expect(result.steps).toContain(blocked ? 'focus-window-failed' : 'focus-window');
    expect(front).toBe(blocked ? original : target.id);
    expect(actions).toEqual([`script ${target.id}`,
      ...(scenario.evidence.includes('alternative') ? [`helper ${target.id}`] : [])]);
    const issue = (await host.store.readAuditLog()).find(e => e.action === 'focus_window_recovery');
    if (scenario.evidence.includes('reported')) expect(issue?.details?.recovered).toBe(!blocked);
    else expect(issue).toBeUndefined();
  });
  it('does not mistake a document named after an app for the actual app', async () => {
    windows[2].title = 'VS Code';
    const result = await host.agent.handleRequest('Bring VS Code forward');
    expect(result.interactivePrompt?.options).toHaveLength(2);
    expect(actions).toEqual([]);
  });
  it.each([spoken, 'Bring the blue moon VS Code window to the front.', 'Focus preview.png — blue-moon', 'Switch to mac-1'])(
    'selects the right project across Spaces for %s', async prompt => {
      const result = await host.agent.handleRequest(prompt);
      expect(result.steps).toContain('focus-window');
      expect(actions).toEqual(['script mac-1']);
      expect(front).toBe('mac-1');
    });
  it.runIf(process.platform === 'darwin').each(['denied', 'lying'] as const)(
    'uses another transport and records a recovered %s attempt', async failure => {
      fault = failure;
      const result = await host.agent.handleRequest(spoken);
      expect(actions).toEqual(['script mac-1', 'helper mac-1']);
      expect(result.steps).toContain('focus-window');
      expect(front).toBe('mac-1');
      const history = await host.store.readAuditLog();
      expect(history.find(e => e.action === 'focus_window_recovery')).toMatchObject({
        outcome: 'error', details: { recovered: true, windowId: 'mac-1', fallback: 'native_helper' },
      });
      expect((await host.agent.handleRequest('/summary')).markdown).toContain('Verified recovery');
    });
  it('never reports success from a cached frontmost flag when verification fails', async () => {
    front = 'mac-1';
    fault = 'lost-inventory';
    const result = await host.agent.handleRequest(spoken);
    expect(result.steps).toContain('focus-window-failed');
    expect(result.markdown).toContain('window list was unavailable');
    expect(actions).toEqual(['script mac-1']);
  });
  it('refuses a recycled window ID before activating a different process', async () => {
    const [selected] = await host.inventory.refresh(false);
    const current = windows.find(w => w.id === selected.id)!;
    current.pid++;
    await expect(host.relay.focusWindow(selected.id, { expectedWindow: selected })).rejects.toThrow('not found');
    expect(actions).toEqual([]);
  });
  it('reports unavailable inventory instead of acting on the last snapshot', async () => {
    await host.inventory.refresh(false);
    vi.mocked(runner.runOsScript).mockRejectedValue(new Error('Permission denied'));
    const result = await host.agent.handleRequest(spoken);
    expect(result.markdown).toContain('window list was unavailable');
    expect((await host.store.readAuditLog()).some(e => e.action === 'focus_window' && e.outcome === 'error')).toBe(true);
    expect(actions).toEqual([]);
  });
  it('does not double-activate a slow Space after a timeout', async () => {
    fault = 'timeout';
    expect((await host.agent.handleRequest(spoken)).steps).toContain('focus-window');
    expect(actions).toEqual(['script mac-1']);
  });
  it.each(['closed', 'pid-change'] as const)('refuses to activate a stale target after %s', async failure => {
    fault = failure;
    expect((await host.agent.handleRequest(spoken)).steps).toContain('focus-window-failed');
    expect(actions).toEqual(['script mac-1']);
  });
  it('stores an exhausted failure and allows a conversational retry', async () => {
    fault = 'blocked';
    const first = await host.agent.handleRequest(spoken);
    expect(first.steps).toContain('focus-window-failed');
    expect((await host.store.readAuditLog()).some(e => e.action === 'focus_window_recovery' && e.details?.recovered === false)).toBe(true);
    const timestamp = new Date().toISOString();
    host.agent.appendMessage({ id: 'u', role: 'user', markdown: spoken, timestamp, channel: 'general' });
    host.agent.appendMessage({ ...first, id: 's', role: 'steward', timestamp, channel: 'general' });
    fault = 'none';
    const retry = await host.agent.handleRequest('Try again then.');
    expect(retry.steps).toContain('focus-window');
    expect(front).toBe('mac-1');
  });
  it('asks on ambiguous windows and avoids substituting an app for a closed ID', async () => {
    expect((await host.agent.handleRequest('Bring VS Code forward')).interactivePrompt?.options).toHaveLength(2);
    expect((await host.agent.handleRequest('Switch to mac-404')).steps).toContain('focus-window-failed');
    expect(actions).toEqual([]);
  });
  it('honors a pause without invoking either transport', async () => {
    host.control.pause('phone');
    expect((await host.agent.handleRequest(spoken)).steps).toContain('control-check-blocked');
    expect(actions).toEqual([]);
  });
  it('refreshes a stale snapshot and uses the replacement ID for a named project', async () => {
    await host.inventory.refresh(false);
    windows[0].id = 'mac-88';
    await host.agent.handleRequest(spoken);
    expect(actions).toEqual(['script mac-88']);
  });
  it('rejects compound requests from the focus-only path', () => {
    expect(parseSwitchWindowIntent('Bring VS Code forward and send a message')).toBeNull();
  });
  it('distinguishes inventory transport failures from absent windows', async () => {
    const lookup = vi.fn().mockRejectedValue(Object.assign(new Error('Operation not permitted'), { code: 'EPERM' }));
    const result = await executePlaybookLifecycleStep({switchWindow: 'mac-1'}, {}, lookup);
    expect(result.ok).toBe(false);
    expect(result.abortedReason).toContain('EPERM');
    expect(result.abortedReason).not.toContain('No open window');
  });
  it('tries the full inventory after an empty filtered lookup without matching an ID in a title', async () => {
    const lookup = vi.fn().mockResolvedValueOnce('[]')
      .mockResolvedValueOnce(JSON.stringify([{ ...windows[1], title: 'mac-1' }, windows[0]]))
      .mockResolvedValueOnce('{"verified":true}');
    const result = await executePlaybookLifecycleStep({switchWindow: 'mac-1'}, {focusState: {}}, lookup);
    expect(result.ok).toBe(true);
    expect(lookup.mock.calls.map(([args]) => args)).toEqual([
      ['list-windows', '--window', 'mac-1'], ['list-windows'], ['focus', '1001', 'mac-1', ''],
    ]);
  });
});

describe.runIf(process.platform === 'darwin')('Verified application state', () => {
  it('refuses a successful launch receipt pointing at another process', async () => {
    vi.mocked(runner.runOsScript).mockResolvedValueOnce(
      JSON.stringify({ ok: true, opened: true, pid: 999, windowId: 'mac-1' }));
    await expect(host.relay.openApp('Code')).rejects.toThrow('Could not verify opening');
    expect((await host.store.readAuditLog()).some(e => e.action === 'open_app' && e.outcome === 'error')).toBe(true);
  });
  it('does not accept a completed quit while the target is visible', async () => {
    vi.mocked(runner.runOsScript).mockResolvedValueOnce(
      JSON.stringify({ ok: true, closed: true, terminated: true, pid: 1001 }));
    await expect(host.relay.closeApp('Code', 1001)).rejects.toThrow('Could not verify closing');
  });
  it('opens an explicit web address unchanged without guessing a desktop app', async () => {
    const url = 'https://demo.example.org/Manual?section=Format';
    vi.mocked(runner.runOsScript).mockResolvedValueOnce('{"ok":true,"tabId":"754"}');
    const result = await host.agent.handleRequest('Open ' + url + ' in a new Chrome tab');
    expect(result.steps).toEqual(['chrome:open-url']);
    expect(runner.runOsScript).toHaveBeenCalledWith('chrome', ['open-url', url, '--front'], expect.any(Number));
  });
});
