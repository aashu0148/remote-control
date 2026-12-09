import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chatTitlesMatch,
  isPlaceholderChatTitle,
  parseAgentDirectives,
  sanitizeBoundChatTitle,
  type WindowEntry,
} from '@steward/shared';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/server.js';
import { runIdeAction } from '../scripts/macos/ide-adapters.mjs';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop()!;
    await rt.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  vi.restoreAllMocks();
});

const VSCODE_CHROME_TEXT = [
  'EXPLORER',
  'SWORD-GAME',
  'SOURCE CONTROL',
  'main*',
  'Claude Code',
  'Ln 1, Col 1',
].join('\n');

function makeVscodeMultiTabUi(opts: {
  windowTitle: string;
  activeTab: 'Playing the game' | 'Coin counter and shop potions' | 'Graphics audit of chapter 1';
  composerValue?: string;
}) {
  const tabs = [
    { title: 'Playing the game', x: 260, width: 170 },
    { title: 'Coin counter and shop potions', x: 436, width: 220 },
    { title: 'Graphics audit of chapter 1', x: 662, width: 210 },
  ];
  return {
    trusted: true,
    matchedWindow: true,
    windowTitle: opts.windowTitle,
    windowX: 0,
    windowY: 33,
    windowWidth: 1440,
    windowHeight: 900,
    elements: [
      ...tabs.map((t) => ({
        role: 'AXTab',
        subrole: 'AXTabButton',
        title: t.title,
        description: t.title === opts.activeTab ? 'Claude Code active tab' : 'Claude Code tab',
        selected: t.title === opts.activeTab,
        x: t.x,
        y: 125,
        width: t.width,
        height: 32,
      })),
      {
        role: 'AXButton',
        title: 'New session',
        description: 'New session',
        x: 1320,
        y: 130,
        width: 28,
        height: 28,
      },
      {
        role: 'AXButton',
        title: 'Session history',
        description: 'Session history',
        x: 1354,
        y: 130,
        width: 28,
        height: 28,
      },
      {
        role: 'AXTextArea',
        title: 'Message input',
        description: 'Ask Claude',
        value: opts.composerValue ?? '',
        x: 340,
        y: 780,
        width: 760,
        height: 48,
      },
      {
        role: 'AXButton',
        title: 'Send message',
        description: 'Send message',
        x: 1120,
        y: 790,
        width: 28,
        height: 28,
      },
    ],
  };
}

function makeSwordGameWindow(title = 'Coin counter and shop po… — sword-game'): WindowEntry {
  return {
    id: 'mac-sword-1',
    app: 'Code',
    bundleId: 'com.microsoft.VSCode',
    pid: 744,
    title,
    projectPath: '/Users/test/coding/sword-game',
    projectName: 'sword-game',
    gitBranch: 'main',
    bounds: { x: 0, y: 33, width: 1440, height: 900 },
    focused: true,
    onCurrentSpace: true,
    minimized: false,
    isAgentApp: true,
    agentKind: 'vscode',
    status: 'idle',
    oneLineStatus: 'Idle',
    lastChangedAt: new Date().toISOString(),
    readerSource: 'accessibility',
    needsAttention: false,
  };
}

describe('Task bound-chat identity, switch-and-verify guards, and shared-window isolation', () => {
  it('matches bound chat titles accurately while rejecting wrong chats, placeholders, and numeric prefix collisions', () => {
    expect(chatTitlesMatch('Playing the game', 'Playing the game')).toBe(true);
    expect(chatTitlesMatch('Playing the game', 'playing the game')).toBe(true);
    expect(chatTitlesMatch('Coin counter and shop potions', 'Coin counter and shop po…')).toBe(true);
    expect(chatTitlesMatch('Graphics audit of chapte…', 'Graphics audit of chapter 1')).toBe(true);
    expect(chatTitlesMatch('Coin counter', 'Coin counter and shop potions')).toBe(true);

    // Distinct chats must never match
    expect(chatTitlesMatch('Playing the game', 'Coin counter and shop potions')).toBe(false);
    expect(chatTitlesMatch('Playing the game', 'Graphics audit of chapter 1')).toBe(false);
    expect(chatTitlesMatch('Chat 1', 'Chat 10')).toBe(false);

    // Placeholders never match named chats or persist as bound chats
    expect(isPlaceholderChatTitle('Claude Code')).toBe(true);
    expect(isPlaceholderChatTitle('Untitled')).toBe(true);
    expect(isPlaceholderChatTitle('New session')).toBe(true);
    expect(sanitizeBoundChatTitle('Claude Code')).toBeUndefined();
    expect(sanitizeBoundChatTitle('Playing the game')).toBe('Playing the game');
    expect(chatTitlesMatch('Playing the game', 'Claude Code')).toBe(false);
    expect(chatTitlesMatch('Claude Code', 'Playing the game')).toBe(false);
  });

  it('two tasks in one VS Code window: check-in for task A while task B chat is active switches to A and never sends into B', async () => {
    const homeDir = await makeTempDir('steward-chat-switch-ok-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');

    // Window currently has Task B's chat active (and VS Code window title shows Task B's truncated tab!)
    let activeChat = 'Coin counter and shop potions';
    const win = makeSwordGameWindow('Coin counter and shop po… — sword-game');

    vi.spyOn(host.inventory, 'getWindows').mockImplementation(() => [win]);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'resolveWindow').mockImplementation(async (id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'refresh').mockResolvedValue([win]);

    const chatContents: Record<string, string> = {
      'Playing the game': 'Fall damage discussion: player took 0 damage from 12m drop.',
      'Coin counter and shop potions': 'Coin counter & shop potion HUD implementation complete.',
    };
    vi.spyOn(host.inventory, 'readWindowOutput').mockImplementation(async () => ({
      windowId: win.id,
      app: win.app,
      title: win.title,
      markdown: chatContents[activeChat] ?? '',
      rawText: chatContents[activeChat] ?? '',
      source: 'accessibility',
      capturedAt: new Date().toISOString(),
      status: 'idle',
      oneLineStatus: 'Idle',
      contentHash: `hash-${activeChat}-${(chatContents[activeChat] ?? '').length}`,
    }));

    const runner = (host.relay as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;

    const sentByChat: Array<{ chat: string; message: string }> = [];
    const switchCalls: Array<{ chatTitle?: string; panel?: string }> = [];

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'ide-action' && args[0] === 'switch-chat') {
        const extra = JSON.parse(args[6] || '{}') as { chatTitle?: string; panel?: string };
        switchCalls.push(extra);
        if (extra.chatTitle === 'Playing the game') {
          activeChat = 'Playing the game';
          win.title = 'Playing the game — sword-game';
        }
        return JSON.stringify({
          ok: true,
          verified: true,
          action: 'switch-chat',
          adapter: 'vscode',
          panel: extra.panel || 'claude',
          windowId: win.id,
          app: win.app,
          selectedChat: activeChat,
        });
      }
      if (action === 'relay-message') {
        const msg = args[2] ?? '';
        sentByChat.push({ chat: activeChat, message: msg });
        chatContents[activeChat] = `${chatContents[activeChat]}\nUser: ${msg}`;
        return JSON.stringify({ sent: true, delivered: true });
      }
      if (action === 'screenshot') return '/tmp/shot.png';
      return '{}';
    });

    const taskA = await host.tasks.createTask({
      title: 'Fix fall damage',
      windowId: win.id,
      windowApp: 'Code',
      projectPath: win.projectPath,
      chatTitle: 'Playing the game',
      chatPanel: 'claude',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });
    const taskB = await host.tasks.createTask({
      title: 'Coin counter & shop potions',
      windowId: win.id,
      windowApp: 'Code',
      projectPath: win.projectPath,
      chatTitle: 'Coin counter and shop potions',
      chatPanel: 'claude',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });

    // Requirement 4: windowTitle must NOT store the transient chat tab prefix ("Coin counter and shop po…")!
    expect(taskA.windowTitle).toBe('sword-game');
    expect(taskB.windowTitle).toBe('sword-game');
    expect(taskA.chatTitle).toBe('Playing the game');
    expect(taskA.chatPanel).toBe('claude');

    let observedMarkdownDuringCheck = '';
    host.tasks.setCallbacks({
      executeTaskCheck: async (ctx) => {
        observedMarkdownDuringCheck = ctx.boundWindowOutput?.markdown ?? '';
        return {
          markdown: 'Checked fall damage chat and sent follow-up fix.',
          directive: {
            decision: 'Follow up on fall damage calculation',
            actionTaken: 'Relayed fall damage check-in',
            summary: 'Sent fall damage check-in to Playing the game.',
            progress: 50,
            status: 'active',
            relayInstruction: {
              windowId: win.id,
              message: 'Verify fall damage threshold triggers above 4m and run tests.',
            },
          },
        };
      },
    });

    const checkedA = await host.tasks.runCheck(taskA.id, 'scheduled');
    expect(checkedA).not.toBeNull();
    // Switched to Task A's chat BEFORE reading output AND BEFORE relaying!
    expect(switchCalls.length).toBeGreaterThanOrEqual(2);
    expect(switchCalls.every((c) => c.chatTitle === 'Playing the game' && c.panel === 'claude')).toBe(true);
    expect(observedMarkdownDuringCheck).toContain('Fall damage discussion');
    expect(observedMarkdownDuringCheck).not.toContain('Coin counter');

    // Delivered ONLY into Task A's chat ("Playing the game"), NEVER into Task B's chat!
    expect(sentByChat).toEqual([
      {
        chat: 'Playing the game',
        message: 'Verify fall damage threshold triggers above 4m and run tests.',
      },
    ]);
    expect(chatContents['Coin counter and shop potions']).not.toContain('fall damage');
  });

  it('two tasks in one window: refuses check-in and relay when active chat stays on task B (mismatch) — never sends into B', async () => {
    const homeDir = await makeTempDir('steward-chat-mismatch-refuse-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');

    const win = makeSwordGameWindow('Coin counter and shop po… — sword-game');
    vi.spyOn(host.inventory, 'getWindows').mockImplementation(() => [win]);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'resolveWindow').mockImplementation(async (id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'refresh').mockResolvedValue([win]);
    vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue({
      windowId: win.id,
      app: win.app,
      title: win.title,
      markdown: 'Coin counter & shop potions chat transcript.',
      rawText: 'Coin counter & shop potions chat transcript.',
      source: 'accessibility',
      capturedAt: new Date().toISOString(),
      status: 'idle',
      oneLineStatus: 'Idle',
      contentHash: 'hash-coin-only',
    });

    const runner = (host.relay as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;

    const relayScriptCalls: string[] = [];
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'ide-action' && args[0] === 'switch-chat') {
        // Simulate switch failing — active chat remains Task B's chat ("Coin counter and shop potions")!
        return JSON.stringify({
          ok: false,
          verified: false,
          refused: true,
          reason: 'tab_switch_failed',
          action: 'switch-chat',
          adapter: 'vscode',
          panel: 'claude',
          windowId: win.id,
          app: win.app,
          expectedChat: 'Playing the game',
          actualChat: 'Coin counter and shop potions',
          selectedChat: 'Coin counter and shop potions',
          error: 'Active chat is still "Coin counter and shop potions", not "Playing the game".',
        });
      }
      if (action === 'relay-message') {
        relayScriptCalls.push(args[2] ?? '');
        return JSON.stringify({ sent: true, delivered: true });
      }
      return '{}';
    });

    const taskA = await host.tasks.createTask({
      title: 'Fix fall damage',
      windowId: win.id,
      windowApp: 'Code',
      projectPath: win.projectPath,
      chatTitle: 'Playing the game',
      chatPanel: 'claude',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });
    await host.tasks.createTask({
      title: 'Coin counter & shop potions',
      windowId: win.id,
      windowApp: 'Code',
      projectPath: win.projectPath,
      chatTitle: 'Coin counter and shop potions',
      chatPanel: 'claude',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });

    let executeCheckCalled = false;
    host.tasks.setCallbacks({
      executeTaskCheck: async () => {
        executeCheckCalled = true;
        return {
          markdown: 'Should never run on wrong chat.',
          directive: {
            decision: 'Send',
            actionTaken: 'Send',
            summary: 'Send',
            relayInstruction: { windowId: win.id, message: 'DO NOT LAND IN COIN COUNTER' },
          },
        };
      },
    });

    // 1. Scheduled check-in for Task A must refuse BEFORE even calling executeTaskCheck or relay!
    const refusedCheck = await host.tasks.runCheck(taskA.id, 'scheduled');
    expect(executeCheckCalled).toBe(false);
    expect(relayScriptCalls).toEqual([]);
    expect(refusedCheck?.lastSummary).toMatch(/Coin counter and shop potions|Playing the game/i);
    expect(refusedCheck?.activity.some((a) => a.kind === 'error')).toBe(true);

    // 2. Direct RelayEngine.relayToWindow with bound chatTitle also refuses with ZERO relay-message calls!
    const directRelay = await host.relay.relayToWindow(win.id, 'DO NOT LAND IN COIN COUNTER', {
      actor: 'scheduler',
      chatTitle: 'Playing the game',
      chatPanel: 'claude',
    });
    expect(directRelay.delivered).toBe(false);
    expect(directRelay.refused).toBe(true);
    expect(directRelay.expectedChat).toBe('Playing the game');
    expect(directRelay.actualChat).toBe('Coin counter and shop potions');
    expect(relayScriptCalls).toEqual([]);
  });

  it('refuses relay if switch-chat succeeds on check-in start but chat switches to task B before relay fires (TOCTOU)', async () => {
    const homeDir = await makeTempDir('steward-chat-toctou-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');

    const win = makeSwordGameWindow('Playing the game — sword-game');
    vi.spyOn(host.inventory, 'getWindows').mockImplementation(() => [win]);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'resolveWindow').mockImplementation(async (id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'refresh').mockResolvedValue([win]);
    vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue({
      windowId: win.id,
      app: win.app,
      title: win.title,
      markdown: 'Fall damage work in progress.',
      rawText: 'Fall damage work in progress.',
      source: 'accessibility',
      capturedAt: new Date().toISOString(),
      status: 'idle',
      oneLineStatus: 'Idle',
      contentHash: 'hash-fall-1',
    });

    const runner = (host.relay as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;

    let switchAttempt = 0;
    const relayCalls: string[] = [];
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'ide-action' && args[0] === 'switch-chat') {
        switchAttempt += 1;
        if (switchAttempt === 1) {
          return JSON.stringify({
            ok: true,
            verified: true,
            action: 'switch-chat',
            adapter: 'vscode',
            panel: 'claude',
            windowId: win.id,
            app: win.app,
            selectedChat: 'Playing the game',
          });
        }
        // On second switch right before relay, tab drifted to Graphics audit and returns wrong selectedChat!
        return JSON.stringify({
          ok: true,
          verified: true,
          action: 'switch-chat',
          adapter: 'vscode',
          panel: 'claude',
          windowId: win.id,
          app: win.app,
          selectedChat: 'Graphics audit of chapter 1',
        });
      }
      if (action === 'relay-message') {
        relayCalls.push(args[2] ?? '');
        return JSON.stringify({ sent: true, delivered: true });
      }
      return '{}';
    });

    const taskA = await host.tasks.createTask({
      title: 'Fix fall damage',
      windowId: win.id,
      windowApp: 'Code',
      projectPath: win.projectPath,
      chatTitle: 'Playing the game',
      chatPanel: 'claude',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });

    host.tasks.setCallbacks({
      executeTaskCheck: async () => ({
        markdown: 'Follow up on fall damage.',
        directive: {
          decision: 'Send follow-up',
          actionTaken: 'Relaying fall damage prompt',
          summary: 'Tried to relay fall damage prompt.',
          relayInstruction: { windowId: win.id, message: 'Check fall damage clamping.' },
        },
      }),
    });

    const res = await host.tasks.runCheck(taskA.id, 'scheduled');
    expect(switchAttempt).toBe(2);
    expect(relayCalls).toEqual([]);
    expect(res?.activity.some((a) => a.kind === 'error' && /Refused relay/i.test(a.summary))).toBe(true);
  });

  it('marks an unbound task in a shared window as waiting_user asking which chat (never sends), and binds chat on user answer', async () => {
    const homeDir = await makeTempDir('steward-chat-unbound-shared-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');

    const win = makeSwordGameWindow('Graphics audit of chapte… — sword-game');
    vi.spyOn(host.inventory, 'getWindows').mockImplementation(() => [win]);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'resolveWindow').mockImplementation(async (id) => (id === win.id ? win : undefined));

    const runner = (host.relay as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;
    const relayCalls: string[] = [];
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'ide-action' && args[0] === 'read-reply') {
        return JSON.stringify({
          ok: true,
          verified: true,
          action: 'read-reply',
          adapter: 'vscode',
          panel: 'claude',
          windowId: win.id,
          app: win.app,
          selectedChat: 'Graphics audit of chapter 1',
          availableChats: [
            'Playing the game',
            'Coin counter and shop potions',
            'Graphics audit of chapter 1',
          ],
          replyText: 'Graphics audit progress',
        });
      }
      if (action === 'relay-message') {
        relayCalls.push(args[2] ?? '');
      }
      return '{}';
    });

    // Task A has NO bound chat; Task B shares the same window
    const taskA = await host.tasks.createTask({
      title: 'Fix fall damage',
      windowId: win.id,
      windowApp: 'Code',
      projectPath: win.projectPath,
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });
    await host.tasks.createTask({
      title: 'Graphics audit',
      windowId: win.id,
      windowApp: 'Code',
      projectPath: win.projectPath,
      chatTitle: 'Graphics audit of chapter 1',
      chatPanel: 'claude',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });

    let checkCalled = false;
    host.tasks.setCallbacks({
      executeTaskCheck: async () => {
        checkCalled = true;
        return { markdown: 'Should not run!' };
      },
    });

    const waitingA = await host.tasks.runCheck(taskA.id, 'scheduled');
    expect(checkCalled).toBe(false);
    expect(relayCalls).toEqual([]);
    expect(waitingA?.status).toBe('waiting_user');
    expect(waitingA?.pendingQuestion?.question).toMatch(/which chat/i);
    expect(waitingA?.pendingQuestion?.options.map((o) => o.label)).toContain('Playing the game');
    expect(waitingA?.schedule.nextCheckAt).toBeUndefined();

    // User picks "Playing the game" -> automatically binds taskA.chatTitle and resumes task!
    const playingOpt = waitingA!.pendingQuestion!.options.find((o) => o.label === 'Playing the game');
    expect(playingOpt).toBeDefined();
    const answered = await host.tasks.answerQuestion(taskA.id, {
      selectedOptionIds: [playingOpt!.id],
      runImmediately: false,
    });
    expect(answered?.status).toBe('active');
    expect(answered?.chatTitle).toBe('Playing the game');
    expect(answered?.pendingQuestion).toBeUndefined();
  });

  it('saves bound chat (chatTitle + chatPanel) from [STEWARD_TASK_ACTION], IDE actions, relays, and persists across restart', async () => {
    const homeDir = await makeTempDir('steward-chat-persist-');
    const host1 = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host1);
    host1.control.resume('test');

    const pairRes = await request(host1.app)
      .post('/api/auth/pair')
      .send({ code: host1.auth.getPairingCode(), passcode: '123456' });
    const token = pairRes.body.token as string;

    const win = makeSwordGameWindow('Graphics audit of chapte… — sword-game');
    vi.spyOn(host1.inventory, 'getWindows').mockImplementation(() => [win]);
    vi.spyOn(host1.inventory, 'getWindow').mockImplementation((id) => (id === win.id ? win : undefined));
    vi.spyOn(host1.inventory, 'resolveWindow').mockImplementation(async (id) => (id === win.id ? win : undefined));
    vi.spyOn(host1.inventory, 'refresh').mockResolvedValue([win]);
    vi.spyOn(host1.inventory, 'readWindowOutput').mockResolvedValue(null);

    // 1. [STEWARD_TASK_ACTION] create with chatTitle + chatPanel (and alias `chat`/`panel`)
    const parsed = parseAgentDirectives(
      'Created both tasks.\n' +
        '[STEWARD_TASK_ACTION]{"action":"create","title":"Fix fall damage","windowId":"mac-sword-1","windowApp":"Code","chatTitle":"Playing the game","chatPanel":"claude"}[/STEWARD_TASK_ACTION]\n' +
        '[STEWARD_TASK_ACTION]{"action":"create","title":"Coin counter","windowId":"mac-sword-1","windowApp":"Code","chat":"Coin counter and shop potions","panel":"claude"}[/STEWARD_TASK_ACTION]',
    );
    const createdSummaries = await host1.tasks.applyDirectives(parsed.taskActions);
    expect(createdSummaries).toHaveLength(2);
    const t1 = host1.tasks.get(createdSummaries[0].taskId)!;
    const t2 = host1.tasks.get(createdSummaries[1].taskId)!;
    expect(t1.chatTitle).toBe('Playing the game');
    expect(t1.chatPanel).toBe('claude');
    expect(t1.windowTitle).toBe('sword-game');
    expect(t2.chatTitle).toBe('Coin counter and shop potions');
    expect(t2.chatPanel).toBe('claude');

    // 2. Unbound Task 3 gets its chat saved when its first ide-action send-message targets a chat
    const t3 = await host1.tasks.createTask({
      title: 'Graphics audit',
      windowId: win.id,
      windowApp: 'Code',
      projectPath: win.projectPath,
    });
    expect(t3.chatTitle).toBeUndefined();

    const runner = (host1.relay as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'ide-action' && args[0] === 'send-message') {
        return JSON.stringify({
          ok: true,
          verified: true,
          delivered: true,
          action: 'send-message',
          adapter: 'vscode',
          panel: 'claude',
          windowId: win.id,
          app: win.app,
          selectedChat: 'Graphics audit of chapter 1',
        });
      }
      if (action === 'screenshot') return '/tmp/shot.png';
      return '{}';
    });

    const ideRes = await request(host1.app)
      .post(`/api/windows/${encodeURIComponent(win.id)}/ide-action`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        action: 'send-message',
        panel: 'claude',
        chatTitle: 'Graphics audit of chapter 1',
        message: 'Audit chapter 1 lighting and shadows',
        taskId: t3.id,
        captureScreenshot: false,
      });
    expect(ideRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 80));
    const t3After = host1.tasks.get(t3.id)!;
    expect(t3After.chatTitle).toBe('Graphics audit of chapter 1');
    expect(t3After.chatPanel).toBe('claude');

    // 3. Bound chats persist cleanly across restart in tasks.json
    await host1.close();
    runtimes.pop();

    const host2 = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host2);
    expect(host2.tasks.get(t1.id)?.chatTitle).toBe('Playing the game');
    expect(host2.tasks.get(t1.id)?.chatPanel).toBe('claude');
    expect(host2.tasks.get(t2.id)?.chatTitle).toBe('Coin counter and shop potions');
    expect(host2.tasks.get(t3.id)?.chatTitle).toBe('Graphics audit of chapter 1');
  });

  it('ide-adapters switch-chat and send-message switch VS Code tabs or refuse on mismatch, and never trust stale windowTitle as chat identity', async () => {
    // Active tab is "Coin counter and shop potions" even though windowTitle falsely says "Playing the game — sword-game"!
    let activeTab: 'Playing the game' | 'Coin counter and shop potions' | 'Graphics audit of chapter 1' =
      'Coin counter and shop potions';
    let allowSwitch = false;
    const typedByTab: Record<string, string[]> = {
      'Playing the game': [],
      'Coin counter and shop potions': [],
      'Graphics audit of chapter 1': [],
    };

    const makeDeps = () => ({
      sleep: async () => undefined,
      focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
      verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
      inspectUI: async () =>
        makeVscodeMultiTabUi({
          windowTitle: 'Playing the game — sword-game', // stale/misleading windowTitle!
          activeTab,
        }),
      clickElement: async () => ({ clicked: false }),
      mouseClick: async (x: number, y: number) => {
        // Tab 1 ("Playing the game") is at x=260..430, y=125..157
        if (allowSwitch && x >= 260 && x <= 420 && y >= 125 && y <= 157) {
          activeTab = 'Playing the game';
        }
        return { clicked: true, method: 'mouse_click', x, y };
      },
      typeText: async (text: string) => {
        typedByTab[activeTab].push(text);
        return { typed: true };
      },
      hotkey: async () => ({ sent: true }),
      readText: async () => ({
        source: 'accessibility',
        text: [
          VSCODE_CHROME_TEXT,
          `Existing conversation in ${activeTab}.`,
          ...typedByTab[activeTab].map((m) => `User: ${m}`),
        ].join('\n'),
        trusted: true,
        matchedWindow: true,
      }),
    });

    // 1. Switch fails -> send-message MUST REFUSE and NEVER type into "Coin counter and shop potions"
    const refusedRes = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 744,
        app: 'Code',
        windowId: 'mac-sword-1',
        panel: 'claude',
        chatTitle: 'Playing the game',
        message: 'Check fall damage curve',
      },
      makeDeps(),
    );
    expect(refusedRes.ok).toBe(false);
    expect(refusedRes.delivered).toBe(false);
    expect(refusedRes.refused).toBe(true);
    expect(refusedRes.reason).toBe('tab_switch_failed');
    expect(typedByTab['Coin counter and shop potions']).toEqual([]);
    expect(typedByTab['Playing the game']).toEqual([]);

    // 2. Switch succeeds -> switch-chat verifies active tab is "Playing the game", and send-message delivers ONLY there!
    allowSwitch = true;
    const swRes = await runIdeAction(
      {
        action: 'switch-chat',
        agentKind: 'vscode',
        pid: 744,
        app: 'Code',
        windowId: 'mac-sword-1',
        panel: 'claude',
        chatTitle: 'Playing the game',
      },
      makeDeps(),
    );
    expect(swRes.ok).toBe(true);
    expect(swRes.verified).toBe(true);
    expect(swRes.selectedChat).toBe('Playing the game');

    // Reset back to Task B tab and test send-message switching directly
    activeTab = 'Coin counter and shop potions';
    const okRes = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 744,
        app: 'Code',
        windowId: 'mac-sword-1',
        panel: 'claude',
        chatTitle: 'Playing the game',
        message: 'Check fall damage curve',
      },
      makeDeps(),
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.verified).toBe(true);
    expect(okRes.delivered).toBe(true);
    expect(okRes.selectedChat).toBe('Playing the game');
    expect(typedByTab['Playing the game']).toEqual(['Check fall damage curve']);
    expect(typedByTab['Coin counter and shop potions']).toEqual([]);
  });

  it('captures bound chatTitle + chatPanel automatically when a chat turn sends first message via hand-task --new-chat or --chat', async () => {
    const homeDir = await makeTempDir('steward-chat-agent-bind-');
    const mockBin = path.join(homeDir, 'mock-claude');
    await fs.writeFile(
      mockBin,
      `#!/usr/bin/env node
const toolUse = {
  type: 'assistant',
  message: {
    content: [
      {
        type: 'tool_use',
        id: 'tu_1',
        name: 'Bash',
        input: {
          command: 'scripts/steward-os.sh hand-task "mac-sword-1" "Fix fall damage" --new-chat --panel claude'
        }
      }
    ]
  }
};
const toolResult = {
  type: 'user',
  message: {
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'tu_1',
        content: JSON.stringify({
          ok: true,
          verified: true,
          delivered: true,
          newChatOpened: true,
          panel: 'claude',
          selectedChat: 'Playing the game',
          window: { id: 'mac-sword-1', app: 'Code', title: 'Playing the game — sword-game' }
        })
      }
    ]
  }
};
const finalText = 'Started a new Claude chat for fall damage and created the task.\\n[STEWARD_TASK_ACTION]{"action":"create","title":"Fix fall damage","windowId":"mac-sword-1","windowApp":"Code"}[/STEWARD_TASK_ACTION]';
console.log(JSON.stringify(toolUse));
console.log(JSON.stringify(toolResult));
console.log(JSON.stringify({ type: 'result', result: finalText, is_error: false }));
`,
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.control.resume('test');

    const win = makeSwordGameWindow('Playing the game — sword-game');
    vi.spyOn(host.inventory, 'getWindows').mockImplementation(() => [win]);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => (id === win.id ? win : undefined));

    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '123456' });
    const token = pairRes.body.token as string;

    const chatRes = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'Start a new chat in sword-game to fix fall damage and track it', channel: 'general', async: false });
    expect(chatRes.status).toBe(200);

    const tasks = host.tasks.list();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].title).toBe('Fix fall damage');
    expect(tasks[0].chatTitle).toBe('Playing the game');
    expect(tasks[0].chatPanel).toBe('claude');
    expect(tasks[0].windowTitle).toBe('sword-game');
  });

  it('non-tab IDE (Antigravity): send-message with chatTitle switches chat first or refuses on mismatch without typing', async () => {
    const baseWin = { windowX: 0, windowY: 0, windowWidth: 1400, windowHeight: 900, windowTitle: 'sword-game', trusted: true };
    const chatBUi = {
      ...baseWin,
      elements: [
        { role: 'AXButton', title: 'Search Conversations', x: 690, y: 85, width: 28, height: 28 },
        { role: 'AXButton', title: 'Conversation: Coin counter and shop potions', x: 720, y: 85, width: 280, height: 28 },
        { role: 'AXTextArea', title: 'Message input', description: 'Message input', value: '', x: 676, y: 820, width: 700, height: 40 },
        { role: 'AXButton', title: 'Send message', x: 1350, y: 860, width: 28, height: 28 },
      ],
    };

    const typed: string[] = [];
    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 1375,
        app: 'Antigravity IDE',
        windowId: 'mac-agy-1',
        chatTitle: 'Playing the game',
        message: 'Check fall damage',
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => chatBUi,
        clickElement: async () => ({ clicked: false }),
        mouseClick: async () => ({ clicked: true }),
        typeText: async (text: string) => {
          typed.push(text);
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({ source: 'accessibility', text: 'Coin counter discussion', trusted: true, matchedWindow: true }),
      },
    );

    expect(res.ok).toBe(false);
    expect(res.delivered).toBe(false);
    expect(res.refused).toBe(true);
    expect(res.expectedChat).toBe('Playing the game');
    expect(res.actualChat).toBe('Coin counter and shop potions');
    expect(typed).toEqual([]);
  });
});
