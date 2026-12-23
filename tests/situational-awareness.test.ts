import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeAgentOutput,
  parseAgentDirectives,
  sanitizeBoundChatTitle,
  type WindowEntry,
} from '@steward/shared';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/server.js';
import { findNearestProjectRoot, WindowContextEnricher } from '../packages/host/src/window-context.js';
import {
  classifyFollowUpForPendingIntent,
  formatPendingIntentPromptSection,
  type PendingChannelIntent,
} from '../packages/host/src/pending-intent.js';
import { inspectReadOnlyBashCommand } from '../scripts/steward-tool-guard.mjs';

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

describe('Situational awareness fixes', () => {
  it('output-analyzer uses UI Stop/spinner signals, avoids first-read false working, and stops prose false positives', () => {
    // First-read baseline (previousHash undefined, secondsSinceChange=0) stays idle on settled prose
    const firstRead = analyzeAgentOutput(
      'I updated the auth handler to allow CORS requests and confirm the dialog before proceeding.\nFixed the TypeError: cannot read property id of undefined.',
      undefined,
      0,
    );
    expect(firstRead.status).toBe('idle');

    // Code block containing an error does not false-flag settled idle prose as error
    const codeBlockErr = analyzeAgentOutput(
      'Here is the example error we fixed:\n```ts\n// TypeError: Cannot read properties of undefined\nthrow new Error("FAIL: test");\n```\nAll tests pass now.',
      undefined,
      60,
    );
    expect(codeBlockErr.status).toBe('idle');

    // Enabled Stop button in uiElements beats noisy prose and classifies as working
    const uiWorking = analyzeAgentOutput(
      'Should I continue? Maybe allow this option.',
      'prev1',
      30,
      300,
      {
        app: 'Antigravity IDE',
        agentKind: 'antigravity',
        source: 'accessibility',
        uiElements: [{ role: 'AXButton', title: 'Stop generating', enabled: true } as any],
      },
    );
    expect(uiWorking.status).toBe('working');

    // Empty unreadable output with source='none' yields 'unknown', not 'idle' or 'working'
    const unreadable = analyzeAgentOutput('', undefined, 0, 300, {
      app: 'Antigravity IDE',
      agentKind: 'antigravity',
      source: 'none',
    });
    expect(unreadable.status).toBe('unknown');
  });

  it('chat-binding rejects code filenames and IDE chrome labels while keeping real chat titles', () => {
    expect(sanitizeBoundChatTitle('server.ts')).toBeUndefined();
    expect(sanitizeBoundChatTitle('package.json')).toBeUndefined();
    expect(sanitizeBoundChatTitle('SKILL.md')).toBeUndefined();
    expect(sanitizeBoundChatTitle('Makefile')).toBeUndefined();
    expect(sanitizeBoundChatTitle('Settings')).toBeUndefined();
    expect(sanitizeBoundChatTitle('Full Game Bug Fixing Playthrough')).toBe('Full Game Bug Fixing Playthrough');
  });

  it('agent-directives refuses to fabricate phantom inspection defaults on empty task check JSON', () => {
    const parsed = parseAgentDirectives('Checking.\n[STEWARD_TASK_CHECK_RESULT]{}[/STEWARD_TASK_CHECK_RESULT]');
    expect(parsed.taskCheckResult).toBeUndefined();
  });

  it('steward-tool-guard read-only mode permits safe observation commands and blocks mutations', () => {
    expect(inspectReadOnlyBashCommand('git -C /tmp/repo status --short')).toEqual([]);
    expect(inspectReadOnlyBashCommand('git log -5 --oneline')).toEqual([]);
    expect(inspectReadOnlyBashCommand('ps -eo pid,pcpu,command | grep godot')).toEqual([]);
    expect(inspectReadOnlyBashCommand('scripts/steward-os.sh list-windows')).toEqual([]);
    expect(inspectReadOnlyBashCommand('scripts/steward-os.sh read-window 123 "Antigravity IDE" mac-1 --no-ocr')).toEqual([]);
    expect(inspectReadOnlyBashCommand('scripts/steward-os.sh chrome list-tabs')).toEqual([]);

    expect(inspectReadOnlyBashCommand('scripts/steward-os.sh hand-task "Antigravity" "do stuff"').length).toBeGreaterThan(0);
    expect(inspectReadOnlyBashCommand('scripts/steward-os.sh relay-message 123 "Code" "hi" mac-1').length).toBeGreaterThan(0);
    expect(inspectReadOnlyBashCommand('scripts/steward-os.sh read-window 123 "Code" mac-1').length).toBeGreaterThan(0);
    expect(inspectReadOnlyBashCommand('git commit -m "bad"').length).toBeGreaterThan(0);
    expect(inspectReadOnlyBashCommand('git branch -D main').length).toBeGreaterThan(0);
    expect(inspectReadOnlyBashCommand('echo hi > /tmp/file.txt').length).toBeGreaterThan(0);
  });

  it('window-context walks up to enclosing .git root in monorepos and rejects generic substring collisions', async () => {
    const root = await makeTempDir('steward-monorepo-');
    const repoDir = path.join(root, 'my-monorepo');
    const pkgDir = path.join(repoDir, 'packages', 'host');
    const shortRepoDir = path.join(root, 'log');
    await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
    await fs.writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/awareness\n');
    await fs.mkdir(pkgDir, { recursive: true });
    await fs.writeFile(path.join(pkgDir, 'package.json'), '{"name":"host"}');
    await fs.mkdir(path.join(shortRepoDir, '.git'), { recursive: true });

    const foundRoot = await findNearestProjectRoot(pkgDir, [root]);
    expect(foundRoot).toBe(path.resolve(repoDir));

    const enricher = new WindowContextEnricher(() => [root]);
    const unrelatedWin: WindowEntry = {
      id: 'mac-999',
      app: 'ChatGPT',
      pid: 0,
      title: 'Debugging dialog logging output',
      bounds: { x: 0, y: 0, width: 1000, height: 700 },
      focused: false,
      isAgentApp: true,
      agentKind: 'chatgpt',
      status: 'idle',
      oneLineStatus: 'Idle',
      lastChangedAt: new Date().toISOString(),
      readerSource: 'none',
      needsAttention: false,
    };
    const [enriched] = await enricher.enrichWindows([unrelatedWin]);
    expect(enriched.projectPath).toBeUndefined();
  });

  it('pending-intent demotes after first consumption and lets meta commands preempt stale confirmation', () => {
    const intent: PendingChannelIntent = {
      channel: 'general',
      kind: 'relay',
      sourceMessage: 'I will send you items for Cursor',
      targetQuery: 'Cursor',
      resolvedWindowId: 'mac-10',
      resolvedWindowLabel: 'Cursor (app)',
      consumedCount: 1,
      awaitingConfirmation: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const section = formatPendingIntentPromptSection(intent);
    expect(section).not.toContain('MANDATORY RULE');
    expect(section).toContain('Note:');

    const awaitingIntent: PendingChannelIntent = { ...intent, awaitingConfirmation: true, bufferedPayload: 'old stuff' };
    expect(classifyFollowUpForPendingIntent('what windows are open?', awaitingIntent, false)).toBe('meta_steward');
  });

  it('pending-recheck never falsely auto-resolves unbound shared-window tasks on transient working status', async () => {
    const homeDir = await makeTempDir('steward-recheck-home-');
    const host = await createStewardHost({ homeDir, disableBackgroundLoops: true });
    runtimes.push(host);

    const sharedWin: WindowEntry = {
      id: 'mac-225',
      app: 'Antigravity IDE',
      pid: 2645,
      title: 'sword-game',
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      focused: true,
      onCurrentSpace: true,
      isAgentApp: true,
      agentKind: 'antigravity',
      status: 'working',
      oneLineStatus: 'Working [Full Game Bug Fixing Playthrough] — Antigravity',
      activeChatTitle: 'Full Game Bug Fixing Playthrough',
      lastChangedAt: new Date().toISOString(),
      readerSource: 'accessibility',
      needsAttention: false,
    };

    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([sharedWin]);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => (id === 'mac-225' ? sharedWin : undefined));
    vi.spyOn(host.inventory, 'refresh').mockResolvedValue([sharedWin]);
    vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue({
      windowId: 'mac-225',
      app: 'Antigravity IDE',
      title: 'sword-game',
      markdown: 'Working...',
      rawText: 'Working...',
      source: 'accessibility',
      capturedAt: new Date().toISOString(),
      status: 'working',
      oneLineStatus: 'Working [Full Game Bug Fixing Playthrough]',
      chatTitle: 'Full Game Bug Fixing Playthrough',
      contentHash: 'hash1',
    });

    const t19 = await host.tasks.createTask({
      title: 'Sword game: fix gameplay blockers',
      windowId: 'mac-225',
      windowApp: 'Antigravity IDE',
    });
    const t20 = await host.tasks.createTask({
      title: 'Sword game: strict graphics audit v2',
      windowId: 'mac-225',
      windowApp: 'Antigravity IDE',
    });

    // Put T20 into waiting_user with an unbound-chat disambiguation prompt
    await host.tasks.updateTask(t20.id, {
      status: 'waiting_user',
      currentBlocker: 'T20 has no bound chat in shared Antigravity IDE (sword-game) window',
    });
    const liveT20 = host.tasks.get(t20.id)!;
    (liveT20 as any).pendingQuestion = {
      id: 'q_bind_20',
      question: 'Which chat in Antigravity IDE should T20 use?',
      options: [{ id: 'a', label: 'New chat' }],
    };

    const recheckRes = await host.pendingRecheck.recheck({ scope: 'tasks', taskIds: [t20.id], force: true });
    expect(recheckRes.resolved.length).toBe(0);
    expect(host.tasks.get(t20.id)?.status).toBe('waiting_user');
    expect(host.tasks.get(t19.id)?.status).toBe('active');
  });

  it('tasks.buildSystemPromptSummary omits [queue #2] for parallel bound chats and buildSystemPrompt includes full awareness sections', async () => {
    const homeDir = await makeTempDir('steward-prompt-home-');
    const host = await createStewardHost({ homeDir, disableBackgroundLoops: true });
    runtimes.push(host);

    await host.tasks.createTask({
      title: 'Task A',
      windowId: 'mac-662',
      windowApp: 'Antigravity IDE',
      chatTitle: 'Fix Stale Delegated Tasks Cleanup',
    });
    await host.tasks.createTask({
      title: 'Task B',
      windowId: 'mac-662',
      windowApp: 'Antigravity IDE',
      chatTitle: 'Steward Situational Awareness Audit',
    });

    const summary = host.tasks.buildSystemPromptSummary();
    expect(summary).not.toContain('[queue #2]');
    expect(summary).toContain('chat="Steward Situational Awareness Audit"');

    // Seed an audit entry, a chat history message, and an enriched window with Space + dirty + active process
    await host.store.logAudit({
      actor: 'agent',
      action: 'relay_message',
      target: 'Antigravity IDE — sword-game',
      summary: 'Relayed test instruction (confirmed)',
      outcome: 'ok',
      controlState: 'active',
    });
    host.agent.appendMessage({
      id: 'msg_prev_1',
      channel: 'general',
      role: 'user',
      markdown: 'check my game',
      timestamp: new Date(Date.now() - 120_000).toISOString(),
    });
    host.agent.appendMessage({
      id: 'msg_prev_2',
      channel: 'general',
      role: 'steward',
      markdown: 'Checked sword-game.',
      steps: ['list-windows', 'read-window'],
      deliveryConfirmed: true,
      timestamp: new Date(Date.now() - 110_000).toISOString(),
    });

    const mockWin: WindowEntry = {
      id: 'mac-225',
      app: 'Antigravity IDE',
      pid: 2645,
      title: 'sword-game',
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      focused: true,
      onCurrentSpace: true,
      spaceIndex: 2,
      activeSpaceIndex: 2,
      isAgentApp: true,
      agentKind: 'antigravity',
      projectPath: '/Users/aashu/coding/my-attempts/sword-game',
      projectName: 'sword-game',
      gitBranch: 'fix/gameplay-blockers',
      gitDirtyCount: 31,
      activeChildProcesses: [{ pid: 48334, name: 'godot(door_walk.gd)', command: 'godot', cpuPercent: 25, elapsed: '06:40', kind: 'test_runner' }],
      status: 'working',
      oneLineStatus: 'Working [proc: godot(door_walk.gd)]',
      lastChangedAt: new Date(Date.now() - 15_000).toISOString(),
      readerSource: 'accessibility',
      needsAttention: false,
    };
    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([mockWin]);

    const built = await (host.agent as any).buildSystemPrompt('general', 'what did you just do?', [], {
      activeTab: 'chat',
      lastViewedWindowId: 'mac-225',
      route: '/chat',
    });

    expect(built.prompt).toContain('## Host Environment & Live State');
    expect(built.prompt).toContain('activeSpace=Desktop 2');
    expect(built.prompt).toContain('User Phone View: tab=chat | route=/chat | lastViewedWindow=mac-225');
    expect(built.prompt).toContain('## Changes Since Your Last Message');
    expect(built.prompt).toContain('## Recent Host & Agent Actions');
    expect(built.prompt).toContain('Relayed test instruction (confirmed)');
    expect(built.prompt).toContain('[steps: list-windows, read-window · delivered=confirmed]');
    expect(built.prompt).toContain('branch=fix/gameplay-blockers (31 dirty)');
    expect(built.prompt).toContain('activeProcs=[godot(door_walk.gd)@25%(06:40)]');
    expect(built.prompt).toContain('## Current Open Windows Across All Desktops (Host-Verified Metadata)');
  });

  it('POST /api/chat accepts clientContext and does not hijack coding summarize prompts into away fast-path', async () => {
    const homeDir = await makeTempDir('steward-chat-ctx-home-');
    const host = await createStewardHost({ homeDir, disableBackgroundLoops: true });
    runtimes.push(host);

    const pair = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: 'test-pass-1234' });
    const cookies = Array.isArray(pair.headers['set-cookie']) ? pair.headers['set-cookie'] : [String(pair.headers['set-cookie'] ?? '')];
    const cookieToken = cookies.join(';').match(/steward_session=([^;]+)/)?.[1] ?? '';
    expect(cookieToken).toBeTruthy();

    const handleSpy = vi.spyOn(host.agent, 'handleRequest').mockResolvedValue({
      markdown: 'Summary of auth.ts diff.',
      steps: ['invoke-claude-cli'],
    });

    const res = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${cookieToken}`)
      .send({
        message: 'Summarize the diff in auth.ts',
        async: false,
        clientContext: { activeTab: 'chat', lastViewedWindowId: 'mac-225' },
      });

    expect(res.status).toBe(200);
    expect(handleSpy).toHaveBeenCalledWith(
      'Summarize the diff in auth.ts',
      expect.objectContaining({
        clientContext: expect.objectContaining({ activeTab: 'chat', lastViewedWindowId: 'mac-225' }),
      }),
    );
  });
});
