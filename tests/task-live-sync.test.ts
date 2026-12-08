import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  analyzeTaskChatOutcome,
  computeTaskProgress,
  parseAgentDirectives,
  seedMilestonesFromCriteria,
  type AgentTask,
  type TaskDelta,
  type WindowEntry,
} from '../packages/shared/src/index.js';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/server.js';
import {
  applyTasksDelta,
  applyTaskUpdate,
  findManagedTaskForWindow,
  reconcileTasksSnapshot,
} from '../packages/pwa/src/taskSync.js';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];
const childProcs: ChildProcess[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
  vi.restoreAllMocks();
});

function makeWindow(overrides: Partial<WindowEntry> = {}): WindowEntry {
  return {
    id: 'win-agy-1',
    app: 'Antigravity',
    pid: 4242,
    title: 'remote-control — Antigravity',
    projectPath: '/Users/test/coding/remote-control',
    projectName: 'remote-control',
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    focused: true,
    isAgentApp: true,
    agentKind: 'antigravity',
    status: 'idle',
    oneLineStatus: 'Ready',
    lastChangedAt: new Date().toISOString(),
    readerSource: 'dom',
    needsAttention: false,
    ...overrides,
  };
}

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  const now = new Date().toISOString();
  return {
    id: `task_${Math.random().toString(36).slice(2, 8)}`,
    shortId: 'T1',
    title: 'Test task',
    objective: 'Finish test objective',
    instructions: 'Finish test objective',
    acceptanceCriteria: [],
    status: 'active',
    priority: 'normal',
    progress: 0,
    milestones: [],
    isChecking: false,
    schedule: { enabled: true, mode: 'interval', intervalMinutes: 10, checkCount: 0 },
    activity: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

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

  public send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  public async eval<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'CDP evaluate exception');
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

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 8000, stepMs = 80): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Task Progress Derivation, Directives & Chat-to-Task Sync', () => {
  it('seeds milestones from acceptance criteria and never leaves done/in-progress work stuck at 0%', () => {
    const seeded = seedMilestonesFromCriteria(
      [],
      ['Redesign host-html dashboard', 'Verify responsive 390px layout', 'Pass all unit tests'],
      (i) => `ms_${i}`,
    );
    expect(seeded).toHaveLength(3);

    // 1 of 3 done, LLM accidentally sends progress: 0 -> must compute 33%, NOT 0%!
    seeded[0].done = true;
    const p1 = computeTaskProgress({
      status: 'active',
      milestones: seeded,
      acceptanceCriteria: [],
      activity: [],
      checkCount: 1,
      currentProgress: 0,
      explicitProgress: 0,
    });
    expect(p1).toBe(33);

    // No milestones, but agent was instructed -> must advance off 0%
    const p2 = computeTaskProgress({
      status: 'active',
      milestones: [],
      acceptanceCriteria: [],
      activity: [{ id: 'a1', timestamp: new Date().toISOString(), kind: 'instructed_window', summary: 'Sent prompt' }],
      checkCount: 0,
      currentProgress: 0,
      boundWindowStatus: 'working',
    });
    expect(p2).toBeGreaterThanOrEqual(20);

    // Completed status -> ALWAYS 100%
    const p3 = computeTaskProgress({
      status: 'completed',
      milestones: seeded,
      acceptanceCriteria: [],
      activity: [],
      checkCount: 2,
      currentProgress: 33,
      explicitProgress: 0,
    });
    expect(p3).toBe(100);
  });

  it('parses enhanced STEWARD_TASK_ACTION with completedMilestones, status, and summary/note', () => {
    const raw =
      'Finished host-html redesign.\n\n[STEWARD_TASK_ACTION]{"action":"update","taskRef":"T6","completedMilestones":["Redesign host-html"],"progress":65,"summary":"Host HTML redesigned; running final checks"}[/STEWARD_TASK_ACTION]';
    const parsed = parseAgentDirectives(raw);
    expect(parsed.taskActions).toHaveLength(1);
    expect(parsed.taskActions[0].completedMilestones).toEqual(['Redesign host-html']);
    expect(parsed.taskActions[0].progress).toBe(65);
    expect(parsed.taskActions[0].note).toBe('Host HTML redesigned; running final checks');
  });

  it('extracts verified completion and milestone progress from chat replies even when directives are omitted', () => {
    const task = makeTask({
      shortId: 'T7',
      title: 'Mobile output redesign',
      milestones: [
        { id: 'm1', title: 'Structured conversation view', done: true },
        { id: 'm2', title: 'Typecheck and tests passing', done: false },
      ],
    });
    const sig = analyzeTaskChatOutcome({
      task,
      text: 'I reviewed Antigravity — the mobile output redesign is complete! Typecheck and tests passing verified with all 197 tests green.',
      source: 'task_chat',
    });
    expect(sig.verifiedDone).toBe(true);
    expect(sig.suggestedProgress).toBe(100);
    expect(sig.matchedMilestones).toContain('Typecheck and tests passing');

    // Relaying a new prompt must NOT prematurely mark done!
    const relaySig = analyzeTaskChatOutcome({
      task,
      text: 'I told Antigravity to finish the mobile output redesign.',
      steps: ['hand-task', 'relay-message'],
      source: 'task_chat',
    });
    expect(relaySig.verifiedDone).toBe(false);
    expect(relaySig.relayedWork).toBe(true);
    expect(relaySig.suggestedProgress).toBeGreaterThanOrEqual(25);
  });

  it('updates task state in real time when task chat finishes (without directive) and when STEWARD_TASK_ACTION updates milestones', async () => {
    const homeDir = await makeTempDir('steward-chat-sync-');
    const mockBin = path.join(homeDir, 'mock-claude-sync.cjs');
    await fs.writeFile(
      mockBin,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const prompt = fs.readFileSync(0, "utf8").trim();',
        'let out = "Checked progress.";',
        'if (prompt.includes("check host-html")) {',
        '  // Deliberately omit [STEWARD_TASK_ACTION] to verify automatic chat-to-task sync!',
        '  out = "The host-html redesign is complete and verified — all tests are green and the build passed.";',
        '} else if (prompt.includes("update step 1")) {',
        '  out = "Step 1 done.\\n\\n[STEWARD_TASK_ACTION]{\\"action\\":\\"update\\",\\"taskRef\\":\\"T2\\",\\"milestones\\":[\\"Build UI\\",\\"Run tests\\"],\\"completedMilestones\\":[\\"Build UI\\"],\\"note\\":\\"UI built cleanly\\"}[/STEWARD_TASK_ACTION]";',
        '}',
        'console.log(JSON.stringify({ type: "result", result: out }));',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({
      homeDir,
      repoRoot: process.cwd(),
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.control.resume('test');

    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '123456' });
    const token = pairRes.body.token as string;

    const t1 = await host.tasks.createTask({
      title: 'Host HTML dashboard',
      acceptanceCriteria: ['Redesign host-html', 'Verify build & tests'],
    });
    expect(t1.milestones).toHaveLength(2); // auto-seeded from acceptanceCriteria

    // Chat in task:<t1.id> completes work WITHOUT emitting [STEWARD_TASK_ACTION]
    const chat1 = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'Please check host-html status', channel: `task:${t1.id}`, async: false });
    expect(chat1.status).toBe(200);

    const t1After = host.tasks.get(t1.id)!;
    expect(t1After.status).toBe('completed');
    expect(t1After.progress).toBe(100);
    expect(t1After.milestones.every((m) => m.done)).toBe(true);
    expect(t1After.lastSummary).toContain('host-html');

    // Second task: STEWARD_TASK_ACTION update preserves milestones, marks completedMilestones, saves note
    const t2 = await host.tasks.createTask({
      title: 'Mobile output redesign',
      milestones: ['Build UI', 'Run tests'],
    });
    const chat2 = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'update step 1 on #T2', channel: 'general', async: false });
    expect(chat2.status).toBe(200);

    const t2After = host.tasks.get(t2.id)!;
    expect(t2After.progress).toBe(50);
    expect(t2After.milestones[0].done).toBe(true);
    expect(t2After.milestones[1].done).toBe(false);
    expect(t2After.lastSummary).toBe('UI built cleanly');
  });

  it('reacts immediately when watched coding window finishes (even inside cooldown) and pushes only small diffs over WS', async () => {
    const homeDir = await makeTempDir('steward-ws-diff-');
    const host = await createStewardHost({
      homeDir,
      repoRoot: process.cwd(),
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    host.control.resume('test');

    const { port } = await host.listen();
    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '123456' });
    const token = pairRes.body.token as string;

    const win = makeWindow();
    vi.spyOn(host.inventory, 'getWindows').mockImplementation(() => [win]);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue({
      windowId: win.id,
      app: win.app,
      title: win.title,
      markdown: 'Mobile output redesign finished. All unit tests passing.',
      rawText: 'Mobile output redesign finished. All unit tests passing.',
      source: 'dom',
      capturedAt: new Date().toISOString(),
      status: 'idle',
      oneLineStatus: 'All unit tests passing.',
      contentHash: 'done-hash-1',
    });

    const receivedEvents: Array<{ type: string; payload: unknown; bytes: number }> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=${encodeURIComponent(token)}`);
    ws.on('message', (raw) => {
      const str = raw.toString('utf8');
      const ev = JSON.parse(str) as { type: string; payload: unknown };
      receivedEvents.push({ type: ev.type, payload: ev.payload, bytes: Buffer.byteLength(str, 'utf8') });
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    // Wait for initial snapshot
    await waitFor(() => Promise.resolve(receivedEvents.some((e) => e.type === 'snapshot')));
    receivedEvents.length = 0;

    // Create 5 background tasks + 1 target task bound to win
    for (let i = 0; i < 5; i += 1) {
      await host.tasks.createTask({ title: `Background task ${i + 1}` });
    }
    const target = await host.tasks.createTask({
      title: 'Mobile output redesign',
      windowId: win.id,
      windowApp: win.app,
      projectPath: win.projectPath,
      acceptanceCriteria: ['Build structured view', 'Pass tests'],
    });

    // Verify ZERO full-list `tasks` broadcasts were emitted — only single `task_updated` diffs!
    await new Promise((r) => setTimeout(r, 80));
    expect(receivedEvents.some((e) => e.type === 'tasks')).toBe(false);
    expect(receivedEvents.filter((e) => e.type === 'task_updated')).toHaveLength(6);

    // Wire autonomous check that completes when coding agent finishes
    host.tasks.setCallbacks({
      executeTaskCheck: async () => ({
        markdown: 'Verified Antigravity completed the mobile output redesign and all tests pass.',
        directive: {
          decision: 'Work verified done',
          actionTaken: 'Reviewed window output and tests',
          summary: 'Mobile output redesign verified complete.',
          progress: 100,
          status: 'completed',
          completedMilestones: ['Build structured view', 'Pass tests'],
        },
      }),
    });

    receivedEvents.length = 0;

    // 1. Coding agent receives relay -> task immediately moves off 0%
    host.tasks.onWindowRelayed(win.id, 'Redesign mobile output view');
    await waitFor(() => Promise.resolve((host.tasks.get(target.id)?.progress ?? 0) >= 20));
    expect(host.tasks.get(target.id)!.progress).toBeGreaterThanOrEqual(20);

    // 2. Coding agent posts settled finished output via inventory/watch_reply -> task jumps in progress immediately,
    //    then autonomous verification runs and completes it to 100% live!
    host.tasks.onWindowOutputObserved(
      win,
      {
        windowId: win.id,
        app: win.app,
        title: win.title,
        markdown: 'Implemented structured view. Build structured view done. All unit tests passing.',
        rawText: 'Implemented structured view. Build structured view done. All unit tests passing.',
        source: 'dom',
        capturedAt: new Date().toISOString(),
        status: 'idle',
        oneLineStatus: 'All unit tests passing.',
        contentHash: 'done-hash-2',
      },
      'watch_reply',
    );

    // Immediately after observed reply (before the 2.5s debounce check finishes), progress already advanced!
    expect(host.tasks.get(target.id)!.progress).toBeGreaterThanOrEqual(50);

    // Wait for automatic window_event check to finish and push completion over WS
    await waitFor(() => Promise.resolve(host.tasks.get(target.id)?.status === 'completed'), 6000);
    const doneTask = host.tasks.get(target.id)!;
    expect(doneTask.status).toBe('completed');
    expect(doneTask.progress).toBe(100);
    expect(doneTask.milestones.every((m) => m.done)).toBe(true);

    // Confirm WS pushed completion diff with ZERO full `tasks` dumps!
    await waitFor(() =>
      Promise.resolve(
        receivedEvents.some(
          (e) =>
            (e.type === 'task_updated' && (e.payload as AgentTask).id === target.id && (e.payload as AgentTask).status === 'completed') ||
            (e.type === 'tasks_delta' &&
              (e.payload as TaskDelta).updated.some((t) => t.id === target.id && t.status === 'completed')),
        ),
      ),
    );
    expect(receivedEvents.some((e) => e.type === 'tasks')).toBe(false);

    // 3. Batching test: applyDirectives with 3 mutations emits ONE coalesced `tasks_delta` frame!
    receivedEvents.length = 0;
    await host.tasks.applyDirectives([
      { action: 'update', taskRef: 'T1', progress: 40, note: 'Batch step A' },
      { action: 'update', taskRef: 'T2', progress: 60, note: 'Batch step B' },
      { action: 'delete', taskRef: 'T3' },
    ]);
    await waitFor(() => Promise.resolve(receivedEvents.some((e) => e.type === 'tasks_delta')));
    const deltaFrames = receivedEvents.filter((e) => e.type === 'tasks_delta' || e.type === 'task_updated' || e.type === 'tasks');
    expect(deltaFrames).toHaveLength(1);
    expect(deltaFrames[0].type).toBe('tasks_delta');
    const deltaPayload = deltaFrames[0].payload as TaskDelta;
    expect(deltaPayload.updated.map((t) => t.shortId).sort()).toEqual(['T1', 'T2']);
    expect(deltaPayload.deletedIds).toHaveLength(1);

    ws.close();
  });
});

describe('PWA Task Diff Sync Reducer & Performance Benchmarks (Before vs After)', () => {
  it('preserves object identity for untouched tasks and benchmarks event count, bytes, and render churn', async () => {
    // Create 20 realistic tasks with 40 activity entries each
    const now = new Date().toISOString();
    const initial: AgentTask[] = Array.from({ length: 20 }, (_, idx) =>
      makeTask({
        id: `task_${idx + 1}`,
        shortId: `T${idx + 1}`,
        title: `Delegated engineering task #${idx + 1}`,
        lastSummary: `Working through milestone steps for task #${idx + 1}`,
        activity: Array.from({ length: 40 }, (_, aIdx) => ({
          id: `act_${idx}_${aIdx}`,
          timestamp: now,
          kind: 'observation' as const,
          summary: `Observed coding agent step ${aIdx + 1} on task ${idx + 1}`,
        })),
      }),
    );

    // Verify referential stability: updating T6 touches ONLY index 5; T1..T5 & T7..T20 stay `===`!
    const updatedT6: AgentTask = {
      ...initial[5],
      progress: 65,
      lastSummary: 'Host HTML redesigned',
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    };
    const afterSingle = applyTaskUpdate(initial, updatedT6);
    expect(afterSingle).not.toBe(initial);
    expect(afterSingle[5]).toBe(updatedT6);
    let unchangedRefs = 0;
    for (let i = 0; i < initial.length; i += 1) {
      if (i !== 5 && afterSingle[i] === initial[i]) unchangedRefs += 1;
    }
    expect(unchangedRefs).toBe(19);

    // No-op duplicate frame returns EXACT same array reference -> 0 React renders!
    const afterNoop = applyTaskUpdate(afterSingle, { ...updatedT6 });
    expect(afterNoop).toBe(afterSingle);

    // Reconnect snapshot preserves untouched references
    const clonedSnapshot = afterSingle.map((t) => ({ ...t, schedule: { ...t.schedule }, milestones: [...t.milestones], activity: [...t.activity] }));
    const afterReconnect = reconcileTasksSnapshot(afterSingle, clonedSnapshot);
    expect(afterReconnect).toBe(afterSingle);

    // Batched delta with 2 updates + 1 delete keeps the other 17 references identical
    const afterDelta = applyTasksDelta(afterSingle, {
      updated: [
        { ...afterSingle[0], progress: 30, updatedAt: new Date(Date.now() + 2000).toISOString() },
        { ...afterSingle[1], progress: 80, updatedAt: new Date(Date.now() + 2000).toISOString() },
      ],
      deletedIds: [afterSingle[19].id],
    });
    expect(afterDelta).toHaveLength(19);
    for (let i = 2; i < 19; i += 1) {
      expect(afterDelta[i]).toBe(afterSingle[i]);
    }

    // Window task matcher keeps recently completed task visible on WindowDetail / Glance
    const win = makeWindow();
    const completedRecent = makeTask({
      id: 't_done',
      shortId: 'T6',
      status: 'completed',
      progress: 100,
      windowId: win.id,
      completedAt: new Date().toISOString(),
    });
    expect(findManagedTaskForWindow([completedRecent], win)?.id).toBe('t_done');

    // === Quantified Before vs After Benchmark (10 single updates + 1 burst of 5 updates across 20 tasks) ===
    // BEFORE: every single mutation emitted BOTH `{type:'tasks', payload: ALL_20}` AND `{type:'task_updated', payload: 1}`,
    // with zero burst batching, replacing all 20 task references on every full dump.
    let beforeEvents = 0;
    let beforeBytes = 0;
    let beforeRowRefInvalidations = 0;
    const allTasksCopy = initial.map((t) => ({ ...t }));

    for (let i = 0; i < 10; i += 1) {
      allTasksCopy[5] = { ...allTasksCopy[5], progress: (i + 1) * 10, updatedAt: new Date(Date.now() + i + 1).toISOString() };
      beforeEvents += 2;
      beforeBytes += Buffer.byteLength(JSON.stringify({ type: 'tasks', payload: allTasksCopy }), 'utf8');
      beforeBytes += Buffer.byteLength(JSON.stringify({ type: 'task_updated', payload: allTasksCopy[5] }), 'utf8');
      beforeRowRefInvalidations += allTasksCopy.length; // full array replaced -> all 20 rows re-render
    }
    for (let b = 0; b < 5; b += 1) {
      allTasksCopy[b] = { ...allTasksCopy[b], progress: 50, updatedAt: new Date(Date.now() + 100 + b).toISOString() };
      beforeEvents += 2;
      beforeBytes += Buffer.byteLength(JSON.stringify({ type: 'tasks', payload: allTasksCopy }), 'utf8');
      beforeBytes += Buffer.byteLength(JSON.stringify({ type: 'task_updated', payload: allTasksCopy[b] }), 'utf8');
      beforeRowRefInvalidations += allTasksCopy.length;
    }

    // AFTER: 10 single updates -> 10 `task_updated` frames; 5-task burst -> 1 `tasks_delta` frame;
    // only changed task objects get new references.
    let afterEvents = 0;
    let afterBytes = 0;
    let afterRowRefInvalidations = 0;
    let state = initial;
    const cpuStart = performance.now();

    for (let i = 0; i < 10; i += 1) {
      const nextT6 = { ...state[5], progress: (i + 1) * 10, updatedAt: new Date(Date.now() + i + 1).toISOString() };
      afterEvents += 1;
      afterBytes += Buffer.byteLength(JSON.stringify({ type: 'task_updated', payload: nextT6 }), 'utf8');
      const nextState = applyTaskUpdate(state, nextT6);
      for (let j = 0; j < nextState.length; j += 1) {
        if (nextState[j] !== state[j]) afterRowRefInvalidations += 1;
      }
      state = nextState;
    }
    const burstUpdated = [0, 1, 2, 3, 4].map((idx) => ({
      ...state[idx],
      progress: 50,
      updatedAt: new Date(Date.now() + 100 + idx).toISOString(),
    }));
    afterEvents += 1;
    afterBytes += Buffer.byteLength(
      JSON.stringify({ type: 'tasks_delta', payload: { updated: burstUpdated, deletedIds: [] } }),
      'utf8',
    );
    const nextAfterBurst = applyTasksDelta(state, { updated: burstUpdated, deletedIds: [] });
    for (let j = 0; j < nextAfterBurst.length; j += 1) {
      if (nextAfterBurst[j] !== state[j]) afterRowRefInvalidations += 1;
    }
    const reducerCpuMs = performance.now() - cpuStart;

    console.log(
      `[PERF BENCHMARK] WS events: ${beforeEvents} -> ${afterEvents} (-${Math.round((1 - afterEvents / beforeEvents) * 100)}%) | ` +
        `WS payload: ${(beforeBytes / 1024).toFixed(1)}KB -> ${(afterBytes / 1024).toFixed(1)}KB (-${Math.round((1 - afterBytes / beforeBytes) * 100)}%) | ` +
        `Row ref invalidations (renders): ${beforeRowRefInvalidations} -> ${afterRowRefInvalidations} (-${Math.round((1 - afterRowRefInvalidations / beforeRowRefInvalidations) * 100)}%) | ` +
        `Reducer CPU: ${reducerCpuMs.toFixed(2)}ms`,
    );

    expect(afterEvents).toBeLessThan(beforeEvents / 2);
    expect(afterBytes).toBeLessThan(beforeBytes * 0.15);
    expect(afterRowRefInvalidations).toBe(15); // 10 single + 5 burst (vs 300 before!)
    expect(beforeRowRefInvalidations).toBe(300);
    expect(reducerCpuMs).toBeLessThan(25);
  });
});

describe('Real End-to-End 390px Mobile Browser Verification (Live Push Without Refresh)', () => {
  it('creates a task, lets its coding agent finish, and shows live % -> 100% Completed on 390px phone UI without refresh', async () => {
    const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const hasChrome = await fs
      .access(chromePath)
      .then(() => true)
      .catch(() => false);
    if (!hasChrome) {
      return;
    }

    const homeDir = await makeTempDir('steward-e2e-390-');
    const chromeProfileDir = await makeTempDir('steward-chrome-prof-');
    const host = await createStewardHost({
      homeDir,
      repoRoot: process.cwd(),
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    host.control.resume('test');

    const win = makeWindow({
      id: 'win-agy-e2e',
      app: 'Antigravity',
      title: 'remote-control — Antigravity',
      status: 'working',
      oneLineStatus: 'Editing host-html dashboard…',
    });
    vi.spyOn(host.inventory, 'getWindows').mockImplementation(() => [win]);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => (id === win.id ? win : undefined));
    vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue({
      windowId: win.id,
      app: win.app,
      title: win.title,
      markdown: 'Finished host-html redesign and verified mobile 390px layout. All unit tests passing.',
      rawText: 'Finished host-html redesign and verified mobile 390px layout. All unit tests passing.',
      source: 'dom',
      capturedAt: new Date().toISOString(),
      status: 'idle',
      oneLineStatus: 'All unit tests passing.',
      contentHash: 'e2e-done-hash',
    });

    host.tasks.setCallbacks({
      executeTaskCheck: async () => ({
        markdown: 'Verified Antigravity completed host-html redesign and all unit tests pass.',
        directive: {
          decision: 'All acceptance criteria verified',
          actionTaken: 'Verified Antigravity output and test suite',
          summary: 'Host-html redesign verified complete.',
          progress: 100,
          status: 'completed',
          completedMilestones: ['Redesign host-html', 'Verify 390px mobile UI'],
        },
      }),
    });

    const { port } = await host.listen();
    const pairCode = host.auth.getPairingCode()!;

    // Launch real headless Chrome at 390x844 mobile viewport
    const debugPort = 19222 + Math.floor(Math.random() * 1000);
    const chrome = spawn(
      chromePath,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${chromeProfileDir}`,
        '--window-size=390,844',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );
    childProcs.push(chrome);

    const targets = await waitFor(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        if (!res.ok) return null;
        const list = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        return list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? null;
      } catch {
        return null;
      }
    }, 8000);

    const cdp = await MinimalCdpClient.connect(targets.webSocketDebuggerUrl!);
    try {
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });

      // Navigate to real Steward PWA served by host
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` });

      // Authenticate via real /api/auth/pair inside the browser context (sets HttpOnly session cookie)
      await waitFor(() =>
        cdp.eval<boolean>(`document.readyState === 'complete' && document.body.innerText.length > 0`),
      );
      const pairedOk = await cdp.eval<boolean>(`
        fetch('/api/auth/pair', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: ${JSON.stringify(pairCode)}, passcode: '123456' }),
        }).then((r) => r.ok)
      `);
      expect(pairedOk).toBe(true);

      // Load authenticated app once, then NEVER refresh again!
      await cdp.send('Page.reload', { ignoreCache: true });

      // Wait for bottom navigation & live WebSocket connection (no Offline banner)
      await waitFor(() =>
        cdp.eval<boolean>(
          `Array.from(document.querySelectorAll('nav button')).some((b) => b.textContent && b.textContent.includes('Tasks')) && !document.body.innerText.includes('Offline') && !document.body.innerText.includes('Reconnecting')`,
        ),
        6000,
      ).catch(async (err) => {
        const snap = await cdp.eval<string>(`JSON.stringify({ url: location.href, text: document.body.innerText.slice(0, 600), navs: document.querySelectorAll('nav button').length })`);
        throw new Error(`${err instanceof Error ? err.message : String(err)} | DOM=${snap}`);
      });

      // Verify strict 390px mobile layout (zero horizontal overflow)
      const overflowCheck = await cdp.eval<{ scrollWidth: number; innerWidth: number }>(
        `({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })`,
      );
      expect(overflowCheck.innerWidth).toBe(390);
      expect(overflowCheck.scrollWidth).toBeLessThanOrEqual(390);

      // Switch to Tasks tab via real click (no reload) and wait for Tasks view empty state
      await cdp.eval(`
        Array.from(document.querySelectorAll('nav button'))
          .find((b) => b.textContent && b.textContent.includes('Tasks'))
          ?.click()
      `);
      await waitFor(() => cdp.eval<boolean>(`document.body.innerText.includes('Delegate work to Steward')`));

      // Wait briefly to ensure /ws/events snapshot has completed
      await new Promise((r) => setTimeout(r, 150));

      // Capture navigation count so we PROVE zero page reloads happened during live updates
      const navMarker = await cdp.eval<string>(`(window.__stewardNoReloadToken = 'alive_' + Date.now())`);

      // STEP 1: Create task on host -> must appear LIVE at 0% on the 390px phone Tasks screen WITHOUT refresh!
      const created = await host.tasks.createTask({
        title: 'Redesign host-html dashboard',
        windowId: win.id,
        windowApp: win.app,
        projectPath: win.projectPath,
        acceptanceCriteria: ['Redesign host-html', 'Verify 390px mobile UI'],
      });

      const initialCard = await waitFor(() =>
        cdp.eval<{ status: string; progress: string; text: string } | null>(`(() => {
          const el = document.querySelector('[data-task-card="${created.shortId}"]');
          if (!el) return null;
          return {
            status: el.getAttribute('data-task-status') || '',
            progress: el.getAttribute('data-task-progress') || '',
            text: el.textContent || '',
          };
        })()`),
      );
      expect(initialCard.status).toBe('active');
      expect(initialCard.progress).toBe('0');
      expect(initialCard.text).toContain('Redesign host-html dashboard');

      // STEP 2: Coding agent starts working -> must update LIVE (> 0%) on 390px Tasks card WITHOUT refresh!
      host.tasks.onWindowRelayed(win.id, 'Redesign host-html dashboard and verify mobile layout');
      const midCard = await waitFor(() =>
        cdp.eval<{ status: string; progress: number; text: string } | null>(`(() => {
          const el = document.querySelector('[data-task-card="${created.shortId}"]');
          if (!el) return null;
          const p = Number(el.getAttribute('data-task-progress') || '0');
          if (p <= 0) return null;
          return { status: el.getAttribute('data-task-status') || '', progress: p, text: el.textContent || '' };
        })()`),
      );
      expect(midCard.progress).toBeGreaterThanOrEqual(20);
      expect(midCard.text).toContain(`${midCard.progress}%`);

      // STEP 3: Coding agent finishes work in its chat -> task updates LIVE to Completed / 100% WITHOUT refresh!
      win.status = 'idle';
      win.oneLineStatus = 'All unit tests passing.';
      host.tasks.onWindowOutputObserved(
        win,
        {
          windowId: win.id,
          app: win.app,
          title: win.title,
          markdown: 'Redesign host-html done. Verify 390px mobile UI done. All unit tests passing.',
          rawText: 'Redesign host-html done. Verify 390px mobile UI done. All unit tests passing.',
          source: 'dom',
          capturedAt: new Date().toISOString(),
          status: 'idle',
          oneLineStatus: 'All unit tests passing.',
          contentHash: 'e2e-done-hash-live',
        },
        'watch_reply',
      );

      // Active list clears & Done segment badge flips to 1 LIVE without refresh!
      await waitFor(
        () =>
          cdp.eval<boolean>(`(() => {
            const doneTab = Array.from(document.querySelectorAll('[role="tab"]'))
              .find((el) => el.textContent && el.textContent.includes('Done'));
            return Boolean(doneTab && doneTab.textContent && doneTab.textContent.includes('1'));
          })()`),
        8000,
      );

      // Click Done tab and verify T1 shows Completed · 100% live!
      await cdp.eval(`
        Array.from(document.querySelectorAll('[role="tab"]'))
          .find((el) => el.textContent && el.textContent.includes('Done'))
          ?.click()
      `);
      const doneCard = await waitFor(() =>
        cdp.eval<{ status: string; progress: string; text: string } | null>(`(() => {
          const el = document.querySelector('[data-task-card="${created.shortId}"]');
          if (!el) return null;
          return {
            status: el.getAttribute('data-task-status') || '',
            progress: el.getAttribute('data-task-progress') || '',
            text: el.textContent || '',
          };
        })()`),
      );
      expect(doneCard.status).toBe('completed');
      expect(doneCard.progress).toBe('100');
      expect(doneCard.text).toContain('100%');

      // Also tap into Task Detail and verify 100% & Completed live, and check zero horizontal overflow at 390px
      await cdp.eval(`document.querySelector('[data-task-card="${created.shortId}"]')?.click()`);
      const detailLive = await waitFor(() =>
        cdp.eval<{ status: string; progress: string } | null>(`(() => {
          const st = document.querySelector('[data-task-detail-status]');
          const pr = document.querySelector('[data-task-detail-progress]');
          if (!st || !pr) return null;
          return {
            status: st.getAttribute('data-task-detail-status') || '',
            progress: pr.getAttribute('data-task-detail-progress') || '',
          };
        })()`),
      );
      expect(detailLive.status).toBe('completed');
      expect(detailLive.progress).toBe('100');

      const finalOverflow = await cdp.eval<{ scrollWidth: number; token: string }>(
        `({ scrollWidth: document.documentElement.scrollWidth, token: window.__stewardNoReloadToken })`,
      );
      expect(finalOverflow.scrollWidth).toBeLessThanOrEqual(390);
      expect(finalOverflow.token).toBe(navMarker); // PROVES zero manual/automatic page reloads!

      // Back to Tasks -> Now (Glance) -> verify Glance window row shows live Completed task badge!
      await cdp.eval(`document.querySelector('button[aria-label="Back to Tasks"]')?.click()`);
      await waitFor(() =>
        cdp.eval<boolean>(`Array.from(document.querySelectorAll('nav button')).some((b) => b.textContent && b.textContent.includes('Now'))`),
      );
      await cdp.eval(`
        Array.from(document.querySelectorAll('nav button'))
          .find((b) => b.textContent && b.textContent.includes('Now'))
          ?.click()
      `);
      const glanceBadge = await waitFor(() =>
        cdp.eval<{ status: string; progress: string } | null>(`(() => {
          const el = document.querySelector('[data-glance-task="${created.shortId}"]');
          if (!el) return null;
          return {
            status: el.getAttribute('data-glance-task-status') || '',
            progress: el.getAttribute('data-glance-task-progress') || '',
          };
        })()`),
      );
      expect(glanceBadge.status).toBe('completed');
      expect(glanceBadge.progress).toBe('100');

      // Tap into Window Detail and verify managedTask banner shows Done · 100% live!
      await cdp.eval(`document.querySelector('[data-glance-task="${created.shortId}"]')?.closest('button')?.click()`);
      const winBanner = await waitFor(() =>
        cdp.eval<{ status: string; progress: string } | null>(`(() => {
          const el = document.querySelector('[data-window-managed-task="${created.shortId}"]');
          if (!el) return null;
          return {
            status: el.getAttribute('data-window-managed-status') || '',
            progress: el.getAttribute('data-window-managed-progress') || '',
          };
        })()`),
      );
      expect(winBanner.status).toBe('completed');
      expect(winBanner.progress).toBe('100');

      const afterGlanceToken = await cdp.eval<string>(`window.__stewardNoReloadToken`);
      expect(afterGlanceToken).toBe(navMarker);
    } finally {
      cdp.close();
    }
  }, 25_000);
});
