import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, WindowEntry } from '@steward/shared';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/server.js';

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

describe('Per-Task Threads, Persistent Channel History & Resource Coordination', () => {
  it('persists chat history per channel across restarts and routes autonomous task check-ins to task:<id>', async () => {
    const homeDir = await makeTempDir('steward-task-threads-');
    const host1 = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host1);
    host1.control.resume('test');

    const t1 = await host1.tasks.createTask({
      title: 'Refactor auth flow',
      objective: 'Update WebAuthn passkeys and tests',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });

    host1.tasks.setCallbacks({
      executeTaskCheck: async () => ({
        markdown: 'Auth unit tests are passing; moving to token migration.',
        directive: {
          decision: 'Proceed to migration',
          actionTaken: 'Verified 12/12 unit tests',
          summary: '12/12 unit tests passing.',
          progress: 55,
          status: 'active',
          notifyUser: true,
        },
      }),
    });

    const checked = await host1.tasks.runCheck(t1.id, 'manual');
    expect(checked?.progress).toBe(55);

    // Autonomous check-in goes to task:<id>, NOT spamming general!
    const taskMsgs = host1.agent.getChatHistory(`task:${t1.id}`);
    const generalMsgs = host1.agent.getChatHistory('general');
    expect(taskMsgs.some((m) => m.markdown.includes('Auth unit tests are passing'))).toBe(true);
    expect(generalMsgs.some((m) => m.markdown.includes('Auth unit tests are passing'))).toBe(false);

    // Mirror note + separate general message persist independently
    host1.agent.appendMessage({
      id: 'gen_msg_1',
      channel: 'general',
      role: 'user',
      markdown: 'Catch me up on everything',
      timestamp: new Date().toISOString(),
    });
    host1.agent.appendTaskMirrorNote(t1.id, 'Updated from General Chat: Use 10m challenge TTL');

    // Allow async disk writes to flush
    await new Promise((r) => setTimeout(r, 80));
    await host1.close();
    runtimes.pop();

    // Cold-boot a second host on the same homeDir -> both channels restored cleanly!
    const host2 = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host2);

    const restoredTaskMsgs = host2.agent.getChatHistory(`task:${t1.id}`);
    const restoredGeneralMsgs = host2.agent.getChatHistory('general');
    expect(restoredTaskMsgs.some((m) => m.markdown.includes('Use 10m challenge TTL'))).toBe(true);
    expect(restoredTaskMsgs.some((m) => m.markdown.includes('Auth unit tests are passing'))).toBe(true);
    expect(restoredGeneralMsgs.some((m) => m.markdown.includes('Catch me up on everything'))).toBe(true);
  });

  it('coordinates shared project folder contention, passes handoff notes, and wakes waiting tasks automatically', async () => {
    const homeDir = await makeTempDir('steward-resource-handoff-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');

    const sharedProject = '/Users/test/coding/remote-control';
    const mockWindows: WindowEntry[] = [
      {
        id: 'win-antigravity',
        app: 'Antigravity',
        pid: 101,
        title: 'remote-control',
        projectPath: sharedProject,
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
        focused: true,
        isAgentApp: true,
        agentKind: 'antigravity',
        status: 'idle',
        oneLineStatus: 'Ready',
        lastChangedAt: new Date().toISOString(),
        readerSource: 'accessibility',
        needsAttention: false,
      },
      {
        id: 'win-terminal',
        app: 'Terminal',
        pid: 102,
        title: 'zsh — remote-control',
        projectPath: sharedProject,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        focused: false,
        isAgentApp: true,
        agentKind: 'terminal',
        status: 'idle',
        oneLineStatus: 'Ready',
        lastChangedAt: new Date().toISOString(),
        readerSource: 'terminal',
        needsAttention: false,
      },
    ];

    vi.spyOn(host.inventory, 'getWindows').mockImplementation(() => mockWindows);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => mockWindows.find((w) => w.id === id));
    vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue({
      windowId: 'win-antigravity',
      app: 'Antigravity',
      title: 'remote-control',
      markdown: 'Ready',
      rawText: 'Ready',
      source: 'accessibility',
      capturedAt: new Date().toISOString(),
      status: 'idle',
      oneLineStatus: 'Ready',
      contentHash: 'h1',
    });
    vi.spyOn(host.relay, 'relayToWindow').mockImplementation(async (windowId, message) => ({
      delivered: true,
      windowId,
      app: mockWindows.find((w) => w.id === windowId)?.app ?? 'App',
      message,
    }));

    const receivedHandoffs: Array<{ taskShortId: string; trigger: string; note?: string }> = [];

    host.tasks.setCallbacks({
      executeTaskCheck: async (ctx) => {
        receivedHandoffs.push({
          taskShortId: ctx.task.shortId,
          trigger: ctx.triggerReason,
          note: ctx.recentHandoffNote?.note,
        });
        if (ctx.task.shortId === 'T1') {
          return {
            markdown: 'Editing AuthGate.tsx on feat/auth.',
            directive: {
              decision: 'Start auth edits',
              actionTaken: 'Relayed prompt to Antigravity',
              summary: 'Committed AuthGate.tsx on feat/auth; dev server running on 5173.',
              progress: 50,
              status: 'active',
              relayInstruction: {
                windowId: 'win-antigravity',
                message: 'Update AuthGate.tsx',
              },
            },
          };
        }
        return {
          markdown: 'Picked up after handoff and finished bundle audit.',
          directive: {
            decision: 'Completed after handoff',
            actionTaken: 'Ran bundle check',
            summary: 'Bundle audit complete.',
            progress: 100,
            status: 'completed',
          },
        };
      },
    });

    // Two tasks in DIFFERENT windows but sharing the SAME project folder
    const t1 = await host.tasks.createTask({
      title: 'Auth refactor',
      windowId: 'win-antigravity',
      projectPath: sharedProject,
      priority: 'high',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });
    const t2 = await host.tasks.createTask({
      title: 'Bundle audit',
      windowId: 'win-terminal',
      projectPath: sharedProject,
      priority: 'normal',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });

    // 1. T1 acquires the shared project folder via relay
    await host.tasks.runCheck(t1.id, 'manual');

    // 2. T2 attempts to run -> cleanly detects project contention and waits on T1!
    const t2Waiting = await host.tasks.runCheck(t2.id, 'scheduled');
    expect(t2Waiting?.waitingOnTaskId).toBe(t1.id);
    expect(t2Waiting?.waitingOnTaskShortId).toBe('T1');
    expect(t2Waiting?.waitingOnReason).toContain('remote-control');

    // 3. T1 completes -> releases shared project and AUTOMATICALLY wakes T2 with T1's handoff note!
    await host.tasks.completeTask(t1.id, 'Finished AuthGate.tsx on feat/auth; dev server on 5173');

    // Wait briefly for the 40ms event-driven automatic wakeup check to finish
    await new Promise((r) => setTimeout(r, 150));

    const t2After = host.tasks.get(t2.id);
    expect(t2After?.waitingOnTaskId).toBeUndefined();
    expect(t2After?.status).toBe('completed');
    const wakeupCall = receivedHandoffs.find((h) => h.taskShortId === 'T2');
    expect(wakeupCall?.trigger).toBe('resource_freed');
    expect(wakeupCall?.note).toContain('AuthGate.tsx');
  });

  it('mirrors /api/tasks/:id/answer decisions into the task thread and marks interactive prompt answered', async () => {
    const homeDir = await makeTempDir('steward-task-answer-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');

    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '123456' });
    const token = pairRes.body.token as string;

    const t1 = await host.tasks.createTask({
      title: 'Passkey migration',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });

    host.tasks.setCallbacks({
      executeTaskCheck: async () => ({
        markdown: 'Need your decision on passkey tokens.',
        directive: {
          decision: 'Ask user',
          actionTaken: 'Escalated',
          summary: 'Waiting on token policy',
          progress: 60,
          status: 'waiting_user',
          userQuestion: {
            question: 'Migrate existing tokens?',
            multiSelect: false,
            allowCustom: true,
            options: [
              { id: 'auto', label: 'Auto-migrate', recommended: true },
              { id: 'reauth', label: 'Require re-auth' },
            ],
          },
        },
      }),
    });

    await host.tasks.runCheck(t1.id, 'manual');

    const ansRes = await request(host.app)
      .post(`/api/tasks/${encodeURIComponent(t1.id)}/answer`)
      .set('Authorization', `Bearer ${token}`)
      .send({ selectedOptionIds: ['auto'], runImmediately: false });
    expect(ansRes.status).toBe(200);

    const threadRes = await request(host.app)
      .get(`/api/chat?channel=${encodeURIComponent(`task:${t1.id}`)}`)
      .set('Authorization', `Bearer ${token}`);
    expect(threadRes.status).toBe(200);
    const msgs = threadRes.body.messages as ChatMessage[];
    expect(msgs.some((m) => m.interactivePrompt?.answered === true)).toBe(true);
    expect(msgs.some((m) => m.role === 'user' && m.markdown.includes('Auto-migrate'))).toBe(true);
  });
});
