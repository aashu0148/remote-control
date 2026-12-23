import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appsMatch,
  findNearestProjectRoot,
  createStewardHost,
  parseKnownProjectsMarkdown,
  resolveRepoHandoffTarget,
  resolveRepoPreference,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';
import type { WindowEntry } from '../packages/shared/src/index.js';
import { resolveWindowWorkspacePath, matchTitleSegmentToPath } from '../scripts/lib/repo-context.mjs';
import { executeHandTask } from '../scripts/lib/fast-flows.mjs';
import { runIdeAction } from '../scripts/macos/ide-adapters.mjs';

const REPO_ROOT = path.resolve(process.cwd());
const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createFakeGitRepo(parentDir: string, name: string, branch = 'main'): Promise<string> {
  const repoDir = path.join(parentDir, name);
  await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
  await fs.writeFile(path.join(repoDir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`, 'utf8');
  await fs.writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name }) + '\n', 'utf8');
  return await fs.realpath(repoDir);
}

function makeWin(overrides: Partial<WindowEntry>): WindowEntry {
  return {
    id: 'mac-1',
    app: 'Antigravity IDE',
    pid: 1375,
    title: 'remote-control',
    bounds: { x: 0, y: 0, width: 1200, height: 800 },
    focused: false,
    onCurrentSpace: true,
    minimized: false,
    isAgentApp: true,
    agentKind: 'antigravity',
    status: 'idle',
    oneLineStatus: 'Idle',
    lastChangedAt: new Date().toISOString(),
    readerSource: 'none',
    needsAttention: false,
    ...overrides,
  };
}

function makeAntigravityUi(windowTitle: string) {
  return {
    trusted: true,
    matchedWindow: true,
    windowTitle,
    windowX: 0,
    windowY: 0,
    windowWidth: 1200,
    windowHeight: 800,
    elements: [
      {
        role: 'AXTextArea',
        title: 'Message input',
        description: 'Ask anything',
        value: '',
        x: 420,
        y: 720,
        width: 700,
        height: 44,
      },
      {
        role: 'AXButton',
        title: 'Send message',
        description: 'Send message',
        x: 1100,
        y: 730,
        width: 28,
        height: 28,
      },
    ],
  };
}

async function startTestHost(projectRoots: string[]) {
  const homeDir = await makeTempDir('steward-repo-guard-');
  await fs.writeFile(
    path.join(homeDir, 'config.json'),
    JSON.stringify({ host: '127.0.0.1', port: 0, startupState: 'active', projectRoots }),
    'utf8',
  );
  const runtime = await createStewardHost({
    homeDir,
    port: 0,
    host: '127.0.0.1',
    disableBackgroundLoops: true,
  });
  runtimes.push(runtime);
  const pairRes = await request(runtime.app)
    .post('/api/auth/pair')
    .send({ code: runtime.auth.getPairingCode(), passcode: '445566' });
  const token = pairRes.body.token as string;
  const runner = (runtime.inventory as unknown as {
    runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
  }).runner;
  return { runtime, token, runner, homeDir };
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Context-first repo target resolution, app memory, and workspace-match refusal guards', () => {
  it('distinguishes Antigravity IDE from plain Antigravity and resolves preferred app from Known Projects & past tasks', async () => {
    expect(appsMatch('Antigravity IDE', 'Antigravity')).toBe(false);
    expect(appsMatch('Antigravity', 'Antigravity IDE')).toBe(false);
    expect(appsMatch('Antigravity IDE', 'Antigravity IDE')).toBe(true);
    expect(appsMatch('Antigravity IDE', 'agy ide')).toBe(true);
    expect(appsMatch('VS Code', 'Code')).toBe(true);
    expect(appsMatch('Code', 'Code - Insiders')).toBe(false);

    const root = await makeTempDir('steward-repos-');
    const remoteControl = await createFakeGitRepo(root, 'remote-control', 'main');
    const swordGame = await createFakeGitRepo(root, 'sword-game', 'feat/boss');

    const knownProjects = parseKnownProjectsMarkdown([
      '# Steward Projects',
      `- remote-control: ${remoteControl} | Antigravity IDE | branch=main; used via hand-off | updated: 2026-12-08T10:00:00.000Z`,
    ].join('\n'));

    const fromKnown = resolveRepoPreference('remote-control', { knownProjects, tasks: [] });
    expect(fromKnown?.repoPath).toBe(remoteControl);
    expect(fromKnown?.preferredApp).toBe('Antigravity IDE');
    expect(fromKnown?.sources).toContain('known_projects');

    // Past tasks resolve preferred app even when repo is not yet in Known Projects
    const fromTasks = resolveRepoPreference('sword-game', {
      knownProjects,
      tasks: [
        {
          projectPath: swordGame,
          windowApp: 'Code',
          windowId: 'mac-82',
          windowTitle: 'sword-game',
          createdAt: '2026-12-07T09:00:00.000Z',
          updatedAt: '2026-12-08T09:00:00.000Z',
        },
      ],
    });
    expect(fromTasks?.repoPath).toBe(swordGame);
    expect(fromTasks?.preferredApp).toBe('Code');
    expect(fromTasks?.sources).toEqual(['past_tasks']);
  });

  it('Scenario 1 (Wrong App): verifies explicit app variants and suggests historical apps for unopened projects', async () => {
    const root = await makeTempDir('steward-wrong-app-');
    const remoteControl = await createFakeGitRepo(root, 'remote-control', 'main');
    const carbon = await createFakeGitRepo(root, 'carbon', 'dev');

    const knownProjects = [
      { name: 'remote-control', projectPath: remoteControl, app: 'Antigravity IDE', branch: 'main' },
      { name: 'carbon', projectPath: carbon, app: 'Antigravity', branch: 'dev' },
    ];

    // 1a. Pre-handoff resolver catches wrong app (plain Antigravity on carbon, or even on remote-control)
    const resWrongAppCarbon = resolveRepoHandoffTarget({
      repoQuery: remoteControl,
      windows: [
        makeWin({ id: 'mac-50', app: 'Antigravity', title: 'carbon', projectPath: carbon }),
      ],
      knownProjects,
      tasks: [],
    });
    expect(resWrongAppCarbon.status).toBe('wrong_app');
    expect(resWrongAppCarbon.expectedApp).toBe('Antigravity IDE');
    expect(resWrongAppCarbon.actualApp).toBe('Antigravity');
    expect(resWrongAppCarbon.openApp).toEqual({ app: 'Antigravity IDE', folder: remoteControl });

    const resWrongAppSameFolder = resolveRepoHandoffTarget({
      explicitApp: 'Antigravity IDE',
      repoQuery: remoteControl,
      windows: [
        makeWin({ id: 'mac-51', app: 'Antigravity', title: 'remote-control', projectPath: remoteControl }),
      ],
      knownProjects,
      tasks: [],
    });
    expect(resWrongAppSameFolder.status).toBe('wrong_app');
    expect(resWrongAppSameFolder.expectedApp).toBe('Antigravity IDE');

    // 1b. hand-task refuses by default on wrong app with ZERO mutating script calls
    const scriptCalls: string[] = [];
    const handRes = await executeHandTask(
      ['Antigravity', 'Build the new feature', '--repo', remoteControl],
      {
        platform: 'darwin',
        skipDiskInspection: true,
        history: { knownProjects, tasks: [] },
        listLiveWindows: async () => [
          { id: 'mac-50', app: 'Antigravity', pid: 400, title: 'carbon', projectPath: carbon },
        ],
        runPlatformScript: async (action: string) => {
          scriptCalls.push(action);
          return '{}';
        },
      },
    );
    expect(handRes.exitCode).toBe(1);
    expect(handRes.payload.ok).toBe(false);
    expect(handRes.payload.delivered).toBe(false);
    expect(handRes.payload.refused).toBe(true);
    expect(handRes.payload.reason).toBe('wrong_app');
    expect(handRes.payload.expectedApp).toBe('Antigravity IDE');
    expect(handRes.payload.openApp).toEqual({ app: 'Antigravity IDE', folder: remoteControl });
    expect(scriptCalls).toEqual([]);

    // 1c. ide-action send-message refuses by default on wrong app with ZERO focus/click/type calls
    let focused = false;
    let typed = false;
    const ideRes = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 400,
        app: 'Antigravity',
        windowId: 'mac-50',
        message: 'Build the new feature',
        expectedApp: 'Antigravity IDE',
        expectedProjectPath: remoteControl,
        windowProjectPath: carbon,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => {
          focused = true;
          return { focused: true, verified: true, onCurrentSpace: true };
        },
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => makeAntigravityUi('carbon'),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async () => ({ clicked: true }),
        typeText: async () => {
          typed = true;
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({ text: '' }),
      },
    );
    expect(ideRes.ok).toBe(false);
    expect(ideRes.delivered).toBe(false);
    expect(ideRes.refused).toBe(true);
    expect(ideRes.reason).toBe('wrong_app');
    expect(focused).toBe(false);
    expect(typed).toBe(false);

    // 1d. Host AgentOrchestrator never sends to plain Antigravity (carbon); opens Antigravity IDE on remote-control instead!
    const { runtime, token, runner } = await startTestHost([root]);
    await runtime.store.upsertProjectMemory({
      name: 'remote-control',
      projectPath: remoteControl,
      tool: 'Antigravity IDE',
      branch: 'main',
      explicit: true,
    });

    let liveWindows: Array<Record<string, unknown>> = [
      {
        id: 'mac-50',
        app: 'Antigravity',
        bundleId: 'com.google.antigravity',
        pid: 400,
        title: 'carbon',
        documentPath: carbon,
        x: 0,
        y: 0,
        width: 1200,
        height: 800,
        focused: true,
        onCurrentSpace: true,
      },
    ];
    const relayedTargets: string[] = [];
    const openedApps: Array<{ app: string; folder?: string }> = [];
    let deliveredText = '';

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'list-windows') return JSON.stringify(liveWindows);
      if (action === 'open-app') {
        openedApps.push({ app: args[0], folder: args[1] });
        // Simulate Antigravity IDE launching on remote-control
        liveWindows = [
          ...liveWindows,
          {
            id: 'mac-197',
            app: 'Antigravity IDE',
            bundleId: 'com.google.antigravity-ide',
            pid: 1375,
            title: 'remote-control',
            documentPath: remoteControl,
            x: 0,
            y: 0,
            width: 1200,
            height: 800,
            focused: true,
            onCurrentSpace: true,
          },
        ];
        return JSON.stringify({ ok: true, opened: true, pid: 1375, windowId: 'mac-197' });
      }
      if (action === 'read-window') {
        return JSON.stringify({
          source: 'accessibility',
          text: deliveredText ? `ready\nUser: ${deliveredText}` : 'ready',
          dialogs: [],
        });
      }
      if (action === 'relay-message') {
        relayedTargets.push(`${args[1]}:${args[3]}`);
        deliveredText = args[2] ?? '';
        return JSON.stringify({ sent: true });
      }
      return '{}';
    });

    await runtime.inventory.refresh(false);
    const chatRes = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: 'tell Antigravity to build the feature in remote-control',
        channel: 'general',
        async: false,
      })
      .expect(200);

    expect(openedApps).toEqual([{ app: 'Antigravity IDE', folder: remoteControl }]);
    expect(relayedTargets).toEqual(['Antigravity IDE:mac-197']);
    expect(relayedTargets).not.toContain('Antigravity:mac-50');
    expect(chatRes.body.markdown).toContain('Antigravity IDE');
    expect(chatRes.body.markdown).toContain('Checked:');
  });

  it('Scenario 2 (Wrong Folder): refuses sending into Antigravity IDE open on carbon; allows only with explicit override', async () => {
    const root = await makeTempDir('steward-wrong-folder-');
    const remoteControl = await createFakeGitRepo(root, 'remote-control', 'main');
    const carbon = await createFakeGitRepo(root, 'carbon', 'dev');

    const knownProjects = [
      { name: 'remote-control', projectPath: remoteControl, app: 'Antigravity IDE', branch: 'main' },
      { name: 'carbon', projectPath: carbon, app: 'Antigravity IDE', branch: 'dev' },
    ];

    // 2a. Pre-handoff resolver catches wrong folder
    const resWrongFolder = resolveRepoHandoffTarget({
      repoQuery: remoteControl,
      windows: [
        makeWin({ id: 'mac-197', app: 'Antigravity IDE', title: 'carbon', projectPath: carbon }),
      ],
      knownProjects,
      tasks: [],
    });
    expect(resWrongFolder.status).toBe('wrong_folder');
    expect(resWrongFolder.expectedRepo).toBe(remoteControl);
    expect(resWrongFolder.actualProjectPath).toBe(carbon);
    expect(resWrongFolder.openApp).toEqual({ app: 'Antigravity IDE', folder: remoteControl });

    // 2b. hand-task refuses by default on wrong folder (by window ID AND by query)
    const scriptCalls: string[] = [];
    const handById = await executeHandTask(
      ['mac-197', 'Fix the bug', '--repo', remoteControl],
      {
        platform: 'darwin',
        skipDiskInspection: true,
        history: { knownProjects, tasks: [] },
        listLiveWindows: async () => [
          { id: 'mac-197', app: 'Antigravity IDE', pid: 1375, title: 'carbon', projectPath: carbon },
        ],
        runPlatformScript: async (action: string) => {
          scriptCalls.push(action);
          return JSON.stringify({ ok: true, verified: true, delivered: true });
        },
      },
    );
    expect(handById.exitCode).toBe(1);
    expect(handById.payload.refused).toBe(true);
    expect(handById.payload.delivered).toBe(false);
    expect(handById.payload.reason).toBe('wrong_folder');
    expect(handById.payload.actualProjectPath).toBe(carbon);
    expect(scriptCalls).toEqual([]);

    // 2c. hand-task succeeds ONLY when --allow-project-mismatch is explicitly passed
    const handOverride = await executeHandTask(
      ['mac-197', 'Fix the bug', '--repo', remoteControl, '--allow-project-mismatch'],
      {
        platform: 'darwin',
        skipDiskInspection: true,
        history: { knownProjects, tasks: [] },
        listLiveWindows: async () => [
          { id: 'mac-197', app: 'Antigravity IDE', pid: 1375, title: 'carbon', projectPath: carbon },
        ],
        runPlatformScript: async (action: string, args: string[]) => {
          scriptCalls.push(`${action}:${args[0]}`);
          return JSON.stringify({ ok: true, verified: true, delivered: true });
        },
      },
    );
    expect(handOverride.exitCode).toBe(0);
    expect(handOverride.payload.ok).toBe(true);
    expect(handOverride.payload.delivered).toBe(true);
    expect(scriptCalls).toEqual(['ide-action:send-message']);

    // 2d. ide-action send-message refuses by default on wrong folder, and allows with allowProjectMismatch: true
    let typeCalls = 0;
    const ideRefused = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 1375,
        app: 'Antigravity IDE',
        windowId: 'mac-197',
        message: 'Fix the bug',
        expectedProjectPath: remoteControl,
        expectedApp: 'Antigravity IDE',
        windowProjectPath: carbon,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => makeAntigravityUi('carbon'),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async () => ({ clicked: true }),
        typeText: async () => {
          typeCalls += 1;
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({ text: 'ready' }),
      },
    );
    expect(ideRefused.ok).toBe(false);
    expect(ideRefused.refused).toBe(true);
    expect(ideRefused.delivered).toBe(false);
    expect(ideRefused.reason).toBe('wrong_folder');
    expect(typeCalls).toBe(0);

    let sent = false;
    const ideAllowed = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 1375,
        app: 'Antigravity IDE',
        windowId: 'mac-197',
        message: 'Fix the bug in carbon intentionally',
        expectedProjectPath: remoteControl,
        expectedApp: 'Antigravity IDE',
        windowProjectPath: carbon,
        allowProjectMismatch: true,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => makeAntigravityUi('carbon'),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async () => ({ clicked: true }),
        typeText: async () => {
          sent = true;
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          text: sent ? 'Previous turn\nFix the bug in carbon intentionally\nThinking...' : 'Previous turn',
        }),
      },
    );
    expect(ideAllowed.ok).toBe(true);
    expect(ideAllowed.delivered).toBe(true);

    // 2e. Host RelayEngine + /api/windows/:id/relay refuse by default when expectedProjectPath mismatches
    const { runtime, token, runner } = await startTestHost([root]);
    const osActions: string[] = [];
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string) => {
      osActions.push(action);
      if (action === 'list-windows') {
        return JSON.stringify([
          {
            id: 'mac-197',
            app: 'Antigravity IDE',
            bundleId: 'com.google.antigravity-ide',
            pid: 1375,
            title: 'carbon',
            documentPath: carbon,
            x: 0,
            y: 0,
            width: 1200,
            height: 800,
            focused: true,
            onCurrentSpace: true,
          },
        ]);
      }
      return '{}';
    });
    await runtime.inventory.refresh(false);
    osActions.length = 0;

    const apiRefusal = await request(runtime.app)
      .post('/api/windows/mac-197/relay')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'Fix the bug', expectedProjectPath: remoteControl })
      .expect(409);

    expect(apiRefusal.body.refused).toBe(true);
    expect(apiRefusal.body.delivered).toBe(false);
    expect(apiRefusal.body.reason).toBe('wrong_folder');
    expect(osActions).not.toContain('relay-message');
  });

  it('Scenario 3 (No Window Open): refuses blind send, reports remembered app to open, and asks if paused or app unknown', async () => {
    const root = await makeTempDir('steward-no-window-');
    const remoteControl = await createFakeGitRepo(root, 'remote-control', 'main');
    const brandNewRepo = await createFakeGitRepo(root, 'brand-new-repo', 'main');

    // Past tasks remember Antigravity IDE even when Known Projects is empty
    const tasks = [
      {
        projectPath: remoteControl,
        windowApp: 'Antigravity IDE',
        windowId: 'mac-197',
        windowTitle: 'remote-control',
        createdAt: '2026-12-07T08:00:00.000Z',
        updatedAt: '2026-12-08T08:00:00.000Z',
      },
    ];

    const noWinRes = resolveRepoHandoffTarget({
      repoQuery: remoteControl,
      windows: [],
      knownProjects: [],
      tasks,
    });
    expect(noWinRes.status).toBe('no_window');
    expect(noWinRes.expectedApp).toBe('Antigravity IDE');
    expect(noWinRes.openApp).toEqual({ app: 'Antigravity IDE', folder: remoteControl });
    expect(noWinRes.recommendedAction).toBe('open_app');

    // hand-task refuses cleanly with no_window and returns openApp hint
    const handRes = await executeHandTask(
      ['remote-control', 'Add unit tests', '--repo', remoteControl],
      {
        platform: 'darwin',
        skipDiskInspection: true,
        history: { knownProjects: [], tasks },
        listLiveWindows: async () => [],
        runPlatformScript: async () => {
          throw new Error('Should not run any script when no window is open');
        },
      },
    );
    expect(handRes.exitCode).toBe(1);
    expect(handRes.payload.refused).toBe(true);
    expect(handRes.payload.reason).toBe('no_window');
    expect(handRes.payload.openApp).toEqual({ app: 'Antigravity IDE', folder: remoteControl });

    // Host AgentOrchestrator when paused: never opens or sends, asks user with Checked summary
    const { runtime, token, runner } = await startTestHost([root]);
    await runtime.store.upsertProjectMemory({
      name: 'remote-control',
      projectPath: remoteControl,
      tool: 'Antigravity IDE',
      branch: 'main',
      explicit: true,
    });
    runtime.control.pause('test-paused');

    const osCalls: string[] = [];
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string) => {
      osCalls.push(action);
      if (action === 'list-windows') return '[]';
      return '{}';
    });
    await runtime.inventory.refresh(false);
    osCalls.length = 0;

    const pausedReply = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: 'tell Antigravity to run tests in remote-control',
        channel: 'general',
        async: false,
      })
      .expect(200);

    expect(pausedReply.body.deliveryConfirmed).toBe(false);
    expect(pausedReply.body.markdown).toContain('Checked');
    expect(pausedReply.body.markdown).toContain('Antigravity IDE');
    expect(pausedReply.body.interactivePrompt?.question).toContain('Antigravity IDE');
    expect(osCalls).toEqual([]);

    // Unknown repo app (not in Known Projects or tasks): asks user instead of guessing an app
    runtime.control.resume('test-active');
    const unknownAppReply = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: `hand this task to ${brandNewRepo}: set up CI`,
        channel: 'general',
        async: false,
      })
      .expect(200);

    expect(unknownAppReply.body.deliveryConfirmed).toBe(false);
    expect(unknownAppReply.body.interactivePrompt).toBeDefined();
    expect(osCalls).not.toContain('open-app');
    expect(osCalls).not.toContain('relay-message');
  });

  it('Scenario 4 (Matching Repo): verifies app + folder + branch, delivers to matching window, and preserves remembered app', async () => {
    const root = await makeTempDir('steward-matching-repo-');
    const remoteControl = await createFakeGitRepo(root, 'remote-control', 'feat/context-guard');
    const carbon = await createFakeGitRepo(root, 'carbon', 'main');

    const knownProjects = [
      { name: 'remote-control', projectPath: remoteControl, app: 'Antigravity IDE', branch: 'feat/context-guard' },
      { name: 'carbon', projectPath: carbon, app: 'Antigravity', branch: 'main' },
    ];

    // Both plain Antigravity (carbon) and Antigravity IDE (remote-control) are open!
    const windows = [
      makeWin({ id: 'mac-50', app: 'Antigravity', pid: 400, title: 'carbon', projectPath: carbon, gitBranch: 'main' }),
      makeWin({
        id: 'mac-197',
        app: 'Antigravity IDE',
        pid: 1375,
        title: 'remote-control',
        projectPath: remoteControl,
        gitBranch: 'feat/context-guard',
      }),
    ];

    // 4a. Pre-handoff resolver picks ONLY Antigravity IDE (mac-197)
    const resolved = resolveRepoHandoffTarget({
      repoQuery: remoteControl,
      windows,
      knownProjects,
      tasks: [],
    });
    expect(resolved.status).toBe('matched');
    expect(resolved.window?.id).toBe('mac-197');
    expect(resolved.window?.app).toBe('Antigravity IDE');
    expect(resolved.actualProjectPath).toBe(remoteControl);
    expect(resolved.actualBranch).toBe('feat/context-guard');

    // 4b. hand-task delivers to mac-197 with checked metadata
    const ideInvocations: Array<{ action: string; windowId: string; app: string; extra: Record<string, unknown> }> = [];
    const handOk = await executeHandTask(
      ['Antigravity', 'Implement repo verification guard', '--repo', remoteControl],
      {
        platform: 'darwin',
        skipDiskInspection: true,
        history: { knownProjects, tasks: [] },
        listLiveWindows: async () => windows,
        runPlatformScript: async (action: string, args: string[]) => {
          if (action === 'ide-action') {
            ideInvocations.push({
              action: args[0],
              windowId: args[4],
              app: args[3],
              extra: JSON.parse(args[6] || '{}'),
            });
            return JSON.stringify({
              ok: true,
              verified: true,
              delivered: true,
              messageCount: 1,
              messageAppearedOnce: true,
              agentStatus: 'working',
              agentWorking: true,
            });
          }
          return '{}';
        },
      },
    );
    expect(handOk.exitCode).toBe(0);
    expect(handOk.payload.ok).toBe(true);
    expect(handOk.payload.delivered).toBe(true);
    expect(handOk.payload.window.id).toBe('mac-197');
    expect(handOk.payload.window.app).toBe('Antigravity IDE');
    expect(handOk.payload.checked).toEqual({
      app: 'Antigravity IDE',
      folder: remoteControl,
      branch: 'feat/context-guard',
      windowId: 'mac-197',
    });
    expect(ideInvocations).toHaveLength(1);
    expect(ideInvocations[0].windowId).toBe('mac-197');
    expect(ideInvocations[0].extra.expectedProjectPath).toBe(remoteControl);
    expect(ideInvocations[0].extra.expectedApp).toBe('Antigravity IDE');

    // 4c. Host remembers repo -> app and never overwrites dedicated IDE with background Terminal observation
    const { runtime, token, runner } = await startTestHost([root]);
    let sentMsg = '';
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'list-windows') {
        return JSON.stringify([
          {
            id: 'mac-50',
            app: 'Antigravity',
            bundleId: 'com.google.antigravity',
            pid: 400,
            title: 'carbon',
            documentPath: carbon,
            x: 0,
            y: 0,
            width: 1200,
            height: 800,
            focused: false,
            onCurrentSpace: true,
          },
          {
            id: 'mac-197',
            app: 'Antigravity IDE',
            bundleId: 'com.google.antigravity-ide',
            pid: 1375,
            title: 'remote-control',
            documentPath: remoteControl,
            x: 0,
            y: 0,
            width: 1200,
            height: 800,
            focused: true,
            onCurrentSpace: true,
          },
          {
            id: 'mac-900',
            app: 'Terminal',
            bundleId: 'com.apple.Terminal',
            pid: 900,
            title: 'zsh — remote-control',
            documentPath: remoteControl,
            x: 0,
            y: 0,
            width: 800,
            height: 500,
            focused: false,
            onCurrentSpace: true,
          },
        ]);
      }
      if (action === 'read-window') {
        return JSON.stringify({
          source: 'accessibility',
          text: sentMsg ? `ready\nUser: ${sentMsg}` : 'ready',
          dialogs: [],
        });
      }
      if (action === 'relay-message') {
        sentMsg = args[2] ?? '';
        return JSON.stringify({ sent: true });
      }
      return '{}';
    });

    await runtime.store.upsertProjectMemory({
      name: 'remote-control',
      projectPath: remoteControl,
      tool: 'Antigravity IDE',
      branch: 'feat/context-guard',
      explicit: true,
    });
    await runtime.inventory.refresh(false);

    // Even with a Terminal window open in remote-control, Known Projects must keep Antigravity IDE!
    const rememberedAfterPoll = await runtime.store.readKnownProjects();
    expect(rememberedAfterPoll.find((p) => p.projectPath === remoteControl)?.app).toBe('Antigravity IDE');

    const chatRes = await request(runtime.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: 'tell Antigravity to add the repo guard in remote-control',
        channel: 'general',
        async: false,
      })
      .expect(200);

    expect(chatRes.body.deliveryConfirmed).toBe(true);
    expect(chatRes.body.markdown).toContain('Antigravity IDE');
    expect(chatRes.body.markdown).toContain('Checked:');
    expect(chatRes.body.markdown).toContain('feat/context-guard');
  });

  it('includes mandatory "Check Before Acting" rule in agent system prompt and coding-agent skills', async () => {
    const root = await makeTempDir('steward-prompt-check-');
    const remoteControl = await createFakeGitRepo(root, 'remote-control', 'main');
    const { runtime } = await startTestHost([root]);

    await runtime.store.upsertProjectMemory({
      name: 'remote-control',
      projectPath: remoteControl,
      tool: 'Antigravity IDE',
      branch: 'main',
      explicit: true,
    });

    const built = await (runtime.agent as unknown as {
      buildSystemPrompt: (ch: string, q: string) => Promise<{ prompt: string }>;
    }).buildSystemPrompt('general', 'build feature in remote-control');

    expect(built.prompt).toContain('CHECK BEFORE ACTING');
    expect(built.prompt).toContain('Antigravity IDE');
    expect(built.prompt).toContain('--repo');
    expect(built.prompt).toContain('--allow-project-mismatch');
    expect(built.prompt).toContain('Say what was checked');
    expect(built.prompt).toContain('Remembered Repo → App Mappings');

    const driveSkill = await fs.readFile(path.join(REPO_ROOT, 'skills/drive-coding-agent/SKILL.md'), 'utf8');
    expect(driveSkill).toContain('Check Before Acting');
    expect(driveSkill).toContain('--repo');
    expect(driveSkill).toContain('--allow-project-mismatch');

    const macSkill = await fs.readFile(path.join(REPO_ROOT, 'skills/mac-control/SKILL.md'), 'utf8');
    expect(macSkill).toContain('--repo');
  });
});

describe('Live editor selection takes priority over project history', () => {
  const old = '/demo/old/star-map';
  const other = '/demo/new/star-map';
  const history = { knownProjects: [{ name: 'star-map', projectPath: old, app: 'Antigravity IDE' }], tasks: [] };
  const code = makeWin({ id: 'mac-20', app: 'Code', agentKind: 'vscode', title: 'star-map', projectPath: old });
  const ide = makeWin({ id: 'mac-21', title: 'star-map', projectPath: old });
  const copy = makeWin({ ...code, id: 'mac-22', projectPath: other });

  function runner(windows: WindowEntry[]) {
    const send = vi.fn(async (_action: string, _args: string[]) =>
      JSON.stringify({ ok: true, verified: true, delivered: true, messageAppearedOnce: true, messageCount: 1 }));
    const hand = (target: string, repo: string, ...args: string[]) => executeHandTask(
      [target, 'Check the test result', '--repo', repo, ...args],
      { history, platform: 'darwin', skipDiskInspection: true, listLiveWindows: async () => windows, runPlatformScript: send },
    );
    return { send, hand };
  }

  it('keeps the workspace when a loose file is open in the editor and rejects indistinguishable titles', async () => {
    const root = await makeTempDir('steward-loose-file-');
    const preview = path.join(root, 'preview.txt');
    await fs.writeFile(preview, 'demo');
    expect(await findNearestProjectRoot(preview, [root])).toBeNull();
    const resolved = await resolveWindowWorkspacePath({
      ...code, projectPath: undefined, title: 'preview.txt — star-map', documentPath: preview,
    }, { ideFoldersByApp: new Map([['code', [old]]]), skipDiskInspection: true });
    expect(resolved).toMatchObject({ projectPath: old, source: 'ide_storage_title' });
    expect(matchTitleSegmentToPath('preview.txt — star-map', [old, other])).toBeNull();
  });

  it('passes the selected app all the way through to the IDE adapter, even when both editors are open', async () => {
    const { send, hand } = runner([ide, code]);
    const result = await hand(code.id, old);
    expect(result.payload.delivered).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const args = send.mock.calls[0][1];
    expect(args[4]).toBe(code.id);
    expect(JSON.parse(args[6])).toMatchObject({ expectedApp: 'Code', expectedProjectPath: old });
    expect((await hand('VS Code', old)).payload.window.id).toBe(code.id);
    expect((await hand('star-map', old)).payload.reason).toBe('ambiguous');
    expect((await hand(code.id, old, '--app', 'Antigravity IDE')).payload.reason).toBe('wrong_app');
    expect((await hand('mac-999', old)).payload.reason).toBe('no_window');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('resolves the current checkout by name, keeps explicit paths strict and asks when two copies match', async () => {
    const { hand, send } = runner([ide, code, copy]);
    expect((await hand(copy.id, 'star-map')).payload.checked.folder).toBe(other);
    expect((await hand(copy.id, old)).payload.reason).toBe('wrong_folder');
    expect((await hand('VS Code', 'star-map')).payload.reason).toBe('ambiguous');
    expect(send).toHaveBeenCalledTimes(1);
    expect((await runner([copy]).hand('VS Code', 'star-map')).payload.checked.folder).toBe(other);
    expect((await runner([code]).hand('star-map', old)).payload.window.id).toBe(code.id);
  });

  it('uses the live editor when it is the only verified choice, without treating a terminal as an IDE', () => {
    const terminal = makeWin({ ...code, id: 'mac-44', app: 'Terminal', agentKind: 'terminal' });
    const resolve = (windows: WindowEntry[]) => resolveRepoHandoffTarget({ repoQuery: old, ...history, windows });
    expect(resolve([code, terminal]).window?.id).toBe(code.id);
    expect(resolve([ide, code]).status).toBe('ambiguous');
    expect(resolve([terminal]).window).toBeUndefined();
  });

  it('pins exact IDs in host handoffs and keeps passive observations from overriding an explicit choice', async () => {
    const { runtime } = await startTestHost([]);
    const project = { name: 'star-map', projectPath: old };
    await Promise.all([
      runtime.store.upsertProjectMemory({ ...project, tool: 'Antigravity IDE', explicit: true }),
      runtime.store.upsertProjectMemory({ ...project, tool: 'Code' }),
      runtime.store.upsertProjectMemory({ name: 'other', projectPath: '/demo/other', tool: 'Cursor' }),
    ]);
    const remembered = await runtime.store.readKnownProjects();
    expect(remembered).toHaveLength(2);
    expect(remembered.find(p => p.name === project.name)?.app).toBe('Antigravity IDE');
    vi.spyOn(runtime.inventory, 'getWindows').mockReturnValue([ide, code, copy]);
    const open = vi.spyOn(runtime.relay, 'openApp').mockRejectedValue(new Error('Unexpected launch'));
    const route = (targetQuery: string, message: string) =>
      runtime.agent.resolveHandoffForRequest({ targetQuery, message });
    expect(await route(code.id, 'Check star-map')).toMatchObject({ kind: 'matched', window: { id: code.id } });
    expect(await route(copy.id, 'Check star-map')).toMatchObject({ kind: 'matched', window: { id: copy.id } });
    expect(await route(copy.id, 'Check ' + old)).toMatchObject({ kind: 'refused' });
    expect(await route('VS Code', 'Check star-map')).toMatchObject({ kind: 'refused', resolution: { status: 'ambiguous' } });
    expect(await route('mac-999', 'Check star-map')).toMatchObject({ kind: 'refused' });
    expect(open).not.toHaveBeenCalled();
  });
});
