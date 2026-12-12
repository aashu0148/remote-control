import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeAgentOutput,
  detectConversationWorkspaceMismatch,
  type WindowEntry,
} from '@steward/shared';
import { autoMineRecipesFromLogs } from '../packages/host/src/recipes.js';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/server.js';
import { executeHandTask } from '../scripts/lib/fast-flows.mjs';
import { runIdeAction } from '../scripts/macos/ide-adapters.mjs';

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
    const rt = runtimes.pop()!;
    await rt.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  vi.restoreAllMocks();
});

function makeAntigravityWindow(overrides: Partial<WindowEntry> = {}): WindowEntry {
  return {
    id: 'mac-agy-1',
    app: 'Antigravity',
    bundleId: 'com.google.antigravity',
    pid: 1375,
    title: 'remote-control',
    projectPath: '/Users/test/coding/remote-control',
    projectName: 'remote-control',
    gitBranch: 'main',
    bounds: { x: 0, y: 33, width: 1440, height: 900 },
    focused: true,
    onCurrentSpace: true,
    minimized: false,
    isAgentApp: true,
    agentKind: 'antigravity',
    status: 'idle',
    oneLineStatus: 'Idle',
    lastChangedAt: new Date().toISOString(),
    readerSource: 'accessibility',
    needsAttention: false,
    ...overrides,
  };
}

describe('Cross-workspace conversation detection, window inventory attribution, and send guards', () => {
  it('detects the "This conversation is in a different workspace." banner and workspace folder mismatch without attributing working status', () => {
    const rawBannerText = [
      'Conversation: Full Game Bug Fixing Playthrough',
      'This conversation is in a different workspace.',
      'Open sword-game',
      '## Conversation Log',
      '## Agent working',
      'Inspect core gameplay systems and controls…',
    ].join('\n');

    const mismatch = detectConversationWorkspaceMismatch({
      rawText: rawBannerText,
      windowProjectPath: '/Users/test/coding/remote-control',
      windowProjectName: 'remote-control',
    });
    expect(mismatch.mismatch).toBe(true);
    expect(mismatch.reason).toBe('different_workspace_banner');
    expect(mismatch.conversationWorkspace).toBe('sword-game');

    const analyzed = analyzeAgentOutput(rawBannerText, 'prev-hash-different', 1, 300, {
      app: 'Antigravity',
      title: 'remote-control',
      agentKind: 'antigravity',
      source: 'accessibility',
      projectPath: '/Users/test/coding/remote-control',
      projectName: 'remote-control',
    });
    expect(analyzed.workspaceMismatch).toBe(true);
    expect(analyzed.workspaceMismatchReason).toBe('different_workspace_banner');
    expect(analyzed.status).toBe('idle'); // NEVER attributed as working!
    expect(analyzed.chatTitle).toBe('Full Game Bug Fixing Playthrough');
    expect(analyzed.oneLineStatus).toContain('Workspace mismatch');
    expect(analyzed.oneLineStatus).toContain('Full Game Bug Fixing Playthrough');
    expect(analyzed.oneLineStatus).not.toContain('Inspect core gameplay systems');

    // Also catches folder mismatch via "Select project, current: sword-game" even without banner text
    const rawFolderMismatch = [
      'Conversation: Full Game Bug Fixing Playthrough',
      'Select project, current: sword-game',
      '## Conversation Log',
      '## Agent working',
      'Running gameplay tests…',
    ].join('\n');
    const folderAnalyzed = analyzeAgentOutput(rawFolderMismatch, 'prev-hash', 1, 300, {
      app: 'Antigravity',
      title: 'remote-control',
      agentKind: 'antigravity',
      source: 'accessibility',
      projectPath: '/Users/test/coding/remote-control',
      projectName: 'remote-control',
    });
    expect(folderAnalyzed.workspaceMismatch).toBe(true);
    expect(folderAnalyzed.workspaceMismatchReason).toBe('workspace_folder_mismatch');
    expect(folderAnalyzed.conversationWorkspace).toBe('sword-game');
    expect(folderAnalyzed.status).toBe('idle');

    // When conversation DOES belong to this workspace, working status names the exact conversation
    const matchingText = [
      'Conversation: URL Sync Routing',
      'Select project, current: remote-control',
      '## Conversation Log',
      '## Agent working',
      'Running vitest suite…',
    ].join('\n');
    const okAnalyzed = analyzeAgentOutput(matchingText, 'prev-hash', 1, 300, {
      app: 'Antigravity',
      title: 'remote-control',
      agentKind: 'antigravity',
      source: 'accessibility',
      projectPath: '/Users/test/coding/remote-control',
      projectName: 'remote-control',
    });
    expect(okAnalyzed.workspaceMismatch).toBeUndefined();
    expect(okAnalyzed.status).toBe('working');
    expect(okAnalyzed.chatTitle).toBe('URL Sync Routing');
    expect(okAnalyzed.oneLineStatus).toContain('Working [URL Sync Routing]');
  });

  it('prevents cross-workspace conversation on screen from polluting window status, task progress, check-ins, and pending recheck', async () => {
    const homeDir = await makeTempDir('steward-cross-ws-host-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');

    const runner = (host.inventory as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;

    const remoteWinRaw = {
      id: 'mac-agy-remote',
      app: 'Antigravity',
      bundleId: 'com.google.antigravity',
      pid: 1375,
      title: 'remote-control',
      x: 0,
      y: 33,
      width: 1440,
      height: 900,
      focused: true,
      onCurrentSpace: true,
      minimized: false,
    };

    const crossWsText = [
      'This conversation is in a different workspace.',
      'Open sword-game',
      '## Conversation Log',
      '## Agent working',
      'Inspect core gameplay systems and controls…',
    ].join('\n');

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string) => {
      if (action === 'list-windows') return JSON.stringify([remoteWinRaw]);
      if (action === 'read-window') {
        return JSON.stringify({
          source: 'accessibility',
          text: crossWsText,
          dialogs: [],
          windowTitle: 'remote-control',
        });
      }
      if (action === 'inspect-ui') {
        return JSON.stringify({
          trusted: true,
          matchedWindow: true,
          windowTitle: 'remote-control',
          elements: [
            { role: 'AXButton', title: 'Conversation: Full Game Bug Fixing Playthrough', x: 720, y: 85, width: 260, height: 28 },
            { role: 'AXStaticText', value: 'This conversation is in a different workspace.', x: 720, y: 120, width: 320, height: 22 },
          ],
        });
      }
      return '{}';
    });

    await host.inventory.refresh(false);
    // Attach known projectPath on the live window entry (simulating WindowContextEnricher)
    const liveWin = host.inventory.getWindow('mac-agy-remote')!;
    liveWin.projectPath = '/Users/test/coding/remote-control';
    liveWin.projectName = 'remote-control';

    const urlSyncTask = await host.tasks.createTask({
      title: 'URL sync routing',
      windowId: 'mac-agy-remote',
      windowApp: 'Antigravity',
      projectPath: '/Users/test/coding/remote-control',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });
    const initialSummary = urlSyncTask.lastSummary;

    const output = await host.inventory.readWindowOutput('mac-agy-remote', { allowOcr: false });
    expect(output?.workspaceMismatch).toBe(true);
    expect(output?.status).toBe('idle');
    expect(output?.chatTitle).toBe('Full Game Bug Fixing Playthrough');

    const updatedWin = host.inventory.getWindow('mac-agy-remote')!;
    expect(updatedWin.status).toBe('idle');
    expect(updatedWin.workspaceMismatch).toBe(true);
    expect(updatedWin.activeChatTitle).toBe('Full Game Bug Fixing Playthrough');
    expect(updatedWin.oneLineStatus).toContain('Workspace mismatch');
    expect(updatedWin.oneLineStatus).toContain('Full Game Bug Fixing Playthrough');

    // Passive output & transition events MUST NOT log cross-workspace progress on urlSyncTask!
    host.tasks.onWindowOutputObserved(updatedWin, output!, 'inventory');
    host.tasks.onWindowTransition({
      window: { ...updatedWin, status: 'working' },
      previousStatus: 'idle',
      nextStatus: 'working',
      reason: 'Inspect core gameplay systems and controls',
    });
    const afterPassive = host.tasks.get(urlSyncTask.id)!;
    expect(afterPassive.progress).toBe(0);
    expect(afterPassive.lastSummary).toBe(initialSummary);

    // Task check-in MUST refuse/report couldn't read instead of calling executeTaskCheck on cross-workspace text!
    let checkCalled = false;
    host.tasks.setCallbacks({
      executeTaskCheck: async () => {
        checkCalled = true;
        return { markdown: 'Should never run on cross-workspace chat!' };
      },
    });
    const checked = await host.tasks.runCheck(urlSyncTask.id, 'scheduled');
    expect(checkCalled).toBe(false);
    expect(checked?.status).toBe('active'); // NOT marked blocked
    expect(checked?.lastSummary).toMatch(/different workspace|couldn't read/i);
    expect(checked?.progress).toBe(0);

    // PendingRecheck MUST NOT auto-resolve a waiting_user task from a cross-workspace conversation!
    await host.tasks.updateTask(urlSyncTask.id, { status: 'waiting_user' });
    const recheckRes = await host.pendingRecheck.recheck({
      scope: 'tasks',
      taskIds: [urlSyncTask.id],
      force: true,
    });
    expect(recheckRes.resolved).toEqual([]);
    expect(host.tasks.get(urlSyncTask.id)?.status).toBe('waiting_user');

    // Window inventory summary in agent system prompt MUST show which conversation & mismatch flag!
    const { prompt } = await host.agent.buildSystemPrompt('general', 'check windows');
    expect(prompt).toContain('chat="Full Game Bug Fixing Playthrough"');
    expect(prompt).toContain('workspaceMismatch=true');
  });

  it('refuses send-message, hand-task, and relayToWindow into a cross-workspace conversation by default, allowing explicit override', async () => {
    const baseWin = {
      windowX: 0,
      windowY: 33,
      windowWidth: 1440,
      windowHeight: 900,
      windowTitle: 'remote-control',
      trusted: true,
      matchedWindow: true,
    };
    const crossWsUi = {
      ...baseWin,
      elements: [
        { role: 'AXButton', title: 'Conversation: Full Game Bug Fixing Playthrough', x: 720, y: 85, width: 260, height: 28 },
        { role: 'AXStaticText', value: 'This conversation is in a different workspace.', x: 720, y: 120, width: 320, height: 22 },
        { role: 'AXTextArea', title: 'Message input', description: 'Message input', value: '', x: 676, y: 820, width: 716, height: 40 },
        { role: 'AXButton', title: 'Send message', x: 1362, y: 862, width: 28, height: 28 },
      ],
    };

    const typedMessages: string[] = [];
    const makeDeps = () => ({
      sleep: async () => undefined,
      focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
      verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
      inspectUI: async () => crossWsUi,
      clickElement: async () => ({ clicked: false }),
      mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
      typeText: async (text: string) => {
        typedMessages.push(text);
        return { typed: true };
      },
      hotkey: async () => ({ sent: true }),
      readText: async () => ({
        source: 'accessibility',
        text: [
          'This conversation is in a different workspace.',
          'Open sword-game',
          'Existing sword-game conversation text.',
          ...typedMessages.map((m) => `User: ${m}`),
        ].join('\n'),
        trusted: true,
        matchedWindow: true,
      }),
    });

    // 1. ide-action send-message refuses by default
    const refusedSend = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 1375,
        app: 'Antigravity',
        windowId: 'mac-agy-remote',
        windowProjectPath: '/Users/test/coding/remote-control',
        message: 'Add URL sync query param',
      },
      makeDeps(),
    );
    expect(refusedSend.ok).toBe(false);
    expect(refusedSend.delivered).toBe(false);
    expect(refusedSend.refused).toBe(true);
    expect(refusedSend.reason).toBe('conversation_workspace_mismatch');
    expect(refusedSend.workspaceMismatch).toBe(true);
    expect(typedMessages).toEqual([]);

    // 2. hand-task surfaces the refusal cleanly without retrying
    let sendCalls = 0;
    const handRes = await executeHandTask(
      ['mac-agy-remote', 'Add URL sync query param', '--repo', '/Users/test/coding/remote-control'],
      {
        platform: 'darwin',
        skipDiskInspection: true,
        history: { knownProjects: [], tasks: [] },
        listLiveWindows: async () => [
          {
            id: 'mac-agy-remote',
            app: 'Antigravity',
            pid: 1375,
            title: 'remote-control',
            projectPath: '/Users/test/coding/remote-control',
            agentKind: 'antigravity',
          },
        ],
        runPlatformScript: async (action: string, args: string[]) => {
          if (action === 'ide-action' && args[0] === 'send-message') {
            sendCalls += 1;
            const payload = JSON.parse(args[6] || '{}');
            const out = await runIdeAction(
              {
                ...payload,
                action: 'send-message',
                agentKind: 'antigravity',
                pid: 1375,
                app: 'Antigravity',
                windowId: 'mac-agy-remote',
              },
              makeDeps(),
            );
            return JSON.stringify(out);
          }
          return '{}';
        },
      },
    );
    expect(handRes.exitCode).toBe(1);
    expect(handRes.payload.refused).toBe(true);
    expect(handRes.payload.reason).toBe('conversation_workspace_mismatch');
    expect(handRes.payload.delivered).toBe(false);
    expect(sendCalls).toBe(1);
    expect(typedMessages).toEqual([]);

    // 3. Explicit override allowProjectMismatch: true allows sending
    const overrideSend = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 1375,
        app: 'Antigravity',
        windowId: 'mac-agy-remote',
        windowProjectPath: '/Users/test/coding/remote-control',
        allowProjectMismatch: true,
        message: 'Add URL sync query param',
      },
      makeDeps(),
    );
    expect(overrideSend.ok).toBe(true);
    expect(overrideSend.delivered).toBe(true);
    expect(typedMessages).toEqual(['Add URL sync query param']);

    // 4. RelayEngine.relayToWindow refuses when readWindowOutput reports workspaceMismatch
    const homeDir = await makeTempDir('steward-relay-ws-guard-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');

    const win = makeAntigravityWindow({ id: 'mac-agy-remote' });
    vi.spyOn(host.inventory, 'getWindows').mockImplementation(() => [win]);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'resolveWindow').mockImplementation(async (id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue({
      windowId: win.id,
      app: win.app,
      title: win.title,
      chatTitle: 'Full Game Bug Fixing Playthrough',
      conversationWorkspace: 'sword-game',
      workspaceMismatch: true,
      workspaceMismatchReason: 'different_workspace_banner',
      markdown: 'Existing sword-game conversation text.',
      rawText: 'This conversation is in a different workspace.\nOpen sword-game\nExisting sword-game conversation text.',
      source: 'accessibility',
      capturedAt: new Date().toISOString(),
      status: 'idle',
      oneLineStatus: 'Workspace mismatch [Full Game Bug Fixing Playthrough] — conversation is in sword-game',
      contentHash: 'hash-ws-mismatch',
    });

    const relayRunner = (host.relay as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;
    const relaySpy = vi.spyOn(relayRunner, 'runOsScript').mockResolvedValue('{}');

    const relayRefused = await host.relay.relayToWindow(win.id, 'Add URL sync query param', {
      actor: 'agent',
    });
    expect(relayRefused.delivered).toBe(false);
    expect(relayRefused.refused).toBe(true);
    expect(relayRefused.reason).toBe('conversation_workspace_mismatch');
    expect(relaySpy).not.toHaveBeenCalled();
  });
});

describe('Two tasks bound to the same window with different chats', () => {
  it('isolates passive status/transitions per bound chat and never marks task A blocked when chat B is on screen', async () => {
    const homeDir = await makeTempDir('steward-dual-chat-same-win-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');

    let visibleChat = 'Graphics Audit';
    let allowSwitch = false;

    const win = makeAntigravityWindow({
      id: 'mac-agy-sword',
      title: 'sword-game',
      projectPath: '/Users/test/coding/sword-game',
      projectName: 'sword-game',
      activeChatTitle: 'Graphics Audit',
      status: 'idle',
      oneLineStatus: '[Graphics Audit] Lighting pass done',
    });

    vi.spyOn(host.inventory, 'getWindows').mockImplementation(() => [win]);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'resolveWindow').mockImplementation(async (id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'refresh').mockResolvedValue([win]);

    const chatBodies: Record<string, string> = {
      'Full Game Bug Fixing Playthrough': 'Playthrough step 3/5 running smoothly in background.',
      'Graphics Audit': 'Graphics audit complete: shadow cascades tuned.',
    };

    vi.spyOn(host.inventory, 'readWindowOutput').mockImplementation(async () => ({
      windowId: win.id,
      app: win.app,
      title: win.title,
      chatTitle: visibleChat,
      markdown: chatBodies[visibleChat] ?? '',
      rawText: chatBodies[visibleChat] ?? '',
      source: 'accessibility',
      capturedAt: new Date().toISOString(),
      status: 'working',
      oneLineStatus: `Working [${visibleChat}] — ${chatBodies[visibleChat]}`,
      contentHash: `hash-${visibleChat}`,
    }));

    const runner = (host.relay as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'ide-action' && args[0] === 'switch-chat') {
        const extra = JSON.parse(args[6] || '{}') as { chatTitle?: string };
        if (allowSwitch && extra.chatTitle === 'Full Game Bug Fixing Playthrough') {
          visibleChat = 'Full Game Bug Fixing Playthrough';
          win.activeChatTitle = visibleChat;
          return JSON.stringify({
            ok: true,
            verified: true,
            action: 'switch-chat',
            adapter: 'antigravity',
            windowId: win.id,
            app: win.app,
            selectedChat: visibleChat,
          });
        }
        return JSON.stringify({
          ok: false,
          verified: false,
          refused: true,
          reason: 'requested_chat_not_found',
          action: 'switch-chat',
          adapter: 'antigravity',
          windowId: win.id,
          app: win.app,
          expectedChat: extra.chatTitle,
          actualChat: visibleChat,
          selectedChat: visibleChat,
          error: `Could not locate chat "${extra.chatTitle}" inside Antigravity's history list.`,
        });
      }
      return '{}';
    });

    const taskPlaythrough = await host.tasks.createTask({
      title: 'Full game playthrough',
      windowId: win.id,
      windowApp: 'Antigravity',
      projectPath: win.projectPath,
      chatTitle: 'Full Game Bug Fixing Playthrough',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });
    const taskAudit = await host.tasks.createTask({
      title: 'Graphics audit',
      windowId: win.id,
      windowApp: 'Antigravity',
      projectPath: win.projectPath,
      chatTitle: 'Graphics Audit',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });
    const initialPlaythroughSummary = taskPlaythrough.lastSummary;

    // 1. Passive window output from "Graphics Audit" ONLY updates taskAudit — NEVER taskPlaythrough!
    const auditOut = await host.inventory.readWindowOutput(win.id);
    host.tasks.onWindowOutputObserved(win, auditOut!, 'inventory');

    expect(host.tasks.get(taskAudit.id)?.lastSummary).toContain('Graphics Audit');
    expect(host.tasks.get(taskAudit.id)?.progress).toBeGreaterThan(0);
    expect(host.tasks.get(taskPlaythrough.id)?.progress).toBe(0);
    expect(host.tasks.get(taskPlaythrough.id)?.lastSummary).toBe(initialPlaythroughSummary);

    // 2. Check-in for taskPlaythrough while switch-chat fails:
    //    MUST NOT call executeTaskCheck on "Graphics Audit" and MUST NOT mark taskPlaythrough blocked!
    let observedMarkdown = '';
    let checkCalls = 0;
    host.tasks.setCallbacks({
      executeTaskCheck: async (ctx) => {
        checkCalls += 1;
        observedMarkdown = ctx.boundWindowOutput?.markdown ?? '';
        return {
          markdown: 'Playthrough is running fine.',
          directive: {
            decision: 'Keep monitoring playthrough',
            actionTaken: 'Read playthrough chat',
            summary: 'Playthrough step 3/5 running smoothly.',
            progress: 60,
            status: 'active',
          },
        };
      },
    });

    const failedCheck = await host.tasks.runCheck(taskPlaythrough.id, 'scheduled');
    expect(checkCalls).toBe(0);
    expect(failedCheck?.status).toBe('active'); // Never falsely blocked!
    expect(failedCheck?.progress).toBe(0);
    expect(failedCheck?.lastSummary).not.toContain('Graphics audit complete');

    // 3. Once switch-chat succeeds, check-in switches to taskPlaythrough's own chat and reads ONLY it!
    allowSwitch = true;
    const okCheck = await host.tasks.runCheck(taskPlaythrough.id, 'scheduled');
    expect(checkCalls).toBe(1);
    expect(observedMarkdown).toContain('Playthrough step 3/5');
    expect(observedMarkdown).not.toContain('Graphics audit');
    expect(okCheck?.status).toBe('active');
    expect(okCheck?.progress).toBe(60);
  });
});

describe('Antigravity switch-chat by title (Agent Manager / open sidebar) & ide-switch-and-read recipe', () => {
  it('switch-chat locates a chat that list-chats just returned in Antigravity Agent Manager left sidebar (including top ry < 0.15 rows)', async () => {
    // Antigravity Agent Manager layout: left sidebar at x=12..280 (rx < 0.25), top chat row at y=110 (ry = 0.09 < 0.15!)
    const baseWin = {
      windowX: 0,
      windowY: 33,
      windowWidth: 1440,
      windowHeight: 900,
      windowTitle: 'Antigravity',
      trusted: true,
      matchedWindow: true,
    };

    let activeChat = 'URL Sync Routing';
    let sidebarOpen = true;
    let toggleClicks = 0;

    const makeUi = () => ({
      ...baseWin,
      elements: [
        { role: 'AXButton', title: 'Toggle Sidebar', x: 16, y: 56, width: 28, height: 28 },
        { role: 'AXButton', title: 'New Conversation', x: 52, y: 56, width: 120, height: 28 },
        ...(sidebarOpen
          ? [
              {
                role: 'AXButton',
                title: 'Steward Vs Claude Code Gap Analysis',
                selected: activeChat === 'Steward Vs Claude Code Gap Analysis',
                x: 16,
                y: 110, // ry = (110 + 16 - 33)/900 = 0.103 (< 0.15!)
                width: 248,
                height: 32,
              },
              {
                role: 'AXButton',
                title: 'URL Sync Routing',
                selected: activeChat === 'URL Sync Routing',
                x: 16,
                y: 150,
                width: 248,
                height: 32,
              },
              {
                role: 'AXButton',
                title: 'Full Game Bug Fixing Playthrough',
                selected: activeChat === 'Full Game Bug Fixing Playthrough',
                x: 16,
                y: 190,
                width: 248,
                height: 32,
              },
            ]
          : []),
        { role: 'AXHeading', title: activeChat, x: 340, y: 60, width: 420, height: 28 },
        { role: 'AXTextArea', title: 'Message input', value: '', x: 340, y: 820, width: 960, height: 42 },
      ],
    });

    const deps = {
      sleep: async () => undefined,
      focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
      verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
      inspectUI: async () => makeUi(),
      clickElement: async () => ({ clicked: false }),
      mouseClick: async (x: number, y: number) => {
        if (x >= 10 && x <= 48 && y >= 50 && y <= 90) {
          toggleClicks += 1;
          sidebarOpen = !sidebarOpen;
          return { clicked: true, method: 'mouse_click', x, y };
        }
        if (sidebarOpen && x >= 16 && x <= 264 && y >= 110 && y <= 142) {
          activeChat = 'Steward Vs Claude Code Gap Analysis';
          return { clicked: true, method: 'mouse_click', x, y };
        }
        return { clicked: true, method: 'mouse_click', x, y };
      },
      typeText: async () => ({ typed: true }),
      hotkey: async () => ({ sent: true }),
      readText: async () => ({
        source: 'accessibility',
        text: `Active transcript for ${activeChat}`,
        trusted: true,
        matchedWindow: true,
      }),
    };

    // 1. list-chats finds the chat in Agent Manager's left sidebar without toggling it closed
    const listRes = await runIdeAction(
      {
        action: 'list-chats',
        agentKind: 'antigravity',
        pid: 1375,
        app: 'Antigravity',
        windowId: 'mac-agy-mgr',
      },
      deps,
    );
    expect(listRes.ok).toBe(true);
    expect(listRes.chats.map((c: { title: string }) => c.title)).toContain('Steward Vs Claude Code Gap Analysis');
    expect(toggleClicks).toBe(0);

    // 2. switch-chat immediately finds that exact chat by title and switches cleanly!
    const switchRes = await runIdeAction(
      {
        action: 'switch-chat',
        agentKind: 'antigravity',
        pid: 1375,
        app: 'Antigravity',
        windowId: 'mac-agy-mgr',
        chatTitle: 'Steward Vs Claude Code Gap Analysis',
      },
      deps,
    );
    expect(switchRes.ok).toBe(true);
    expect(switchRes.verified).toBe(true);
    expect(switchRes.selectedChat).toBe('Steward Vs Claude Code Gap Analysis');
    expect(toggleClicks).toBe(0);

    // 3. read-reply with chatTitle verifies the active chat matches, and refuses on wrong chatTitle!
    const readOk = await runIdeAction(
      {
        action: 'read-reply',
        agentKind: 'antigravity',
        pid: 1375,
        app: 'Antigravity',
        windowId: 'mac-agy-mgr',
        chatTitle: 'Steward Vs Claude Code Gap Analysis',
      },
      deps,
    );
    expect(readOk.ok).toBe(true);
    expect(readOk.selectedChat).toBe('Steward Vs Claude Code Gap Analysis');
    expect(readOk.replyText).toContain('Steward Vs Claude Code Gap Analysis');

    const readWrong = await runIdeAction(
      {
        action: 'read-reply',
        agentKind: 'antigravity',
        pid: 1375,
        app: 'Antigravity',
        windowId: 'mac-agy-mgr',
        chatTitle: 'URL Sync Routing',
      },
      deps,
    );
    expect(readWrong.ok).toBe(false);
    expect(readWrong.refused).toBe(true);
    expect(readWrong.reason).toBe('chat_mismatch');
    expect(readWrong.replyText).toBe('');
  });

  it('repairs ide-switch-and-read recipe so switch failure aborts with JSON error and success passes chatTitle to read-reply', async () => {
    const tmpHome = await makeTempDir('steward-recipe-switch-read-');
    const recipesDir = path.join(tmpHome, 'recipes');
    const tracesPath = path.join(tmpHome, 'traces.jsonl');
    const auditPath = path.join(tmpHome, 'audit.jsonl');

    const traces = [1, 2].map((i) => ({
      traceId: `trc_${i}`,
      timestamp: `2026-12-12T10:0${i}:00.000Z`,
      durationMs: 1200,
      outcome: 'ok',
      toolEvents: [
        {
          kind: 'tool_use',
          name: 'Bash',
          inputSummary: `scripts/steward-os.sh ide-action switch-chat antigravity 1375 "Antigravity" mac-197 "" '{"chatTitle":"Steward Vs Claude Code Gap Analysis"}'`,
        },
        { kind: 'tool_result', isError: false },
        {
          kind: 'tool_use',
          name: 'Bash',
          inputSummary: `scripts/steward-os.sh ide-action read-reply antigravity 1375 "Antigravity" mac-197 ""`,
        },
        { kind: 'tool_result', isError: false },
      ],
    }));
    await fs.writeFile(tracesPath, traces.map((t) => JSON.stringify(t)).join('\n') + '\n', 'utf8');
    await fs.writeFile(auditPath, '', 'utf8');

    const mined = await autoMineRecipesFromLogs({
      recipesDir,
      tracesLogPath: tracesPath,
      auditLogPath: auditPath,
    });
    expect(mined.created).toContain('ide-switch-and-read');

    const recipePath = path.join(recipesDir, 'ide-switch-and-read.sh');
    const mockScriptsDir = path.join(tmpHome, 'mock-scripts');
    await fs.mkdir(mockScriptsDir, { recursive: true });
    const callLogPath = path.join(tmpHome, 'calls.log');

    await fs.writeFile(
      path.join(mockScriptsDir, 'steward-os.sh'),
      `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${callLogPath}"
SUB="$2"
EXTRA="\${8:-}"
if [[ "$SUB" == "switch-chat" && "\${MOCK_FAIL_SWITCH:-0}" == "1" ]]; then
  echo '{"ok":false,"verified":false,"reason":"requested_chat_not_found","error":"Could not locate chat"}'
  exit 1
fi
if [[ "$SUB" == "switch-chat" ]]; then
  echo '{"ok":true,"verified":true,"selectedChat":"Steward Vs Claude Code Gap Analysis"}'
  exit 0
fi
if [[ "$SUB" == "read-reply" ]]; then
  echo "{\\"ok\\":true,\\"verified\\":true,\\"extraPassed\\":$EXTRA}"
  exit 0
fi
`,
      { mode: 0o755 },
    );

    // 1. Success path: passes chatTitle JSON to BOTH switch-chat and read-reply
    const okRun = await execFileAsync(
      recipePath,
      ['antigravity', '1375', 'Antigravity', 'mac-197', 'Steward Vs Claude Code Gap Analysis'],
      { env: { ...process.env, STEWARD_SCRIPTS_DIR: mockScriptsDir } },
    );
    const okJson = JSON.parse(okRun.stdout.trim());
    expect(okJson.ok).toBe(true);
    expect(okJson.extraPassed).toEqual({ chatTitle: 'Steward Vs Claude Code Gap Analysis' });

    // 2. Failure path: prints switch-chat JSON error, exits non-zero, and NEVER calls read-reply!
    await fs.writeFile(callLogPath, '', 'utf8');
    let failErr: (Error & { stdout?: string; code?: number }) | null = null;
    try {
      await execFileAsync(
        recipePath,
        ['antigravity', '1375', 'Antigravity', 'mac-197', 'Missing Chat'],
        { env: { ...process.env, STEWARD_SCRIPTS_DIR: mockScriptsDir, MOCK_FAIL_SWITCH: '1' } },
      );
    } catch (err) {
      failErr = err as Error & { stdout?: string; code?: number };
    }
    expect(failErr).not.toBeNull();
    expect(failErr?.code).toBe(1);
    expect(JSON.parse(failErr?.stdout?.trim() || '{}')).toMatchObject({
      ok: false,
      reason: 'requested_chat_not_found',
    });
    const loggedCalls = await fs.readFile(callLogPath, 'utf8');
    expect(loggedCalls).toContain('ide-action switch-chat');
    expect(loggedCalls).not.toContain('ide-action read-reply');
  });
});
