import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyFollowUpForPendingIntent,
  createStewardHost,
  detectPendingIntentAnnouncement,
  isSyntheticInputBashCommand,
  listSavedRecipes,
  matchWindowsByQuery,
  parseHandTaskIntent,
  parseSwitchWindowIntent,
  saveRecipe,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';
import type { WindowEntry } from '../packages/shared/src/index.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(process.cwd());

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeWin(overrides: Partial<WindowEntry>): WindowEntry {
  return {
    id: 'mac-1',
    app: 'Code',
    pid: 744,
    title: 'Untitled',
    bounds: { x: 0, y: 0, width: 1200, height: 800 },
    focused: false,
    status: 'idle',
    oneLineStatus: 'Idle',
    lastChangedAt: new Date().toISOString(),
    isAgentApp: true,
    agentKind: 'vscode',
    ...overrides,
  };
}

async function startTestHost() {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-flows-'));
  tempDirs.push(homeDir);
  await fs.writeFile(
    path.join(homeDir, 'config.json'),
    JSON.stringify({ host: '127.0.0.1', port: 0, startupState: 'active' }),
    'utf8',
  );

  const runtime = await createStewardHost({
    homeDir,
    port: 0,
    host: '127.0.0.1',
    disableBackgroundLoops: true,
  });
  runtimes.push(runtime);

  const pairCode = runtime.auth.getPairingCode();
  const pairRes = await request(runtime.app).post('/api/auth/pair').send({ code: pairCode, passcode: '223344' });
  const token = pairRes.body.token as string;
  const runner = (runtime.inventory as unknown as {
    runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
  }).runner;

  return { runtime, token, runner, homeDir };
}

describe('Issue 1: Mobile & web chat composers insert newline on Enter (only Send submits)', () => {
  it('chat composer textareas do not intercept Enter to submit and use enterKeyHint="enter"', async () => {
    const files = [
      'packages/pwa/src/components/GeneralChat.tsx',
      'packages/pwa/src/components/TaskDetailView.tsx',
      'packages/pwa/src/components/WindowDetail.tsx',
      'packages/pwa/src/components/LiveView.tsx',
    ];
    for (const rel of files) {
      const content = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8');
      expect(content, `${rel} should not have Enter-to-send handler`).not.toMatch(/e\.key\s*===\s*['"]Enter['"]\s*&&\s*!e\.shiftKey/);
      expect(content, `${rel} should not set enterKeyHint="send"`).not.toContain('enterKeyHint="send"');
      expect(content, `${rel} should set enterKeyHint="enter"`).toContain('enterKeyHint="enter"');
    }
  });
});

describe('Issue 2: Pending relay/delegation intent continuity across messages', () => {
  it('detects upcoming payload announcements and matches multi-window queries accurately', () => {
    const a1 = detectPendingIntentAnnouncement("I'll send you some items, pass them to the VS Code full-stack window");
    expect(a1).not.toBeNull();
    expect(a1?.targetQuery).toBe('VS Code full-stack window');
    expect(a1?.pureAnnouncement).toBe(true);
    expect(a1?.newChat).toBe(false);

    const a2 = detectPendingIntentAnnouncement("I'm going to paste a few tasks next, forward them to Antigravity in a new chat");
    expect(a2).not.toBeNull();
    expect(a2?.targetQuery).toBe('Antigravity');
    expect(a2?.newChat).toBe(true);

    const a3 = detectPendingIntentAnnouncement('Here are the items, send these to Cursor');
    expect(a3).not.toBeNull();
    expect(a3?.targetQuery).toBe('Cursor');

    // Inline payload already present -> NOT a waiting announcement (should be handled as immediate hand-task)
    const inlineList = "Here are the items to pass to VS Code full-stack:\n1. Fix nav\n2. Add tests";
    expect(detectPendingIntentAnnouncement(inlineList)).toBeNull();
    const hand = parseHandTaskIntent(inlineList);
    expect(hand).not.toBeNull();
    expect(hand?.targetQuery).toBe('VS Code full-stack');
    expect(hand?.message).toContain('1. Fix nav');

    // Window disambiguation between two VS Code windows
    const wins = [
      makeWin({ id: 'mac-109979', app: 'Code', title: 'Chapter 1 — sword-game', projectPath: '/Users/a/sword-game' }),
      makeWin({ id: 'mac-132985', app: 'Code', title: 'Thermo-review — full-stack', projectPath: '/Users/a/full-stack' }),
      makeWin({ id: 'mac-197', app: 'Antigravity IDE', agentKind: 'antigravity', title: 'remote-control', pid: 1375 }),
    ];

    const exact = matchWindowsByQuery(wins, 'VS Code full-stack window');
    expect(exact.ambiguous).toBe(false);
    expect(exact.best?.id).toBe('mac-132985');

    const ambig = matchWindowsByQuery(wins, 'VS Code');
    expect(ambig.ambiguous).toBe(true);
    expect(ambig.best).toBeUndefined();
    expect(ambig.matches.map((w) => w.id)).toEqual(['mac-109979', 'mac-132985']);
  });

  it('keeps pending intent across messages: relays item list to VS Code full-stack instead of executing it as Steward', async () => {
    const { runtime, token, runner } = await startTestHost();

    const windowsState = [
      {
        id: 'mac-109979',
        app: 'Code',
        bundleId: 'com.microsoft.VSCode',
        pid: 744,
        title: 'Chapter 1 — sword-game',
        x: 0,
        y: 0,
        width: 1200,
        height: 800,
        focused: false,
        onCurrentSpace: true,
        minimized: false,
      },
      {
        id: 'mac-132985',
        app: 'Code',
        bundleId: 'com.microsoft.VSCode',
        pid: 744,
        title: 'Thermo-review — full-stack',
        x: 0,
        y: 0,
        width: 1200,
        height: 800,
        focused: false,
        onCurrentSpace: true,
        minimized: false,
      },
    ];

    let relayedText = '';
    const osCalls: Array<{ action: string; args: string[] }> = [];
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      osCalls.push({ action, args });
      if (action === 'list-windows') return JSON.stringify(windowsState);
      if (action === 'read-window') {
        return JSON.stringify({
          source: 'accessibility',
          text: relayedText ? `ready\nUser: ${relayedText}` : 'ready',
          dialogs: [],
        });
      }
      if (action === 'relay-message') {
        relayedText = args[2] ?? '';
        return JSON.stringify({ sent: true });
      }
      return '{}';
    });
    const claudeSpy = vi.spyOn(runtime.agent, 'invokeClaudeCli');

    await runtime.inventory.refresh(false);

    // Turn 1: User announces upcoming items for VS Code full-stack window
    const turn1 = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: "I'll send you some items, pass them to the VS Code full-stack window",
        channel: 'general',
        async: false,
      })
      .expect(200);

    expect(turn1.body.markdown).toContain('Code');
    expect(turn1.body.markdown).toContain('full-stack');
    expect(claudeSpy).not.toHaveBeenCalled();
    expect(runtime.agent.getPendingIntent('general')?.resolvedWindowId).toBe('mac-132985');

    // Turn 2: User sends a list of instructions — MUST be relayed to mac-132985, NOT executed by Claude!
    const itemsList = '1. Fix mobile composer Enter key\n2. Add retry to webhook handler';
    const turn2 = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: itemsList,
        channel: 'general',
        async: false,
      })
      .expect(200);

    expect(claudeSpy).not.toHaveBeenCalled();
    expect(turn2.body.markdown).toContain('Passed your items to **Code**');
    const relayCall = osCalls.find((c) => c.action === 'relay-message');
    expect(relayCall).toBeDefined();
    expect(relayCall?.args[3]).toBe('mac-132985');
    expect(relayCall?.args[2]).toBe(itemsList);

    // Turn 3: User sends another follow-up list right after -> Steward asks "Send this to Code?" instead of doing fixes itself
    osCalls.length = 0;
    const turn3 = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: '3. Also update the auth error banner copy',
        channel: 'general',
        async: false,
      })
      .expect(200);

    expect(claudeSpy).not.toHaveBeenCalled();
    expect(turn3.body.interactivePrompt).toBeDefined();
    expect(turn3.body.interactivePrompt.question).toContain('Send this to');

    // Turn 4: User confirms -> relays the buffered item to mac-132985
    const turn4 = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: 'Send to Code [mac-132985]',
        channel: 'general',
        async: false,
      })
      .expect(200);

    expect(claudeSpy).not.toHaveBeenCalled();
    expect(turn4.body.markdown).toContain('Sent to **Code**');
    const relayCall2 = osCalls.find((c) => c.action === 'relay-message');
    expect(relayCall2?.args[3]).toBe('mac-132985');
    expect(relayCall2?.args[2]).toBe('3. Also update the auth error banner copy');
  });

  it('asks "Send this to X?" instead of executing when target is ambiguous, and injects pending intent into Claude system prompt', async () => {
    const { runtime, token, runner } = await startTestHost();

    const windowsState = [
      { id: 'mac-109979', app: 'Code', bundleId: 'com.microsoft.VSCode', pid: 744, title: 'sword-game', x: 0, y: 0, width: 1200, height: 800, focused: false, onCurrentSpace: true },
      { id: 'mac-132985', app: 'Code', bundleId: 'com.microsoft.VSCode', pid: 744, title: 'full-stack', x: 0, y: 0, width: 1200, height: 800, focused: false, onCurrentSpace: true },
    ];
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string) => {
      if (action === 'list-windows') return JSON.stringify(windowsState);
      return '{}';
    });
    const claudeSpy = vi.spyOn(runtime.agent, 'invokeClaudeCli').mockResolvedValue({
      text: 'Checked open windows.',
      steps: ['list-windows'],
      skillsUsed: [],
      trace: [],
      toolEvents: [],
      stderr: '',
      exitCode: 0,
    });

    await runtime.inventory.refresh(false);

    // Ambiguous target ("VS Code")
    await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: "I'll send you some items, pass them to VS Code", channel: 'general', async: false })
      .expect(200);

    // Meta question for Steward keeps the pending intent alive AND passes it clearly in the system prompt
    await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'Which branch is full-stack on?', channel: 'general', async: false })
      .expect(200);

    expect(claudeSpy).toHaveBeenCalledTimes(1);
    const systemPrompt = claudeSpy.mock.calls[0][1];
    expect(systemPrompt).toContain('ACTIVE PENDING RELAY/DELEGATION INTENT');
    expect(claudeSpy.mock.calls[0][0]).toContain('[PENDING RELAY INTENT -> "VS Code"]');

    // Now sending items triggers interactive confirmation with both VS Code windows instead of calling Claude
    claudeSpy.mockClear();
    const payloadRes = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: '1. Fix auth bug\n2. Update tests', channel: 'general', async: false })
      .expect(200);

    expect(claudeSpy).not.toHaveBeenCalled();
    expect(payloadRes.body.interactivePrompt).toBeDefined();
    const optionValues = (payloadRes.body.interactivePrompt.options as Array<{ value?: string }>).map((o) => o.value);
    expect(optionValues).toContain('Send to Code [mac-109979]');
    expect(optionValues).toContain('Send to Code [mac-132985]');

    // Unit check for meta_steward vs cancel classification
    const activeIntent = runtime.agent.getPendingIntent('general')!;
    expect(classifyFollowUpForPendingIntent('never mind', activeIntent, false)).toBe('cancel');
  });
});

describe('Issue 3: Fast OS actions, fast paths (hand-task & switch-window), and reusable recipes', () => {
  it('exposes ide-action, click-element, hand-task, switch-window, and recipes in system prompt, skill, and synthetic guard', async () => {
    const { runtime, token, runner, homeDir } = await startTestHost();

    // Save a custom recipe first and confirm it is injected at the top of Steward's system prompt
    const saved = await saveRecipe(path.join(homeDir, 'recipes'), {
      name: 'antigravity-fresh-chat',
      description: 'Open a new chat in Antigravity quickly',
      usage: 'steward-os.sh recipe run antigravity-fresh-chat',
      body: '"$OS_SH" ide-action new-chat antigravity 1375 "Antigravity" mac-197',
    });
    expect(saved.name).toBe('antigravity-fresh-chat');

    vi.spyOn(runner, 'runOsScript').mockResolvedValue('[]');
    const claudeSpy = vi.spyOn(runtime.agent, 'invokeClaudeCli').mockResolvedValue({
      text: 'ok',
      steps: [],
      skillsUsed: [],
      trace: [],
      toolEvents: [],
      stderr: '',
      exitCode: 0,
    });

    await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'Check repo health', channel: 'general', async: false })
      .expect(200);

    const sysPrompt = claudeSpy.mock.calls[0][1];
    expect(sysPrompt).toContain('switch-window');
    expect(sysPrompt).toContain('hand-task');
    expect(sysPrompt).toContain('ide-action');
    expect(sysPrompt).toContain('click-element');
    expect(sysPrompt).toContain('inspect-ui');
    const turnContext = claudeSpy.mock.calls[0][0];
    expect(turnContext).toContain('Saved Fast Recipes (CHECK THESE FIRST');
    expect(turnContext).toContain('antigravity-fresh-chat');

    // Skill doc mentions ide-action, click-element, hand-task, switch-window, recipe
    const skillMd = await fs.readFile(path.join(REPO_ROOT, 'skills/drive-coding-agent/SKILL.md'), 'utf8');
    expect(skillMd).toContain('ide-action new-chat');
    expect(skillMd).toContain('ide-action switch-chat');
    expect(skillMd).toContain('click-element');
    expect(skillMd).toContain('hand-task');
    expect(skillMd).toContain('switch-window');
    expect(skillMd).toContain('recipe save');

    // Synthetic input detector covers all new fast OS commands
    expect(isSyntheticInputBashCommand('scripts/steward-os.sh ide-action new-chat antigravity 1375 "Antigravity" mac-197')).toBe(true);
    expect(isSyntheticInputBashCommand('scripts/steward-os.sh click-element 744 mac-132985 \'{}\'')).toBe(true);
    expect(isSyntheticInputBashCommand('scripts/steward-os.sh hand-task "Antigravity" "fix tests" --new-chat')).toBe(true);
    expect(isSyntheticInputBashCommand('scripts/steward-os.sh switch-window "VS Code full-stack"')).toBe(true);
    expect(isSyntheticInputBashCommand('scripts/steward-os.sh recipe run antigravity-fresh-chat')).toBe(true);
  });

  it('executes fast-paths for "switch to window X" and "hand task to agent X (new chat)" without calling Claude CLI', async () => {
    const { runtime, token, runner } = await startTestHost();

    expect(parseSwitchWindowIntent('switch to the VS Code full-stack window')?.targetQuery).toBe('VS Code full-stack');
    expect(parseSwitchWindowIntent('switch to Antigravity and tell it to run tests')).toBeNull();
    expect(parseHandTaskIntent('tell Antigravity in a new chat to refactor the sidebar')).toEqual({
      targetQuery: 'Antigravity',
      message: 'refactor the sidebar',
      newChat: true,
      panelHint: undefined,
    });

    let windowsState = [
      { id: 'mac-197', app: 'Antigravity IDE', bundleId: 'com.google.antigravity-ide', pid: 1375, title: 'remote-control', x: 0, y: 0, width: 1200, height: 800, focused: true, onCurrentSpace: true },
      { id: 'mac-132985', app: 'Code', bundleId: 'com.microsoft.VSCode', pid: 744, title: 'Thermo-review — full-stack', x: 0, y: 0, width: 1200, height: 800, focused: false, onCurrentSpace: false },
    ];

    let handRelayedText = '';
    const osCalls: Array<{ action: string; args: string[] }> = [];
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      osCalls.push({ action, args });
      if (action === 'list-windows') return JSON.stringify(windowsState);
      if (action === 'focus-window') {
        const targetId = args[2];
        windowsState = windowsState.map((w) => ({ ...w, focused: w.id === targetId, onCurrentSpace: w.id === targetId ? true : w.onCurrentSpace }));
        return JSON.stringify({ focused: true, verified: true, targetWindowId: targetId, targetPid: Number(args[0]), onCurrentSpace: true });
      }
      if (action === 'ide-action' && args[0] === 'new-chat') {
        return JSON.stringify({ ok: true, verified: true, action: 'new-chat', adapter: args[1], windowId: args[4], app: args[3], detail: 'Opened new chat' });
      }
      if (action === 'read-window') {
        return JSON.stringify({
          source: 'accessibility',
          text: handRelayedText ? `ready\nUser: ${handRelayedText}` : 'ready',
          dialogs: [],
        });
      }
      if (action === 'relay-message') {
        handRelayedText = args[2] ?? '';
        return JSON.stringify({ sent: true });
      }
      return '{}';
    });
    const claudeSpy = vi.spyOn(runtime.agent, 'invokeClaudeCli');

    await runtime.inventory.refresh(false);

    // 1. Fast-path: switch to window X
    const swRes = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'switch to the VS Code full-stack window', channel: 'general', async: false })
      .expect(200);

    expect(claudeSpy).not.toHaveBeenCalled();
    expect(swRes.body.markdown).toContain('Switched to **Code**');
    expect(osCalls.some((c) => c.action === 'focus-window' && c.args[2] === 'mac-132985')).toBe(true);

    // 2. Fast-path: hand task to agent X with new chat
    osCalls.length = 0;
    const handRes = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'tell Antigravity in a new chat to refactor the sidebar', channel: 'general', async: false })
      .expect(200);

    expect(claudeSpy).not.toHaveBeenCalled();
    expect(handRes.body.markdown).toContain('Delivered to **Antigravity IDE**');
    expect(handRes.body.markdown).toContain('(new chat)');
    const ncCall = osCalls.find((c) => c.action === 'ide-action' && c.args[0] === 'new-chat');
    const relayCall = osCalls.find((c) => c.action === 'relay-message');
    expect(ncCall).toBeDefined();
    expect(ncCall?.args[4]).toBe('mac-197');
    expect(relayCall).toBeDefined();
    expect(relayCall?.args[2]).toBe('refactor the sidebar');
    expect(relayCall?.args[3]).toBe('mac-197');
  });

  it('supports saving, listing, running, and deleting reusable recipes via scripts/steward-os.sh recipe', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-recipe-cli-'));
    tempDirs.push(tmpHome);
    const osSh = path.join(REPO_ROOT, 'scripts/steward-os.sh');
    const env = { ...process.env, STEWARD_HOME: tmpHome };

    // Save a recipe
    const saveOut = await execFileAsync(
      osSh,
      ['recipe', 'save', 'hello-fast', 'Print greeting with arg', 'steward-os.sh recipe run hello-fast World', '--cmd', 'echo "Hello $1 from $OS_SH"'],
      { env },
    );
    const savedJson = JSON.parse(saveOut.stdout.trim()) as { ok: boolean; saved: string };
    expect(savedJson.ok).toBe(true);
    expect(savedJson.saved).toBe('hello-fast');

    // List recipes
    const listOut = await execFileAsync(osSh, ['recipe', 'list'], { env });
    const listJson = JSON.parse(listOut.stdout.trim()) as { ok: boolean; recipes: Array<{ name: string; useCount: number }> };
    expect(listJson.ok).toBe(true);
    expect(listJson.recipes.some((r) => r.name === 'hello-fast')).toBe(true);

    // Run recipe
    const runOut = await execFileAsync(osSh, ['recipe', 'run', 'hello-fast', 'Steward'], { env });
    expect(runOut.stdout.trim()).toContain('Hello Steward from');

    // Verify useCount incremented via host recipes helper
    const loaded = await listSavedRecipes(path.join(tmpHome, 'recipes'));
    expect(loaded.find((r) => r.name === 'hello-fast')?.useCount).toBe(1);

    // Reject unsafe destructive recipe
    await expect(
      execFileAsync(osSh, ['recipe', 'save', 'bad-rm', 'Delete everything', '--cmd', 'rm -rf /tmp/foo'], { env }),
    ).rejects.toThrow();

    // Delete recipe
    const delOut = await execFileAsync(osSh, ['recipe', 'delete', 'hello-fast'], { env });
    expect(JSON.parse(delOut.stdout.trim()).deleted).toBe('hello-fast');
  });
});
describe('Desktop operator routing', () => {
  it.runIf(process.platform === 'darwin')('keeps the app and its Chrome tab distinct across three chat turns', async () => {
    const { runtime, token, runner } = await startTestHost();
    const model = vi.spyOn(runtime.agent as any, 'executeClaudeTurn').mockResolvedValue({ markdown: 'model', steps: [] });
    let running = false;
    const os = vi.spyOn(runner, 'runOsScript').mockImplementation(async (action, args) => {
      if (action === 'open-app') {
        running = true;
        return JSON.stringify({ ok: true, opened: true, pid: 777, windowId: 'mac-77' });
      }
      if (action === 'list-windows') return JSON.stringify([
        { ...makeWin({ app: 'Google Chrome', title: 'ChatGPT', pid: 778 }), focused: !running },
        ...(running ? [makeWin({ app: 'ChatGPT', id: 'mac-77', focused: true, pid: 777 })] : []),
      ]);
      if (action === 'close-app') {
        expect(args).toEqual(['ChatGPT', '777']);
        running = false;
        return '{"ok":true,"closed":true,"terminated":true}';
      }
      if (action === 'chrome') return '{"ok":true,"tabId":"123"}';
      return '{}';
    });
    const chat = (message: string) => request(runtime.app).post('/api/chat')
      .set('Authorization', `Bearer ${token}`).send({ message, channel: 'general', async: false }).expect(200);
    expect((await chat('open chat gpt')).body.markdown).toContain('Opened **ChatGPT**');
    expect((await chat('close it')).body.markdown).toContain('Closed **ChatGPT**');
    expect((await chat('open it in a new Chrome tab')).body.markdown).toContain('Chrome tab');
    expect(model).not.toHaveBeenCalled();
    expect(os.mock.calls.filter(([a]) => a === 'open-app').map(c => c[1])).toEqual([['ChatGPT']]);
    expect(os.mock.calls.find(([a]) => a === 'chrome')?.[1]).toEqual(['open-url', 'https://chatgpt.com/', '--front']);
    os.mockClear();
    await chat('open a document in a new Chrome tab');
    await chat('open ChatGPT, close it and open it in Chrome');
    expect(model).toHaveBeenCalledTimes(2);
    expect(os.mock.calls.some(([a]) => ['open-app', 'close-app', 'chrome'].includes(a))).toBe(false);
  });

  it('refuses to reuse stale targets or continue after an unverified quit or focus', async () => {
    const { executePlaybookLifecycleStep } = await import('../scripts/lib/live-playbook-steps.mjs');
    const ctx = { baseApp: 'Calculator', basePid: 42, baseWin: 'mac-17', focusState: { focused: true } };
    const quit = vi.fn().mockResolvedValue('{"ok":true,"closed":true,"terminated":false}');
    expect(await executePlaybookLifecycleStep({ closeApp: 'Calculator' }, ctx, quit)).toMatchObject({ ok: false });
    expect(quit.mock.calls[0][0]).toEqual(['quit-app', 'Calculator', '42', '--async-wait']);
    const focus = vi.fn().mockResolvedValueOnce('[{"app":"Code","id":"mac-99","pid":9}]').mockResolvedValueOnce('{}');
    expect(await executePlaybookLifecycleStep({ switchWindow: 'mac-99' }, ctx, focus)).toMatchObject({ ok: false });
    expect(focus.mock.calls[0][0]).toEqual(['list-windows', '--window', 'mac-99']);
    expect(await executePlaybookLifecycleStep({ chrome: { op: 'close' } }, ctx, focus)).toMatchObject({ ok: false });
  });
});

describe('Coding agent ownership', () => {
  const activeChat = {
    action: 'read-reply' as const, adapter: 'vscode', app: 'Code', windowId: 'mac-12',
    ok: true, verified: true, panel: 'claude', selectedChat: 'Improve navigation',
  };

  async function startWindowChat() {
    const { runtime, token } = await startTestHost();
    const windows = [
      makeWin({ id: 'mac-11', projectPath: '/demo/other', focused: true }),
      makeWin({ id: 'mac-12', projectPath: '/demo/star-map', title: 'star-map — Code' }),
      makeWin({ id: 'mac-13', projectPath: '/demo/star-map', title: 'star-map — Antigravity',
        app: 'Antigravity', agentKind: 'antigravity' }),
    ];
    vi.spyOn(runtime.inventory, 'refresh').mockImplementation(async () => windows);
    const model = vi.spyOn(runtime.agent as any, 'executeClaudeTurn').mockResolvedValue({ markdown: 'model', steps: ['model'] });
    const focus = vi.spyOn(runtime.relay, 'focusWindow').mockImplementation(async id => {
      for (const w of windows) w.focused = w.id === id;
      return { ok: true, focused: true, verified: true, window: windows.find(w => w.focused)! };
    });
    const send = vi.spyOn(runtime.relay, 'handTaskToWindow').mockResolvedValue({
      delivered: true, windowId: 'mac-12', app: 'Code', newChatOpened: false, title: 'star-map', message: 'sent',
    });
    const chat = async (message: string, channel = 'general') => (await request(runtime.app).post('/api/chat')
      .set('Authorization', `Bearer ${token}`).send({ message, channel, async: false }).expect(200)).body;
    const inspect = vi.spyOn(runtime.relay, 'runIdeQuickAction').mockResolvedValue(activeChat);
    return { runtime, windows, focus, send, model, chat, inspect };
  }

  it('checks the named VS Code workspace and binds its chat before handing off', async () => {
    const { windows, inspect, send, model, chat } = await startWindowChat();
    windows[1].onCurrentSpace = false;
    const result = await chat('Commit all the uncommitted files in the VS Code Star Map window.');
    expect(inspect).toHaveBeenCalledExactlyOnceWith('mac-12', expect.objectContaining({
      action: 'read-reply', expectedProjectPath: '/demo/star-map', expectedApp: 'Code',
    }));
    expect(inspect).toHaveBeenCalledBefore(send);
    expect(send).toHaveBeenCalledExactlyOnceWith('mac-12', 'Commit all the uncommitted files',
      expect.objectContaining({ expectedProjectPath: '/demo/star-map', expectedApp: 'Code',
        panel: 'claude', chatTitle: 'Improve navigation', newChat: false }));
    expect(result.interactivePrompt).toBeUndefined();
    expect(model).not.toHaveBeenCalled();
  });

  it('asks when the named window has no verifiable chat, multiple unselected chats or a workspace mismatch', async () => {
    const { inspect, send, chat } = await startWindowChat();
    inspect.mockResolvedValueOnce({ ...activeChat, ok: false, verified: false })
      .mockResolvedValueOnce({ ...activeChat, selectedChat: undefined, availableChats: ['Design', 'Build'] })
      .mockResolvedValueOnce({ ...activeChat, workspaceMismatch: true });
    for (const editor of ['VSCode', 'VS Code', 'Visual Studio Code']) {
      const result = await chat(`Run tests in the ${editor} star-map window.`);
      expect(result.steps).toContain('choose-coding-agent');
    }
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(send).not.toHaveBeenCalled();
  });

  it('never substitutes a sibling editor or guesses between two matching VS Code windows', async () => {
    const { windows, inspect, send, chat } = await startWindowChat();
    const work = 'Run tests in the VS Code Star Map window';
    expect((await chat('Run tests in the other repo in the VS Code Star Map window')).steps)
      .toContain('choose-coding-agent');
    windows[1].projectPath = '/demo/star-map-copy';
    expect((await chat(work)).steps).toContain('choose-coding-agent');
    windows[1].projectPath = '/demo/star-map';
    windows.push(makeWin({ id: 'mac-14', projectPath: '/other/star-map' }));
    expect((await chat(work)).interactivePrompt.options.map((o: { id: string }) => o.id))
      .toEqual(['agent_mac-12', 'agent_mac-14']);
    expect(inspect).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('narrows a spoken editor choice to the original project and delegates "here" to that verified window', async () => {
    const { chat, focus, send, model, runtime } = await startWindowChat();
    const question = await chat('Can you go to the star map window?');
    expect(question.interactivePrompt.options.map((o: { id: string }) => o.id)).toEqual(['win_mac-12', 'win_mac-13']);
    await chat('I think VS Code.');
    expect(focus).toHaveBeenCalledExactlyOnceWith('mac-12', expect.anything());
    expect(runtime.agent.getChatHistory().find(m => m.id === question.id)?.interactivePrompt?.answered).toBe(true);
    const work = 'Commit all the uncommitted files here.';
    await chat(work);
    expect(send).toHaveBeenCalledExactlyOnceWith('mac-12', work,
      expect.objectContaining({ expectedProjectPath: '/demo/star-map', expectedApp: 'Code' }));
    expect(model).not.toHaveBeenCalled();
  });

  it('uses a direct window selection for "here" only in the same chat', async () => {
    const { chat, send } = await startWindowChat();
    await chat('switch to mac-12');
    await chat('commit changes here', 'window:mac-11');
    expect(send).not.toHaveBeenCalled();
    await chat('commit changes here');
    expect(send).toHaveBeenCalledExactlyOnceWith('mac-12', 'commit changes here', expect.anything());
  });

  it('never substitutes a sibling after a picker choice disappears or its workspace changes', async () => {
    const { chat, windows, focus, send } = await startWindowChat();
    await chat('go to the star map window');
    windows[1].pid++;
    expect((await chat('VS Code')).steps).toContain('focus-window-failed');
    expect(focus).not.toHaveBeenCalled();
    await chat('switch to mac-12');
    windows[1].projectPath = '/demo/replaced';
    await chat('commit everything here');
    await chat('switch to mac-12');
    windows[1].focused = false;
    windows[0].focused = true;
    await chat('commit everything here');
    expect(send).not.toHaveBeenCalled();
  });

  it('honors explicit project names and discards a selection on reset', async () => {
    const { chat, send } = await startWindowChat();
    await chat('switch to mac-12');
    await chat('commit changes in the other repo');
    expect(send).toHaveBeenCalledExactlyOnceWith('mac-11', 'commit changes in the other repo', expect.anything());
    await chat('switch to mac-12');
    await chat('/clear');
    expect((await chat('commit changes here')).interactivePrompt.options).toHaveLength(3);
    expect(send).toHaveBeenCalledOnce();
  });

  it('includes locally handled turns when the operator resumes a session', async () => {
    const { runtime, chat, model } = await startWindowChat();
    model.mockRestore();
    vi.spyOn(runtime.agent as any, 'resolveActiveAgentCli').mockReturnValue({ kind: 'codex', binary: 'codex' });
    vi.spyOn(runtime.agent as any, 'shouldUseCodexAppServer').mockReturnValue(true);
    const cli = vi.spyOn(runtime.agent, 'invokeClaudeCli').mockResolvedValue({
      text: 'Checked.', steps: [], skillsUsed: [], trace: [], toolEvents: [], stderr: '', exitCode: 0,
      cliKind: 'codex', sessionId: 'demo-session',
    });
    await chat('What is visible?');
    await chat('go to the star map window');
    await chat('I think VS Code.');
    await chat('What is visible?');
    expect(cli).toHaveBeenCalledTimes(2);
    const prompt = cli.mock.calls[1][0];
    expect(prompt).toContain('[Live Mac Delta Context]');
    expect(prompt).toContain('User: go to the star map window');
    expect(prompt).toContain('Steward: Switched to **Code** (star-map — Code)');
  });

  it('delegates a spoken commit to the verified VS Code workspace without starting an operator model', async () => {
    const { runtime } = await startTestHost();
    const windows = [
      makeWin({ id: 'mac-11', projectPath: '/demo/other', focused: true }),
      makeWin({ id: 'mac-12', projectPath: '/demo/star-map' }),
      makeWin({ id: 'mac-13', projectPath: '/demo/star-map', app: 'Cursor', agentKind: 'cursor' }),
    ];
    vi.spyOn(runtime.inventory, 'refresh').mockResolvedValue(windows);
    const model = vi.spyOn(runtime.agent as any, 'executeClaudeTurn').mockResolvedValue({ steps: ['model'] });
    const send = vi.spyOn(runtime.relay, 'handTaskToWindow').mockResolvedValue({
      delivered: true, windowId: 'mac-12', app: 'Code', newChatOpened: false, title: 'star-map', message: 'sent',
    });
    const result = await runtime.agent.handleRequest('Commit everything which is uncommitted in the star map repo on VS Code.');
    expect(result.deliveryConfirmed).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith('mac-12', 'Commit everything which is uncommitted in the star map repo',
      expect.objectContaining({ expectedProjectPath: '/demo/star-map', expectedApp: 'Code', newChat: false }));
    expect(model).not.toHaveBeenCalled();
    expect(result.markdown).toContain('Delivered');
    send.mockClear();
    vi.spyOn(runtime.relay, 'runIdeQuickAction').mockResolvedValue(activeChat);
    await runtime.agent.handleRequest('Can you also do one thing? Commit all the uncommitted changes in the star map VS Code window.');
    expect(send).toHaveBeenCalledExactlyOnceWith('mac-12', 'Commit all the uncommitted changes',
      expect.objectContaining({ expectedProjectPath: '/demo/star-map', expectedApp: 'Code' }));
    send.mockClear();
    expect((await runtime.agent.handleRequest('commit all the uncommitted changes')).interactivePrompt?.options).toHaveLength(3);
    expect((await runtime.agent.handleRequest('Commit changes in the absent repo on VS Code')).deliveryConfirmed).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
    await runtime.agent.handleRequest('What changed in the latest commit?');
    expect(model).toHaveBeenCalledOnce();
  });

  it('uses the live coding window but never a terminal, mismatched chat, or unverified workspace', async () => {
    const { runtime } = await startTestHost();
    const model = vi.spyOn(runtime.agent as any, 'executeClaudeTurn').mockResolvedValue({ steps: ['model'] });
    const send = vi.spyOn(runtime.relay, 'handTaskToWindow').mockResolvedValue({
      delivered: false, refused: true, windowId: 'mac-2', app: 'Code', newChatOpened: false, title: 'demo', message: '',
    });
    const invalid = [makeWin({ agentKind: 'terminal', app: 'Terminal', projectPath: '/demo' }),
      makeWin({ id: 'mac-9', projectPath: '/demo', workspaceMismatch: true }), makeWin({ id: 'mac-8' })];
    vi.spyOn(runtime.inventory, 'refresh').mockResolvedValueOnce(invalid).mockResolvedValue([
      ...invalid, makeWin({ id: 'mac-2', projectPath: '/demo' }), makeWin({ id: 'mac-3', projectPath: '/other' }),
    ]);
    expect((await runtime.agent.handleRequest('Edit server.ts and run tests')).deliveryConfirmed).toBe(false);
    expect(send).not.toHaveBeenCalled();
    const result = await runtime.agent.handleRequest('Please commit all changes', { clientContext: { liveViewWindowId: 'mac-2' } });
    expect(send).toHaveBeenCalledExactlyOnceWith('mac-2', 'Please commit all changes', expect.objectContaining({ expectedProjectPath: '/demo' }));
    expect(result.deliveryConfirmed).toBe(false);
    expect(model).not.toHaveBeenCalled();
  });
});
