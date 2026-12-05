import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyAgentApp, isIdeQuickActionKind } from '../packages/shared/src/index.js';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/index.js';
import { extractChatItems, resolveAdapter, runIdeAction } from '../scripts/macos/ide-adapters.mjs';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startGlanceTestHost() {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-glance-'));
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

  return { runtime, token, runner };
}

describe('App classification for Glance & IDE Quick Actions', () => {
  it('never misclassifies web browsers as coding agents due to tab titles', () => {
    expect(classifyAgentApp('Google Chrome', 'Sign in or create an account | Claude.ai', 'com.google.Chrome')).toEqual({
      isAgentApp: false,
      agentKind: 'other',
    });
    expect(classifyAgentApp('Safari', 'Cursor Documentation', 'com.apple.Safari')).toEqual({
      isAgentApp: false,
      agentKind: 'other',
    });
    expect(classifyAgentApp('Arc', 'Antigravity Release Notes', 'company.thebrowser.Browser')).toEqual({
      isAgentApp: false,
      agentKind: 'other',
    });
  });

  it('keeps VS Code classified as vscode even when a Claude or Codex tab is open', () => {
    expect(classifyAgentApp('Code', 'Claude Code — full-stack', 'com.microsoft.VSCode')).toEqual({
      isAgentApp: true,
      agentKind: 'vscode',
    });
    expect(classifyAgentApp('Antigravity IDE', 'remote-control', 'com.google.antigravity-ide')).toEqual({
      isAgentApp: true,
      agentKind: 'antigravity',
    });
    expect(classifyAgentApp('Conductor', 'workspace-alpha', 'com.conductor.app')).toEqual({
      isAgentApp: true,
      agentKind: 'conductor',
    });
    expect(classifyAgentApp('Cursor', 'my-app', 'com.todesktop.230313mzl4w4u92')).toEqual({
      isAgentApp: true,
      agentKind: 'cursor',
    });

    expect(isIdeQuickActionKind('antigravity')).toBe(true);
    expect(isIdeQuickActionKind('vscode')).toBe(true);
    expect(isIdeQuickActionKind('conductor')).toBe(true);
    expect(isIdeQuickActionKind('cursor')).toBe(true);
    expect(isIdeQuickActionKind('other')).toBe(false);
    expect(isIdeQuickActionKind('terminal')).toBe(false);
  });
});

describe('Glance Window Switching & Verified Screenshots', () => {
  it('switches from Antigravity to off-space Chrome, verifies focus, and captures Chrome (not Antigravity)', async () => {
    const { runtime, token, runner } = await startGlanceTestHost();

    let windowsState = [
      {
        id: 'mac-197',
        app: 'Antigravity IDE',
        bundleId: 'com.google.antigravity-ide',
        pid: 1375,
        title: 'remote-control',
        x: 57,
        y: 44,
        width: 1356,
        height: 891,
        focused: true,
        onCurrentSpace: true,
        minimized: false,
      },
      {
        id: 'mac-81',
        app: 'Google Chrome',
        bundleId: 'com.google.Chrome',
        pid: 735,
        title: 'Docs — Google Chrome',
        x: 0,
        y: 33,
        width: 1512,
        height: 949,
        focused: false,
        onCurrentSpace: false,
        minimized: false,
      },
    ];

    const capturedWindowIds: string[] = [];
    const focusedArgs: string[][] = [];

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (['focus-window', 'ide-action', 'relay-message'].includes(action)) {
        runtime.control.assertCanAct();
      }
      switch (action) {
        case 'list-windows':
          return JSON.stringify(windowsState);
        case 'focus-window': {
          focusedArgs.push(args);
          const targetId = args[2];
          windowsState = windowsState.map((w) => ({
            ...w,
            focused: w.id === targetId,
            onCurrentSpace: w.id === targetId ? true : w.onCurrentSpace,
          }));
          return JSON.stringify({
            focused: true,
            verified: true,
            frontmostPid: Number(args[0]),
            frontmostApp: args[1],
            targetPid: Number(args[0]),
            targetWindowId: targetId,
            windowExists: true,
            onCurrentSpace: true,
            minimized: false,
          });
        }
        case 'screenshot': {
          const [outPath, winId] = args;
          capturedWindowIds.push(winId ?? '');
          await fs.writeFile(outPath, TINY_PNG);
          return outPath;
        }
        case 'read-window':
          return JSON.stringify({ source: 'accessibility', text: 'Chrome page content', dialogs: [] });
        default:
          return '{}';
      }
    });

    await runtime.inventory.refresh(false);

    // Tap Chrome while currently viewing Antigravity
    const res = await request(runtime.app)
      .post('/api/windows/mac-81/focus')
      .set('Authorization', `Bearer ${token}`)
      .send({ captureScreenshot: true, readOutput: true });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.verified).toBe(true);
    expect(res.body.focused).toBe(true);
    expect(res.body.window.id).toBe('mac-81');
    expect(res.body.window.focused).toBe(true);
    expect(res.body.window.onCurrentSpace).toBe(true);
    expect(res.body.screenshotUrl).toMatch(/^\/api\/screenshots\/shot_/);
    expect(focusedArgs[0]).toEqual(['735', 'Google Chrome', 'mac-81', 'com.google.Chrome']);
    expect(capturedWindowIds).toEqual(['mac-81']);
  });

  it('returns HTTP 422 with clear error when macOS fails to switch focus to target window', async () => {
    const { runtime, token, runner } = await startGlanceTestHost();

    const windowsState = [
      {
        id: 'mac-197',
        app: 'Antigravity IDE',
        bundleId: 'com.google.antigravity-ide',
        pid: 1375,
        title: 'remote-control',
        x: 57,
        y: 44,
        width: 1356,
        height: 891,
        focused: true,
        onCurrentSpace: true,
        minimized: false,
      },
      {
        id: 'mac-81',
        app: 'Google Chrome',
        bundleId: 'com.google.Chrome',
        pid: 735,
        title: 'Docs',
        x: 0,
        y: 33,
        width: 1512,
        height: 949,
        focused: false,
        onCurrentSpace: false,
        minimized: false,
      },
    ];

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string) => {
      if (action === 'list-windows') return JSON.stringify(windowsState);
      if (action === 'focus-window') {
        const err = new Error('focus failed') as Error & { stdout?: string };
        err.stdout = JSON.stringify({
          focused: false,
          verified: false,
          frontmostPid: 1375,
          frontmostApp: 'Antigravity IDE',
          targetPid: 735,
          targetWindowId: 'mac-81',
          onCurrentSpace: false,
          reason: 'window_on_other_space',
        });
        throw err;
      }
      return '{}';
    });

    await runtime.inventory.refresh(false);

    const res = await request(runtime.app)
      .post('/api/windows/mac-81/focus')
      .set('Authorization', `Bearer ${token}`)
      .send({ captureScreenshot: true });

    expect(res.status).toBe(422);
    expect(res.body.ok).toBe(false);
    expect(res.body.verified).toBe(false);
    expect(res.body.error).toContain('Could not switch to Google Chrome');
    expect(res.body.error).toContain('window on other space');
  });

  it('auto-focuses an off-space window on /screenshot when active, and returns a clear error when paused', async () => {
    const { runtime, token, runner } = await startGlanceTestHost();

    let chromeOnCurrentSpace = false;
    let focusCalled = false;

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'list-windows') {
        return JSON.stringify([
          {
            id: 'mac-81',
            app: 'Google Chrome',
            bundleId: 'com.google.Chrome',
            pid: 735,
            title: 'Docs',
            x: 0,
            y: 33,
            width: 1512,
            height: 949,
            focused: chromeOnCurrentSpace,
            onCurrentSpace: chromeOnCurrentSpace,
            minimized: false,
          },
        ]);
      }
      if (action === 'focus-window') {
        runtime.control.assertCanAct();
        focusCalled = true;
        chromeOnCurrentSpace = true;
        return JSON.stringify({ focused: true, verified: true, onCurrentSpace: true });
      }
      if (action === 'screenshot') {
        if (!chromeOnCurrentSpace) {
          throw new Error('Could not capture window mac-81 (window on another Space)');
        }
        await fs.writeFile(args[0], TINY_PNG);
        return args[0];
      }
      return '{}';
    });

    await runtime.inventory.refresh(false);

    // While paused, screenshot refuses to return wrong window and explains clearly
    runtime.control.pause('phone');
    const pausedShot = await request(runtime.app)
      .post('/api/windows/mac-81/screenshot')
      .set('Authorization', `Bearer ${token}`);
    expect(pausedShot.status).toBe(500);
    expect(pausedShot.body.error).toContain('another macOS Desktop');
    expect(pausedShot.body.error).toContain('Resume Steward');
    expect(focusCalled).toBe(false);

    // Once active, screenshot auto-focuses Chrome first and succeeds
    runtime.control.resume('phone');
    const activeShot = await request(runtime.app)
      .post('/api/windows/mac-81/screenshot')
      .set('Authorization', `Bearer ${token}`);
    expect(activeShot.status).toBe(200);
    expect(focusCalled).toBe(true);
    expect(activeShot.body.windowId).toBe('mac-81');
    expect(activeShot.body.url).toMatch(/^\/api\/screenshots\/shot_/);
  });
});

describe('Direct Per-App IDE Quick-Action Adapters (Antigravity, VS Code Claude/Codex, Conductor, Cursor)', () => {
  function makeMockDeps(scenario: {
    focusOk?: boolean;
    trusted?: boolean;
    initialUi: Record<string, unknown>;
    afterClickUi?: Record<string, unknown>;
    afterSwitchUi?: Record<string, unknown>;
    initialText?: string;
    afterText?: string;
    clickMatch?: (spec: Record<string, unknown>) => { clicked: boolean; label?: string; method?: string };
  }) {
    let clickCount = 0;
    let typedMessages: string[] = [];
    let clickedSpecs: Record<string, unknown>[] = [];
    let mouseClicks: Array<{ x: number; y: number }> = [];

    const deps = {
      sleep: async () => undefined,
      focusWindow: async (pid: number, app: string, windowId: string) => ({
        focused: scenario.focusOk !== false,
        verified: scenario.focusOk !== false,
        frontmostPid: scenario.focusOk !== false ? pid : 9999,
        frontmostApp: scenario.focusOk !== false ? app : 'OtherApp',
        targetPid: pid,
        targetWindowId: windowId,
        onCurrentSpace: scenario.focusOk !== false,
        reason: scenario.focusOk !== false ? null : 'frontmost_is_OtherApp',
      }),
      verifyFocus: async (pid: number, windowId: string) => ({
        focused: scenario.focusOk !== false,
        verified: scenario.focusOk !== false,
        targetPid: pid,
        targetWindowId: windowId,
        onCurrentSpace: scenario.focusOk !== false,
      }),
      inspectUI: async () => {
        if (scenario.trusted === false) return { trusted: false, elements: [] };
        if (clickCount >= 2 && scenario.afterSwitchUi) return scenario.afterSwitchUi;
        if (clickCount >= 1 && scenario.afterClickUi) return scenario.afterClickUi;
        return scenario.initialUi;
      },
      clickElement: async (_pid: number, _winId: string, spec: Record<string, unknown>) => {
        clickedSpecs.push(spec);
        if (scenario.clickMatch) {
          const res = scenario.clickMatch(spec);
          if (res.clicked) clickCount += 1;
          return res;
        }
        clickCount += 1;
        return { clicked: true, label: 'Mock Button', method: 'ax_press' };
      },
      mouseClick: async (x: number, y: number) => {
        mouseClicks.push({ x, y });
        clickCount += 1;
        return { clicked: true, method: 'mouse_click', x, y };
      },
      typeText: async (text: string) => {
        typedMessages.push(text);
        clickCount += 1;
        return { typed: true };
      },
      hotkey: async () => ({ sent: true }),
      readText: async () => ({
        source: 'accessibility',
        text: clickCount >= 1 ? (scenario.afterText ?? scenario.initialText ?? '') : (scenario.initialText ?? ''),
        trusted: scenario.trusted !== false,
      }),
    };

    return { deps, getState: () => ({ clickCount, typedMessages, clickedSpecs, mouseClicks }) };
  }

  it('Antigravity adapter: new-chat, list-chats, switch-chat, and send-message with verification', async () => {
    const baseWin = { windowX: 57, windowY: 44, windowWidth: 1356, windowHeight: 891, windowTitle: 'remote-control', trusted: true };
    const initialUi = {
      ...baseWin,
      elements: [
        { role: 'AXButton', title: 'Toggle Sidebar', description: '', help: '', value: '', domId: '', x: 663, y: 85, width: 28, height: 28 },
        { role: 'AXButton', title: 'Search Conversations', description: '', help: '', value: '', domId: '', x: 691, y: 85, width: 28, height: 28 },
        { role: 'AXButton', title: 'Conversation: Fix Steward Bug', description: '', help: '', value: '', domId: '', x: 723, y: 85, width: 206, height: 28 },
        { role: 'AXButton', title: 'New Conversation', description: '', help: '', value: '', domId: '', x: 1345, y: 85, width: 28, height: 28 },
        { role: 'AXTextArea', title: 'Message input', description: 'Message input', help: '', value: '', domId: '', x: 676, y: 820, width: 716, height: 40 },
        { role: 'AXButton', title: 'Send message', description: '', help: '', value: '', domId: '', x: 1362, y: 862, width: 28, height: 28 },
      ],
    };

    // 1. New chat
    const newChatUi = {
      ...baseWin,
      elements: [
        { role: 'AXButton', title: 'New Conversation', description: '', help: '', value: '', domId: '', x: 1345, y: 85, width: 28, height: 28 },
        { role: 'AXTextArea', title: 'Message input', description: 'Message input', help: '', value: '', domId: '', x: 676, y: 820, width: 716, height: 40 },
      ],
    };
    const mNew = makeMockDeps({
      initialUi,
      afterClickUi: newChatUi,
      initialText: 'Old conversation text',
      afterText: '',
      clickMatch: (spec) =>
        (spec.exactLabels as string[] | undefined)?.includes('New Conversation')
          ? { clicked: true, label: 'New Conversation', method: 'ax_press' }
          : { clicked: false },
    });
    const newRes = await runIdeAction(
      { action: 'new-chat', agentKind: 'antigravity', pid: 1375, app: 'Antigravity IDE', windowId: 'mac-197' },
      mNew.deps,
    );
    expect(newRes.ok).toBe(true);
    expect(newRes.verified).toBe(true);
    expect(newRes.buttonClicked).toBe('New Conversation');

    // 2. List chats (history)
    const historyOpenUi = {
      ...baseWin,
      elements: [
        ...initialUi.elements,
        { role: 'AXButton', title: 'Fix Glance Window Switching', description: '', help: '', value: '', domId: '', x: 680, y: 150, width: 260, height: 34 },
        { role: 'AXButton', title: 'Refactor Auth Middleware', description: '', help: '', value: '', domId: '', x: 680, y: 192, width: 260, height: 34 },
      ],
    };
    const mList = makeMockDeps({
      initialUi,
      afterClickUi: historyOpenUi,
      clickMatch: (spec) =>
        (spec.exactLabels as string[] | undefined)?.includes('Search Conversations')
          ? { clicked: true, label: 'Search Conversations', method: 'ax_press' }
          : { clicked: false },
    });
    const listRes = await runIdeAction(
      { action: 'list-chats', agentKind: 'antigravity', pid: 1375, app: 'Antigravity IDE', windowId: 'mac-197' },
      mList.deps,
    );
    expect(listRes.ok).toBe(true);
    expect(listRes.verified).toBe(true);
    expect(listRes.historyVisible).toBe(true);
    expect(listRes.chats.map((c: { title: string }) => c.title)).toEqual([
      'Fix Glance Window Switching',
      'Refactor Auth Middleware',
    ]);

    // 3. Switch chat
    const switchedUi = {
      ...baseWin,
      elements: [
        { role: 'AXButton', title: 'Conversation: Refactor Auth Middleware', description: '', help: '', value: '', domId: '', x: 723, y: 85, width: 240, height: 28 },
        { role: 'AXTextArea', title: 'Message input', description: 'Message input', help: '', value: '', domId: '', x: 676, y: 820, width: 716, height: 40 },
      ],
    };
    const mSwitch = makeMockDeps({
      initialUi,
      afterClickUi: historyOpenUi,
      afterSwitchUi: switchedUi,
      initialText: 'Old chat content',
      afterText: 'Auth middleware refactor details',
      clickMatch: (spec) => {
        if ((spec.exactLabels as string[] | undefined)?.includes('Search Conversations')) {
          return { clicked: true, label: 'Search Conversations', method: 'ax_press' };
        }
        if ((spec.containsLabels as string[] | undefined)?.includes('Refactor Auth Middleware')) {
          return { clicked: true, label: 'Refactor Auth Middleware', method: 'mouse_click' };
        }
        return { clicked: false };
      },
    });
    const switchRes = await runIdeAction(
      {
        action: 'switch-chat',
        agentKind: 'antigravity',
        pid: 1375,
        app: 'Antigravity IDE',
        windowId: 'mac-197',
        chatTitle: 'Refactor Auth Middleware',
      },
      mSwitch.deps,
    );
    expect(switchRes.ok).toBe(true);
    expect(switchRes.verified).toBe(true);
    expect(switchRes.selectedChat).toBe('Refactor Auth Middleware');

    // 4. Send message (focuses Message input, NOT Monaco code editor, verifies delivery)
    const mSend = makeMockDeps({
      initialUi: {
        ...baseWin,
        elements: [
          { role: 'AXTextArea', title: 'Editor content', description: 'Code editor', help: '', value: 'const x = 1;', domId: '', x: 100, y: 300, width: 500, height: 500 },
          ...initialUi.elements,
        ],
      },
      afterClickUi: initialUi,
      initialText: 'Previous reply',
      afterText: 'Previous reply\nUser: Run the unit tests now',
    });
    const sendRes = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 1375,
        app: 'Antigravity IDE',
        windowId: 'mac-197',
        message: 'Run the unit tests now',
      },
      mSend.deps,
    );
    expect(sendRes.ok).toBe(true);
    expect(sendRes.verified).toBe(true);
    expect(sendRes.delivered).toBe(true);
    // Clicked inside Message input (x=1034, y=840), NOT Monaco editor (x=350, y=550)!
    expect(mSend.getState().mouseClicks[0].x).toBeGreaterThan(670);
    expect(mSend.getState().typedMessages).toEqual(['Run the unit tests now']);
  });

  it('VS Code adapter: supports both Claude Code panel (New session / Session history) and Codex panel (New thread / Threads)', async () => {
    const baseWin = { windowX: 0, windowY: 33, windowWidth: 1512, windowHeight: 949, windowTitle: 'full-stack', trusted: true };
    const claudePanelUi = {
      ...baseWin,
      elements: [
        { role: 'AXButton', title: 'Thermo-nuclear review of frontend', description: '', help: '', value: '', domId: '', x: 324, y: 108, width: 300, height: 28 },
        { role: 'AXButton', title: 'Session history', description: 'Session history', help: '', value: '', domId: '', x: 1437, y: 108, width: 28, height: 28 },
        { role: 'AXButton', title: 'New session', description: 'New session', help: '', value: '', domId: '', x: 1469, y: 108, width: 28, height: 28 },
        { role: 'AXTextArea', title: 'Message input', description: 'Message input', help: '', value: '', domId: '', x: 572, y: 852, width: 678, height: 40 },
        { role: 'AXButton', title: 'Send message', description: '', help: '', value: '', domId: '', x: 1219, y: 897, width: 26, height: 26 },
      ],
    };

    const mClaude = makeMockDeps({
      initialUi: claudePanelUi,
      afterClickUi: {
        ...baseWin,
        elements: claudePanelUi.elements.filter((e) => e.title !== 'Thermo-nuclear review of frontend'),
      },
      clickMatch: (spec) =>
        (spec.exactLabels as string[] | undefined)?.includes('New session')
          ? { clicked: true, label: 'New session', method: 'ax_press' }
          : { clicked: false },
    });
    const claudeRes = await runIdeAction(
      { action: 'new-chat', agentKind: 'vscode', pid: 744, app: 'Code', windowId: 'mac-75', panel: 'auto' },
      mClaude.deps,
    );
    expect(claudeRes.ok).toBe(true);
    expect(claudeRes.verified).toBe(true);
    expect(claudeRes.panel).toBe('claude');
    expect(claudeRes.buttonClicked).toBe('New session');

    // Codex panel inside VS Code
    const codexPanelUi = {
      ...baseWin,
      elements: [
        { role: 'AXButton', title: 'Threads', description: 'Threads', help: '', value: '', domId: '', x: 1400, y: 108, width: 28, height: 28 },
        { role: 'AXButton', title: 'New thread', description: 'New thread', help: '', value: '', domId: '', x: 1440, y: 108, width: 28, height: 28 },
        { role: 'AXTextArea', title: 'Ask Codex', description: 'Ask Codex', help: '', value: '', domId: '', x: 572, y: 852, width: 678, height: 40 },
      ],
    };
    const mCodex = makeMockDeps({
      initialUi: codexPanelUi,
      afterClickUi: codexPanelUi,
      initialText: 'Previous Codex thread output...',
      afterText: '',
      clickMatch: (spec) =>
        (spec.exactLabels as string[] | undefined)?.includes('New thread')
          ? { clicked: true, label: 'New thread', method: 'ax_press' }
          : { clicked: false },
    });
    const codexRes = await runIdeAction(
      { action: 'new-chat', agentKind: 'vscode', pid: 744, app: 'Code', windowId: 'mac-75', panel: 'codex' },
      mCodex.deps,
    );
    expect(codexRes.ok).toBe(true);
    expect(codexRes.verified).toBe(true);
    expect(codexRes.panel).toBe('codex');
    expect(codexRes.buttonClicked).toBe('New thread');
  });

  it('Conductor and Cursor adapters: list chats, new chat, and fail honestly when verification fails', async () => {
    expect(resolveAdapter('conductor', 'Conductor')?.id).toBe('conductor');
    expect(resolveAdapter('cursor', 'Cursor')?.id).toBe('cursor');

    // Conductor with always-visible left sidebar chats
    const conductorUi = {
      windowX: 0,
      windowY: 30,
      windowWidth: 1400,
      windowHeight: 900,
      windowTitle: 'Conductor',
      trusted: true,
      elements: [
        { role: 'AXButton', title: 'New chat', description: '', help: '', value: '', domId: '', x: 20, y: 70, width: 120, height: 32 },
        { role: 'AXRow', title: 'feat/payments-stripe', description: '', help: '', value: '', domId: '', x: 20, y: 140, width: 220, height: 36, selected: true },
        { role: 'AXRow', title: 'fix/oauth-callback', description: '', help: '', value: '', domId: '', x: 20, y: 184, width: 220, height: 36, selected: false },
      ],
    };
    const mConductor = makeMockDeps({
      initialUi: conductorUi,
      clickMatch: () => ({ clicked: false }),
    });
    const conductorList = await runIdeAction(
      { action: 'list-chats', agentKind: 'conductor', pid: 900, app: 'Conductor', windowId: 'mac-900' },
      mConductor.deps,
    );
    expect(conductorList.ok).toBe(true);
    expect(conductorList.verified).toBe(true);
    expect(conductorList.chats.map((c: { title: string }) => c.title)).toEqual([
      'feat/payments-stripe',
      'fix/oauth-callback',
    ]);

    // Cursor: clear error if focus fails
    const mFocusFail = makeMockDeps({
      focusOk: false,
      initialUi: { elements: [], trusted: true },
    });
    const failFocusRes = await runIdeAction(
      { action: 'new-chat', agentKind: 'cursor', pid: 901, app: 'Cursor', windowId: 'mac-901' },
      mFocusFail.deps,
    );
    expect(failFocusRes.ok).toBe(false);
    expect(failFocusRes.verified).toBe(false);
    expect(failFocusRes.error).toContain('Could not focus Cursor');

    // Cursor: clear error if message stays unsent in composer
    const cursorUnsentUi = {
      windowX: 0,
      windowY: 30,
      windowWidth: 1400,
      windowHeight: 900,
      windowTitle: 'Cursor',
      trusted: true,
      elements: [
        { role: 'AXTextArea', title: 'Chat input', description: 'Ask anything', help: '', value: 'hello world unsent', domId: '', x: 900, y: 800, width: 400, height: 44 },
      ],
    };
    const mUnsent = makeMockDeps({
      initialUi: cursorUnsentUi,
      afterClickUi: cursorUnsentUi,
      clickMatch: () => ({ clicked: false }),
    });
    const unsentRes = await runIdeAction(
      { action: 'send-message', agentKind: 'cursor', pid: 901, app: 'Cursor', windowId: 'mac-901', message: 'hello world unsent' },
      mUnsent.deps,
    );
    expect(unsentRes.ok).toBe(false);
    expect(unsentRes.verified).toBe(false);
    expect(unsentRes.delivered).toBe(false);
    expect(unsentRes.error).toContain('stayed in the input box');

    // Strict new-chat verification: if existing conversation title & text did NOT change, report failure honestly
    const stuckChatUi = {
      windowX: 0,
      windowY: 33,
      windowWidth: 1512,
      windowHeight: 949,
      windowTitle: 'full-stack',
      trusted: true,
      elements: [
        { role: 'AXButton', title: 'Existing Important Chat', description: '', help: '', value: '', domId: '', x: 324, y: 108, width: 300, height: 28 },
        { role: 'AXButton', title: 'New session', description: '', help: '', value: '', domId: '', x: 1469, y: 108, width: 28, height: 28 },
        { role: 'AXTextArea', title: 'Message input', description: '', help: '', value: '', domId: '', x: 572, y: 852, width: 678, height: 40 },
      ],
    };
    const mStuckNew = makeMockDeps({
      initialUi: stuckChatUi,
      afterClickUi: stuckChatUi,
      initialText: 'Long existing conversation body that never cleared when popover absorbed the click.',
      afterText: 'Long existing conversation body that never cleared when popover absorbed the click.',
    });
    const stuckNewRes = await runIdeAction(
      { action: 'new-chat', agentKind: 'vscode', pid: 744, app: 'Code', windowId: 'mac-75', panel: 'claude' },
      mStuckNew.deps,
    );
    expect(stuckNewRes.ok).toBe(false);
    expect(stuckNewRes.verified).toBe(false);
    expect(stuckNewRes.error).toContain('previous chat is still open');
  });

  it('extractChatItems filters out IDE toolbar chrome and deduplicates real chat rows', () => {
    const before = { windowX: 0, windowY: 0, windowWidth: 1400, windowHeight: 900, elements: [] };
    const after = {
      windowX: 0,
      windowY: 0,
      windowWidth: 1400,
      windowHeight: 900,
      elements: [
        { role: 'AXButton', title: 'Close (⌘W)', description: '', help: '', value: '', domId: '', x: 500, y: 100, width: 120, height: 24 },
        { role: 'AXButton', title: 'New session', description: '', help: '', value: '', domId: '', x: 500, y: 100, width: 120, height: 24 },
        { role: 'AXButton', title: 'Debug WebSocket reconnect', description: '', help: '', value: '', domId: '', x: 500, y: 150, width: 260, height: 32 },
        { role: 'AXButton', title: 'Debug WebSocket reconnect', description: '', help: '', value: '', domId: '', x: 500, y: 150, width: 260, height: 32 },
        { role: 'AXButton', title: 'Add Stripe webhook handler', description: '', help: '', value: '', domId: '', x: 500, y: 190, width: 260, height: 32 },
      ],
    };
    const out = extractChatItems(before, after, {});
    expect(out.chats.map((c: { title: string }) => c.title)).toEqual([
      'Debug WebSocket reconnect',
      'Add Stripe webhook handler',
    ]);
  });
});

describe('Host API /api/windows/:id/ide-action End-to-End', () => {
  it('executes direct IDE actions, captures fresh screenshot, enforces pause guard, and returns 422 on unverified action', async () => {
    const { runtime, token, runner } = await startGlanceTestHost();

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'ide-action' && args[0] !== 'read-reply') {
        runtime.control.assertCanAct();
      }
      if (action === 'list-windows') {
        return JSON.stringify([
          {
            id: 'mac-197',
            app: 'Antigravity IDE',
            bundleId: 'com.google.antigravity-ide',
            pid: 1375,
            title: 'remote-control',
            x: 57,
            y: 44,
            width: 1356,
            height: 891,
            focused: true,
            onCurrentSpace: true,
            minimized: false,
          },
          {
            id: 'mac-81',
            app: 'Google Chrome',
            bundleId: 'com.google.Chrome',
            pid: 735,
            title: 'Docs',
            x: 0,
            y: 33,
            width: 1512,
            height: 949,
            focused: false,
            onCurrentSpace: true,
            minimized: false,
          },
        ]);
      }
      if (action === 'screenshot') {
        await fs.writeFile(args[0], TINY_PNG);
        return args[0];
      }
      if (action === 'read-window') {
        return JSON.stringify({ source: 'accessibility', text: 'Agent ready for new task.', dialogs: [] });
      }
      if (action === 'ide-action') {
        const ideAct = args[0];
        if (ideAct === 'new-chat') {
          return JSON.stringify({
            ok: true,
            verified: true,
            action: 'new-chat',
            adapter: 'antigravity',
            windowId: 'mac-197',
            app: 'Antigravity IDE',
            buttonClicked: 'New Conversation',
            detail: 'Started a new chat in Antigravity',
          });
        }
        if (ideAct === 'switch-chat') {
          const err = new Error('switch failed') as Error & { stdout?: string };
          err.stdout = JSON.stringify({
            ok: false,
            verified: false,
            action: 'switch-chat',
            adapter: 'antigravity',
            windowId: 'mac-197',
            app: 'Antigravity IDE',
            error: 'Could not locate chat "Missing Chat" inside Antigravity history.',
          });
          throw err;
        }
      }
      return '{}';
    });

    await runtime.inventory.refresh(false);

    // 1. Successful verified new-chat
    const okRes = await request(runtime.app)
      .post('/api/windows/mac-197/ide-action')
      .set('Authorization', `Bearer ${token}`)
      .send({ action: 'new-chat' });
    expect(okRes.status).toBe(200);
    expect(okRes.body.ok).toBe(true);
    expect(okRes.body.verified).toBe(true);
    expect(okRes.body.buttonClicked).toBe('New Conversation');
    expect(okRes.body.screenshotUrl).toMatch(/^\/api\/screenshots\/shot_/);

    // 2. Unverified switch-chat returns HTTP 422 with clear error
    const failRes = await request(runtime.app)
      .post('/api/windows/mac-197/ide-action')
      .set('Authorization', `Bearer ${token}`)
      .send({ action: 'switch-chat', chatTitle: 'Missing Chat' });
    expect(failRes.status).toBe(422);
    expect(failRes.body.ok).toBe(false);
    expect(failRes.body.verified).toBe(false);
    expect(failRes.body.error).toContain('Missing Chat');

    // 3. Non-IDE window (Google Chrome) returns 422 clearly
    const chromeRes = await request(runtime.app)
      .post('/api/windows/mac-81/ide-action')
      .set('Authorization', `Bearer ${token}`)
      .send({ action: 'new-chat' });
    expect(chromeRes.status).toBe(422);
    expect(chromeRes.body.error).toContain('not available for Google Chrome');

    // 4. Paused state strictly blocks mutating IDE actions (HTTP 423)
    runtime.control.pause('phone');
    const pausedRes = await request(runtime.app)
      .post('/api/windows/mac-197/ide-action')
      .set('Authorization', `Bearer ${token}`)
      .send({ action: 'new-chat' });
    expect(pausedRes.status).toBe(423);
    expect(pausedRes.body.code).toBe('PAUSED');
  });
});
