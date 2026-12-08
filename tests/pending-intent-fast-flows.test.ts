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
    expect(systemPrompt).toContain('[PENDING RELAY INTENT -> "VS Code"]');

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
    expect(sysPrompt).toContain('Saved Fast Recipes (CHECK THESE FIRST');
    expect(sysPrompt).toContain('antigravity-fresh-chat');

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
