import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { AgentTask, ChatMessage, StructuredOutput, WindowEntry } from '@steward/shared';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/server.js';
import { parseRoute, serializeRoute } from '../packages/pwa/src/router.js';
import { findManagedTaskForWindow, tasksAreEquivalent } from '../packages/pwa/src/taskSync.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];
const childProcs: ChildProcess[] = [];

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createGitRepo(): Promise<string> {
  const repoDir = await makeTempDir('steward-stale-repo-');
  await execFileAsync('git', ['init', '--initial-branch=main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@steward.local'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Steward Test'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# test repo\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'chore: initial setup'], { cwd: repoDir });
  return repoDir;
}

async function pairAndGetCookie(host: StewardHostRuntime): Promise<string> {
  const code = host.auth.getPairingCode()!;
  const pairRes = await request(host.app)
    .post('/api/auth/pair')
    .send({ code, passcode: '1234' });
  expect(pairRes.status).toBe(200);
  const cookies = pairRes.headers['set-cookie'];
  return Array.isArray(cookies) ? cookies[0].split(';')[0] : String(cookies).split(';')[0];
}

async function patchPersistedTask(
  host: StewardHostRuntime,
  taskId: string,
  mutate: (task: AgentTask) => void,
): Promise<void> {
  const raw = JSON.parse(await fs.readFile(host.paths.tasksPath, 'utf8')) as {
    nextSeq: number;
    tasks: AgentTask[];
  };
  const target = raw.tasks.find((t) => t.id === taskId);
  if (!target) throw new Error(`Task ${taskId} not found in tasks.json`);
  mutate(target);
  await fs.writeFile(host.paths.tasksPath, JSON.stringify(raw, null, 2), 'utf8');
  await host.tasks.load();
}

function makeWindow(overrides: Partial<WindowEntry> = {}): WindowEntry {
  return {
    id: 'mac-570',
    app: 'Code',
    pid: 9012,
    title: 'sword-game — Visual Studio Code',
    projectPath: '/tmp/sword-game',
    projectName: 'sword-game',
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    focused: false,
    isAgentApp: true,
    agentKind: 'vscode',
    status: 'idle',
    oneLineStatus: 'Idle',
    lastChangedAt: new Date().toISOString(),
    readerSource: 'accessibility',
    needsAttention: false,
    ...overrides,
  };
}

function makeOutput(win: WindowEntry, markdown: string, overrides: Partial<StructuredOutput> = {}): StructuredOutput {
  return {
    windowId: win.id,
    app: win.app,
    title: win.title,
    markdown,
    rawText: markdown,
    source: 'accessibility',
    capturedAt: new Date().toISOString(),
    status: win.status,
    oneLineStatus: win.oneLineStatus,
    contentHash: `hash_${Math.random().toString(36).slice(2, 8)}`,
    ...overrides,
  };
}

afterEach(async () => {
  while (childProcs.length > 0) {
    const proc = childProcs.pop()!;
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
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

describe('Stale Task Cleanup & Real-State Verification', () => {
  it('cleans up real-world T12 (99%, paused schedule, closed mac-570, 3d old) and T14 (5%, paused, closed mac-570) on startup reconciliation', async () => {
    const homeDir = await makeTempDir('steward-stale-realworld-');
    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([]);

    const t12 = await host.tasks.createTask({
      title: 'Sword game fall damage',
      objective: 'Implement fall damage calculations and landing feedback in sword game',
      windowId: 'mac-570',
      windowApp: 'Code',
      schedule: { enabled: false, mode: 'interval', intervalMinutes: 10 },
    });
    const t14 = await host.tasks.createTask({
      title: 'Sword game parry sound effects',
      objective: 'Add parry SFX hooks',
      windowId: 'mac-570',
      windowApp: 'Code',
      schedule: { enabled: false, mode: 'interval', intervalMinutes: 10 },
    });

    const threeDaysAgo = new Date(Date.now() - 3 * DAY_MS).toISOString();
    await patchPersistedTask(host, t12.id, (t) => {
      t.status = 'active';
      t.progress = 99;
      t.schedule.enabled = false;
      t.schedule.lastCheckAt = threeDaysAgo;
      t.schedule.nextCheckAt = undefined;
      t.lastSummary = 'Almost done — waiting on final verification';
      t.createdAt = threeDaysAgo;
      t.updatedAt = threeDaysAgo;
    });
    await patchPersistedTask(host, t14.id, (t) => {
      t.status = 'active';
      t.progress = 5;
      t.schedule.enabled = false;
      t.schedule.lastCheckAt = threeDaysAgo;
      t.schedule.nextCheckAt = undefined;
      t.createdAt = threeDaysAgo;
      t.updatedAt = threeDaysAgo;
    });

    const reconciled = await host.tasks.reconcileStaleTasks('reconcile_startup');
    expect(reconciled.map((t) => t.id).sort()).toEqual([t12.id, t14.id].sort());

    const fresh12 = host.tasks.get(t12.id)!;
    expect(fresh12.status).toBe('stale');
    expect(fresh12.staleReason).toBe('window_closed');
    expect(fresh12.staleNote).toMatch(/closed/i);
    expect(fresh12.staleNote).toMatch(/99%/);
    expect(fresh12.staleNote).toMatch(/paused/i);
    expect(fresh12.staleAt).toBeTruthy();
    // Preserves previous lastSummary so the user remembers what it was doing
    expect(fresh12.lastSummary).toBe('Almost done — waiting on final verification');

    const fresh14 = host.tasks.get(t14.id)!;
    expect(fresh14.status).toBe('stale');
    expect(fresh14.staleReason).toBe('window_closed');
    expect(fresh14.staleNote).toMatch(/closed/i);
    expect(fresh14.staleNote).toMatch(/paused/i);
  });

  it('marks tasks with paused schedules stale after days untouched, while respecting grace period for recently paused tasks', async () => {
    const homeDir = await makeTempDir('steward-stale-paused-');
    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([]);

    // Active task with schedule disabled for 2 days -> stale
    const activeUnscheduled = await host.tasks.createTask({
      title: 'Audit mobile typography',
      schedule: { enabled: false, mode: 'interval', intervalMinutes: 15 },
    });
    const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS).toISOString();
    await patchPersistedTask(host, activeUnscheduled.id, (t) => {
      t.status = 'active';
      t.progress = 35;
      t.schedule.enabled = false;
      t.schedule.nextCheckAt = undefined;
      t.createdAt = twoDaysAgo;
      t.updatedAt = twoDaysAgo;
    });

    // Explicitly paused task untouched for 3 days -> stale
    const oldPaused = await host.tasks.createTask({ title: 'Migrate legacy scripts' });
    await host.tasks.pauseTask(oldPaused.id, 'Will finish later');
    const threeDaysAgo = new Date(Date.now() - 3 * DAY_MS).toISOString();
    await patchPersistedTask(host, oldPaused.id, (t) => {
      t.createdAt = threeDaysAgo;
      t.updatedAt = threeDaysAgo;
    });

    // Recently paused task (6h ago) -> stays paused
    const recentPaused = await host.tasks.createTask({ title: 'Check staging logs after lunch' });
    await host.tasks.pauseTask(recentPaused.id, 'Break');
    const sixHoursAgo = new Date(Date.now() - 6 * HOUR_MS).toISOString();
    await patchPersistedTask(host, recentPaused.id, (t) => {
      t.createdAt = sixHoursAgo;
      t.updatedAt = sixHoursAgo;
    });

    const sweep = await host.tasks.sweepStaleTasks();
    expect(sweep.markedStale.map((t) => t.id).sort()).toEqual([activeUnscheduled.id, oldPaused.id].sort());

    expect(host.tasks.get(activeUnscheduled.id)?.status).toBe('stale');
    expect(host.tasks.get(activeUnscheduled.id)?.staleReason).toBe('schedule_paused');
    expect(host.tasks.get(oldPaused.id)?.status).toBe('stale');
    expect(host.tasks.get(oldPaused.id)?.staleReason).toBe('schedule_paused');
    expect(host.tasks.get(recentPaused.id)?.status).toBe('paused');
  });

  it('handles closed bound windows (and missing project folders) without falsely flagging brief IDE restarts', async () => {
    const homeDir = await makeTempDir('steward-stale-winclosed-');
    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([]);

    // Active scheduled task whose window closed 6h ago -> stale
    const oldClosed = await host.tasks.createTask({
      title: 'Build shader pipeline',
      windowId: 'mac-dead-1',
      windowApp: 'Cursor',
    });
    const sixHoursAgo = new Date(Date.now() - 6 * HOUR_MS).toISOString();
    await patchPersistedTask(host, oldClosed.id, (t) => {
      t.createdAt = sixHoursAgo;
      t.updatedAt = sixHoursAgo;
      t.schedule.lastCheckAt = sixHoursAgo;
    });

    // Active scheduled task whose window closed only 10m ago (brief restart) -> stays active
    const briefClosed = await host.tasks.createTask({
      title: 'Refactor auth middleware',
      windowId: 'mac-restarting-2',
      windowApp: 'Cursor',
    });
    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    await patchPersistedTask(host, briefClosed.id, (t) => {
      t.createdAt = tenMinAgo;
      t.updatedAt = tenMinAgo;
      t.schedule.lastCheckAt = tenMinAgo;
    });

    // Task pointing at a deleted project folder -> stale (project_missing)
    const missingProj = await host.tasks.createTask({
      title: 'Old prototype cleanup',
      projectPath: path.join(homeDir, 'does-not-exist-repo'),
    });
    const twoHoursAgo = new Date(Date.now() - 2 * HOUR_MS).toISOString();
    await patchPersistedTask(host, missingProj.id, (t) => {
      t.createdAt = twoHoursAgo;
      t.updatedAt = twoHoursAgo;
    });

    const sweep = await host.tasks.sweepStaleTasks();
    expect(sweep.markedStale.map((t) => t.id).sort()).toEqual([oldClosed.id, missingProj.id].sort());
    expect(host.tasks.get(oldClosed.id)?.staleReason).toBe('window_closed');
    expect(host.tasks.get(missingProj.id)?.staleReason).toBe('project_missing');
    expect(host.tasks.get(briefClosed.id)?.status).toBe('active');
  });

  it('marks tasks stuck at high progress (80-99%) stale when no new activity occurred, unless the bound window is actively working', async () => {
    const homeDir = await makeTempDir('steward-stale-highprog-');
    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);

    const idleWin = makeWindow({ id: 'mac-idle-1', app: 'Antigravity', agentKind: 'antigravity', status: 'idle', projectPath: undefined });
    const busyWin = makeWindow({ id: 'mac-busy-2', app: 'Cursor', agentKind: 'cursor', status: 'working', projectPath: undefined });
    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([idleWin, busyWin]);
    vi.spyOn(host.inventory, 'readWindowOutput').mockImplementation(async (winId) => {
      if (winId === idleWin.id) {
        return makeOutput(idleWin, 'Waiting for your next instruction on the remaining step.');
      }
      return makeOutput(busyWin, 'Running build and tests...');
    });

    const stuckHigh = await host.tasks.createTask({
      title: 'Finish inventory sorting',
      windowId: idleWin.id,
      windowApp: idleWin.app,
    });
    const workingHigh = await host.tasks.createTask({
      title: 'Polish combat animations',
      windowId: busyWin.id,
      windowApp: busyWin.app,
    });

    const thirtyHoursAgo = new Date(Date.now() - 30 * HOUR_MS).toISOString();
    const fiveMinsAgo = new Date(Date.now() - 5 * 60_000).toISOString();

    // Stuck at 92%: last meaningful activity was 30h ago, even though a no-op observation ran 5m ago
    await patchPersistedTask(host, stuckHigh.id, (t) => {
      t.progress = 92;
      t.createdAt = thirtyHoursAgo;
      t.updatedAt = fiveMinsAgo;
      t.schedule.lastCheckAt = fiveMinsAgo;
      t.activity = [
        { id: 'a1', timestamp: thirtyHoursAgo, kind: 'milestone_done', summary: 'Core sorting wired' },
        { id: 'a2', timestamp: fiveMinsAgo, kind: 'observation', summary: 'Checked again, no change' },
      ];
    });

    // At 95% and old, BUT bound window is actively working -> must stay active!
    await patchPersistedTask(host, workingHigh.id, (t) => {
      t.progress = 95;
      t.createdAt = thirtyHoursAgo;
      t.updatedAt = thirtyHoursAgo;
      t.schedule.lastCheckAt = thirtyHoursAgo;
    });

    const sweep = await host.tasks.sweepStaleTasks();
    expect(sweep.completed).toHaveLength(0);
    expect(sweep.markedStale.map((t) => t.id)).toEqual([stuckHigh.id]);

    const freshStuck = host.tasks.get(stuckHigh.id)!;
    expect(freshStuck.status).toBe('stale');
    expect(freshStuck.staleReason).toBe('high_progress_inactive');
    expect(freshStuck.staleNote).toContain('92%');

    expect(host.tasks.get(workingHigh.id)?.status).toBe('active');
  });

  it('auto-completes when git proves work is finished (matching non-WIP commit + clean tree) and refuses WIP commits', async () => {
    const homeDir = await makeTempDir('steward-stale-gitproof-');
    const doneRepo = await createGitRepo();
    const wipRepo = await createGitRepo();

    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([]);

    // Task 1: T12-style (99%, paused schedule, closed window, 3d old) WITH real matching commit on clean tree -> auto-complete!
    const doneTask = await host.tasks.createTask({
      title: 'Sword game fall damage',
      objective: 'Implement sword game fall damage calculation',
      projectPath: doneRepo,
      windowId: 'mac-570',
      windowApp: 'Code',
      schedule: { enabled: false, mode: 'interval', intervalMinutes: 10 },
    });

    // Task 2: Same setup, EXCEPT commit is only a WIP commit -> must NOT auto-complete; mark stale!
    const wipTask = await host.tasks.createTask({
      title: 'Sword game stamina bar',
      objective: 'Implement sword game stamina bar UI',
      projectPath: wipRepo,
      windowId: 'mac-570',
      windowApp: 'Code',
      schedule: { enabled: false, mode: 'interval', intervalMinutes: 10 },
    });

    const threeDaysAgo = new Date(Date.now() - 3 * DAY_MS).toISOString();
    for (const id of [doneTask.id, wipTask.id]) {
      await patchPersistedTask(host, id, (t) => {
        t.status = 'active';
        t.progress = 99;
        t.schedule.enabled = false;
        t.schedule.nextCheckAt = undefined;
        t.schedule.lastCheckAt = threeDaysAgo;
        t.createdAt = threeDaysAgo;
        t.updatedAt = threeDaysAgo;
      });
    }

    await fs.writeFile(path.join(doneRepo, 'fall-damage.ts'), 'export const calcFallDamage = (h: number) => h * 2;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: doneRepo });
    await execFileAsync('git', ['commit', '-m', 'feat: implement sword game fall damage'], { cwd: doneRepo });

    await fs.writeFile(path.join(wipRepo, 'stamina.ts'), '// wip\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: wipRepo });
    await execFileAsync('git', ['commit', '-m', 'wip: partial sword game stamina bar'], { cwd: wipRepo });

    const sweep = await host.tasks.sweepStaleTasks();
    expect(sweep.completed.map((t) => t.id)).toEqual([doneTask.id]);
    expect(sweep.markedStale.map((t) => t.id)).toEqual([wipTask.id]);

    const freshDone = host.tasks.get(doneTask.id)!;
    expect(freshDone.status).toBe('completed');
    expect(freshDone.progress).toBe(100);
    expect(freshDone.lastSummary).toMatch(/Auto-completed:.*commit/i);

    const freshWip = host.tasks.get(wipTask.id)!;
    expect(freshWip.status).toBe('stale');
    expect(freshWip.staleReason).toBe('window_closed');
  });

  it('auto-completes when idle bound agent chat proves work is done, and ignores cross-workspace/wrong-chat or failing outputs', async () => {
    const homeDir = await makeTempDir('steward-stale-chatproof-');
    const repoDir = await createGitRepo();
    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);

    const winDone = makeWindow({
      id: 'mac-chat-done',
      app: 'Code',
      agentKind: 'vscode',
      status: 'idle',
      projectPath: repoDir,
      activeChatTitle: 'Fall damage fix',
    });
    const winFail = makeWindow({
      id: 'mac-chat-fail',
      app: 'Cursor',
      agentKind: 'cursor',
      status: 'idle',
      projectPath: undefined,
      activeChatTitle: 'Parry timing',
    });
    const winWrongChat = makeWindow({
      id: 'mac-chat-wrong',
      app: 'Antigravity',
      agentKind: 'antigravity',
      status: 'idle',
      projectPath: undefined,
      activeChatTitle: 'Unrelated Chat',
    });

    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([winDone, winFail, winWrongChat]);
    vi.spyOn(host.inventory, 'readWindowOutput').mockImplementation(async (winId) => {
      if (winId === winDone.id) {
        return makeOutput(
          winDone,
          'Fall damage implementation is complete. All tests pass and build succeeded.',
          { chatTitle: 'Fall damage fix' },
        );
      }
      if (winId === winFail.id) {
        return makeOutput(
          winFail,
          'Work is still in progress — 2 tests failed in parry.test.ts.',
          { chatTitle: 'Parry timing' },
        );
      }
      return makeOutput(
        winWrongChat,
        'Everything is complete and all tests pass.',
        { chatTitle: 'Unrelated Chat' },
      );
    });

    const tDone = await host.tasks.createTask({
      title: 'Fix fall damage',
      windowId: winDone.id,
      windowApp: winDone.app,
      chatTitle: 'Fall damage fix',
      projectPath: repoDir,
    });
    const tFail = await host.tasks.createTask({
      title: 'Fix parry timing',
      windowId: winFail.id,
      windowApp: winFail.app,
      chatTitle: 'Parry timing',
    });
    const tWrong = await host.tasks.createTask({
      title: 'Rewrite audio engine',
      windowId: winWrongChat.id,
      windowApp: winWrongChat.app,
      chatTitle: 'Audio engine chat',
    });

    const twentyMinsAgo = new Date(Date.now() - 20 * 60_000).toISOString();
    for (const id of [tDone.id, tFail.id, tWrong.id]) {
      await patchPersistedTask(host, id, (t) => {
        t.progress = 85;
        t.createdAt = twentyMinsAgo;
        t.updatedAt = twentyMinsAgo;
        t.schedule.lastCheckAt = twentyMinsAgo;
      });
    }

    const sweep = await host.tasks.sweepStaleTasks();
    expect(sweep.completed.map((t) => t.id)).toEqual([tDone.id]);
    expect(sweep.markedStale).toHaveLength(0);

    expect(host.tasks.get(tDone.id)?.status).toBe('completed');
    expect(host.tasks.get(tDone.id)?.progress).toBe(100);
    // Failing chat & wrong bound chat must remain active (never falsely completed)
    expect(host.tasks.get(tFail.id)?.status).toBe('active');
    expect(host.tasks.get(tWrong.id)?.status).toBe('active');
  });

  it('auto-completes from task thread user confirmation and supports periodic tick() sweep plus Complete, Resume, and Delete endpoints', async () => {
    const homeDir = await makeTempDir('steward-stale-actions-');
    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    host.control.resume('test');
    const cookie = await pairAndGetCookie(host);
    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([]);

    const executeSpy = vi.fn(async () => ({
      markdown: 'Checked',
      directive: {
        decision: 'ok',
        actionTaken: 'checked',
        summary: 'checked',
        status: 'active' as const,
      },
    }));
    host.tasks.setCallbacks({ executeTaskCheck: executeSpy });

    // Task A: old paused-schedule task where user confirmed done in its task thread -> auto-complete on tick()
    const tThreadDone = await host.tasks.createTask({
      title: 'Update deploy plist',
      schedule: { enabled: false, mode: 'interval', intervalMinutes: 10 },
    });
    const threeDaysAgo = new Date(Date.now() - 3 * DAY_MS).toISOString();
    const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS).toISOString();
    await patchPersistedTask(host, tThreadDone.id, (t) => {
      t.createdAt = threeDaysAgo;
      t.updatedAt = threeDaysAgo;
      t.schedule.enabled = false;
      t.schedule.nextCheckAt = undefined;
    });
    const doneMsg: ChatMessage = {
      id: 'msg_user_done_1',
      channel: `task:${tThreadDone.id}`,
      role: 'user',
      markdown: 'Already finished this myself',
      timestamp: twoDaysAgo,
    };
    host.agent.appendMessage(doneMsg);

    // Task B, C, D: stale candidates to verify Complete, Resume, Delete actions
    const tToComplete = await host.tasks.createTask({
      title: 'Stale task to complete',
      windowId: 'mac-gone-a',
      windowApp: 'Code',
    });
    const tToResume = await host.tasks.createTask({
      title: 'Stale task to resume',
      windowId: 'mac-gone-b',
      windowApp: 'Code',
    });
    const tToDelete = await host.tasks.createTask({
      title: 'Stale task to delete',
      windowId: 'mac-gone-c',
      windowApp: 'Code',
    });

    for (const id of [tToComplete.id, tToResume.id, tToDelete.id]) {
      await patchPersistedTask(host, id, (t) => {
        t.createdAt = threeDaysAgo;
        t.updatedAt = threeDaysAgo;
        t.schedule.lastCheckAt = threeDaysAgo;
        t.schedule.nextCheckAt = threeDaysAgo;
      });
    }

    // Periodic tick() sweeps stale tasks BEFORE running LLM checks -> zero wasted executeTaskCheck calls!
    await host.tasks.tick(new Date());
    expect(executeSpy).not.toHaveBeenCalled();

    expect(host.tasks.get(tThreadDone.id)?.status).toBe('completed');
    expect(host.tasks.get(tToComplete.id)?.status).toBe('stale');
    expect(host.tasks.get(tToResume.id)?.status).toBe('stale');
    expect(host.tasks.get(tToDelete.id)?.status).toBe('stale');

    // 1. User completes stale task
    const completeRes = await request(host.app)
      .post(`/api/tasks/${encodeURIComponent(tToComplete.id)}/complete`)
      .set('Cookie', cookie)
      .send({ summary: 'Finished manually' });
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.status).toBe('completed');
    expect(completeRes.body.progress).toBe(100);
    expect(completeRes.body.staleNote).toBeUndefined();
    expect(completeRes.body.staleReason).toBeUndefined();

    // 2. User resumes stale task -> back to active, schedule enabled, NOT immediately re-marked stale
    const resumeRes = await request(host.app)
      .post(`/api/tasks/${encodeURIComponent(tToResume.id)}/resume`)
      .set('Cookie', cookie)
      .send({ triggerSoon: false });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.status).toBe('active');
    expect(resumeRes.body.schedule.enabled).toBe(true);
    expect(resumeRes.body.staleNote).toBeUndefined();
    expect(resumeRes.body.staleReason).toBeUndefined();

    const postResumeSweep = await host.tasks.sweepStaleTasks();
    expect(postResumeSweep.markedStale.some((t) => t.id === tToResume.id)).toBe(false);
    expect(host.tasks.get(tToResume.id)?.status).toBe('active');

    // 3. User deletes stale task
    const delRes = await request(host.app)
      .delete(`/api/tasks/${encodeURIComponent(tToDelete.id)}`)
      .set('Cookie', cookie);
    expect(delRes.status).toBe(200);
    expect(delRes.body.deleted).toBe(true);
    expect(host.tasks.get(tToDelete.id)).toBeUndefined();
  });

  it('exposes POST /api/tasks/cleanup and integrates with POST /api/pending/recheck', async () => {
    const homeDir = await makeTempDir('steward-stale-endpoints-');
    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    const cookie = await pairAndGetCookie(host);
    vi.spyOn(host.inventory, 'refresh').mockResolvedValue([]);
    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([]);

    const t1 = await host.tasks.createTask({
      title: 'Orphaned VS Code task',
      windowId: 'mac-570',
      windowApp: 'Code',
      schedule: { enabled: false, mode: 'interval', intervalMinutes: 10 },
    });
    const fourDaysAgo = new Date(Date.now() - 4 * DAY_MS).toISOString();
    await patchPersistedTask(host, t1.id, (t) => {
      t.progress = 88;
      t.schedule.enabled = false;
      t.schedule.nextCheckAt = undefined;
      t.createdAt = fourDaysAgo;
      t.updatedAt = fourDaysAgo;
      t.schedule.lastCheckAt = fourDaysAgo;
    });

    const recheckRes = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'tasks', force: true });
    expect(recheckRes.status).toBe(200);
    expect(recheckRes.body.resolved.some((r: { id: string; action: string }) => r.id === t1.id && r.action === 'stale')).toBe(true);
    expect(host.tasks.get(t1.id)?.status).toBe('stale');

    const cleanupRes = await request(host.app)
      .post('/api/tasks/cleanup')
      .set('Cookie', cookie)
      .send({ force: true, refreshWindows: false });
    expect(cleanupRes.status).toBe(200);
    expect(Array.isArray(cleanupRes.body.tasks)).toBe(true);
    expect(cleanupRes.body.tasks.find((t: AgentTask) => t.id === t1.id)?.status).toBe('stale');
  });

  it('supports stale route parsing, delete-task sheet deep link, and taskSync stale filtering', () => {
    const parsedStale = parseRoute('/tasks', '?view=stale');
    expect(parsedStale.page).toEqual({ kind: 'tasks', segment: 'stale' });
    expect(serializeRoute(parsedStale)).toBe('/tasks?view=stale');

    const parsedDeleteSheet = parseRoute('/tasks', '?view=stale&sheet=delete-task&taskId=task_123');
    expect(parsedDeleteSheet.sheet).toEqual({ kind: 'delete-task', taskId: 'task_123' });
    expect(serializeRoute(parsedDeleteSheet)).toBe('/tasks?view=stale&sheet=delete-task&taskId=task_123');

    const win = makeWindow({ id: 'mac-570' });
    const now = new Date().toISOString();
    const staleTask: AgentTask = {
      id: 'task_stale_1',
      shortId: 'T12',
      title: 'Sword game fall damage',
      objective: 'Fall damage',
      instructions: 'Fall damage',
      acceptanceCriteria: [],
      status: 'stale',
      priority: 'normal',
      progress: 99,
      milestones: [],
      windowId: 'mac-570',
      windowApp: 'Code',
      isChecking: false,
      schedule: { enabled: false, mode: 'interval', intervalMinutes: 10, checkCount: 2 },
      staleReason: 'window_closed',
      staleNote: 'Code closed · Stuck at 99%',
      staleAt: now,
      activity: [],
      createdAt: now,
      updatedAt: now,
    };

    // Stale tasks must never appear as the active managed task for a window
    expect(findManagedTaskForWindow([staleTask], win)).toBeNull();
    // tasksAreEquivalent detects staleReason/staleAt changes
    expect(tasksAreEquivalent(staleTask, { ...staleTask, staleReason: 'schedule_paused' })).toBe(false);
    expect(tasksAreEquivalent(staleTask, { ...staleTask, staleAt: new Date(Date.now() + 1000).toISOString() })).toBe(false);
  });
});

// Real 390px mobile browser verification for Stale tab UI (Complete / Resume / Delete via ConfirmSheet)
class MinimalCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
        };
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result);
        }
      } catch {
        // ignore
      }
    });
  }

  public static async connect(wsUrl: string): Promise<MinimalCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return new MinimalCdpClient(ws);
  }

  public send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  public async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS eval failed',
      );
    }
    return res.result?.value as T;
  }

  public close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function findChromeBinary(): Promise<string | null> {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  for (const p of candidates) {
    try {
      await fs.access(p);
      return p;
    } catch {
      // try next
    }
  }
  return null;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Timed out after ${timeoutMs}ms`);
}

describe('Mobile 390px Tasks Tab Stale UI & Actions', () => {
  it('moves stale tasks out of Active into Stale tab and lets the user Complete, Resume, and Delete them cleanly on 390px phone UI', async () => {
    const chromePath = await findChromeBinary();
    const pwaIndex = path.resolve(process.cwd(), 'packages/pwa/dist/index.html');
    const hasPwaBuild = await fs
      .access(pwaIndex)
      .then(() => true)
      .catch(() => false);
    if (!chromePath || !hasPwaBuild) return;

    const homeDir = await makeTempDir('steward-stale-e2e-home-');
    const chromeProfile = await makeTempDir('steward-stale-e2e-chrome-');

    const host = await createStewardHost({
      homeDir,
      repoRoot: process.cwd(),
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    host.control.resume('test');
    vi.spyOn(host.inventory, 'refresh').mockResolvedValue([]);
    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([]);

    // Seed 3 stale tasks + 1 active task
    const tComplete = await host.tasks.createTask({
      title: 'Sword game fall damage',
      windowId: 'mac-570',
      windowApp: 'Code',
    });
    const tResume = await host.tasks.createTask({
      title: 'Sword game camera shake',
      windowId: 'mac-570',
      windowApp: 'Code',
    });
    const tDelete = await host.tasks.createTask({
      title: 'Old abandoned prototype',
      windowId: 'mac-570',
      windowApp: 'Code',
    });
    await host.tasks.markTaskStale(tComplete.id, {
      reason: 'window_closed',
      note: 'Code closed · Stuck at 99% · Schedule paused · No activity 3d',
    });
    await host.tasks.markTaskStale(tResume.id, {
      reason: 'schedule_paused',
      note: 'Schedule paused · No activity 3d',
    });
    await host.tasks.markTaskStale(tDelete.id, {
      reason: 'window_closed',
      note: 'Code closed · No activity 4d',
    });

    const { url } = await host.listen();
    const code = host.auth.getPairingCode()!;

    const debugPort = 39400 + Math.floor(Math.random() * 500);
    const chrome = spawn(
      chromePath,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${chromeProfile}`,
        '--window-size=390,844',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );
    childProcs.push(chrome);

    const target = await waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`).catch(() => null);
      if (!res?.ok) return null;
      const list = (await res.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
      return list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? null;
    });

    const cdp = await MinimalCdpClient.connect(target.webSocketDebuggerUrl!);
    try {
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });

      await cdp.send('Page.navigate', { url: `${url}/tasks` });
      await waitFor(() => cdp.eval<boolean>(`document.readyState === 'complete'`));

      // Pair inside browser context
      const pairOk = await cdp.eval<boolean>(`(async () => {
        const res = await fetch('/api/auth/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ code: ${JSON.stringify(code)}, passcode: '1234' }),
        });
        return res.ok;
      })()`);
      expect(pairOk).toBe(true);

      await cdp.send('Page.navigate', { url: `${url}/tasks` });
      await waitFor(() => cdp.eval<boolean>(`Boolean(document.querySelector('[data-tasks-tab="stale"]'))`));

      // 1. Active tab must NOT show stale tasks, and must show the stale review banner
      const activeState = await waitFor(() =>
        cdp.eval<{ hasStaleBanner: boolean; staleCardCount: number; scrollWidth: number } | null>(`(() => {
          const banner = document.querySelector('[data-stale-banner]');
          if (!banner) return null;
          return {
            hasStaleBanner: Boolean(banner && banner.textContent && banner.textContent.includes('3 stale tasks')),
            staleCardCount: document.querySelectorAll('[data-task-status="stale"]').length,
            scrollWidth: document.documentElement.scrollWidth,
          };
        })()`),
      );
      expect(activeState.hasStaleBanner).toBe(true);
      expect(activeState.staleCardCount).toBe(0);
      expect(activeState.scrollWidth).toBeLessThanOrEqual(390);

      // 2. Tap Stale tab -> see all 3 stale cards with reasons & zero overflow
      await cdp.eval(`document.querySelector('[data-tasks-tab="stale"]')?.click()`);
      const staleCards = await waitFor(() =>
        cdp.eval<{ count: number; text: string; scrollWidth: number } | null>(`(() => {
          const cards = document.querySelectorAll('[data-task-status="stale"]');
          if (cards.length !== 3) return null;
          return {
            count: cards.length,
            text: document.body.innerText,
            scrollWidth: document.documentElement.scrollWidth,
          };
        })()`),
      );
      expect(staleCards.count).toBe(3);
      expect(staleCards.text).toContain('Sword game fall damage');
      expect(staleCards.text).toContain('Code closed');
      expect(staleCards.scrollWidth).toBeLessThanOrEqual(390);

      // 3. Tap Complete on first stale card -> moves to Done
      await cdp.eval(`document.querySelector('[data-task-id="${tComplete.id}"] [data-stale-action="complete"]')?.click()`);
      await waitFor(() =>
        cdp.eval<boolean>(`!document.querySelector('[data-task-id="${tComplete.id}"]')`),
      );
      expect(host.tasks.get(tComplete.id)?.status).toBe('completed');

      // 4. Tap Resume on second stale card -> moves back to Active
      await cdp.eval(`document.querySelector('[data-task-id="${tResume.id}"] [data-stale-action="resume"]')?.click()`);
      await waitFor(() =>
        cdp.eval<boolean>(`!document.querySelector('[data-task-id="${tResume.id}"]')`),
      );
      expect(host.tasks.get(tResume.id)?.status).toBe('active');

      // 5. Tap Delete on third stale card -> opens mobile ConfirmSheet, confirm -> deleted!
      await cdp.eval(`document.querySelector('[data-task-id="${tDelete.id}"] [data-stale-action="delete"]')?.click()`);
      await waitFor(() =>
        cdp.eval<boolean>(`document.body.innerText.includes('Delete "Old abandoned prototype"?')`),
      );
      await cdp.eval(`
        Array.from(document.querySelectorAll('button'))
          .find((b) => b.textContent && b.textContent.trim() === 'Delete Task')
          ?.click()
      `);
      await waitFor(() =>
        cdp.eval<boolean>(`document.body.innerText.includes('No stale tasks')`),
      );
      expect(host.tasks.get(tDelete.id)).toBeUndefined();
    } finally {
      cdp.close();
    }
  }, 25_000);
});
