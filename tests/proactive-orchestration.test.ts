import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  parseAgentDirectives,
  sanitizeStreamingDirectives,
  type AgentTask,
  type ChatMessage,
  type WindowEntry,
} from '../packages/shared/src/index.js';
import {
  createStewardHost,
  parseScheduleIntent,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Proactive Agent Directives & Schedule Routing', () => {
  it('parses and strips Claude-style questions, suggestions, alerts, task actions, and check results', () => {
    const raw = [
      'I took ownership of the game design and spotted one failing physics test.',
      '',
      '[STEWARD_ALERTS][{"severity":"blocker","title":"Physics test failing","detail":"collision.test.ts failed on CI","suggestedLabel":"Fix collision test","suggestedPrompt":"Tell Cursor to fix collision.test.ts"}][/STEWARD_ALERTS]',
      '[STEWARD_TASK_ACTION]{"action":"create","title":"Complete game design","objective":"Finish mechanics & tests","windowApp":"Cursor","intervalMinutes":10,"milestones":["Core loop","Unit tests"],"priority":"high"}[/STEWARD_TASK_ACTION]',
      '[STEWARD_QUESTION]{"question":"Which combat style should we prioritize first?","multiSelect":false,"options":[{"id":"turn","label":"Turn-based tactics","recommended":true},{"id":"realtime","label":"Real-time action"}]}[/STEWARD_QUESTION]',
      '[STEWARD_SUGGESTIONS][{"label":"Inspect Cursor output","prompt":"Read Cursor window output"}][/STEWARD_SUGGESTIONS]',
    ].join('\n');

    const parsed = parseAgentDirectives(raw);
    expect(parsed.cleanMarkdown).toBe('I took ownership of the game design and spotted one failing physics test.');
    expect(parsed.proactiveAlerts).toHaveLength(1);
    expect(parsed.proactiveAlerts[0].severity).toBe('blocker');
    expect(parsed.taskActions).toHaveLength(1);
    expect(parsed.taskActions[0].action).toBe('create');
    expect(parsed.taskActions[0].intervalMinutes).toBe(10);
    expect(parsed.interactivePrompt?.question).toContain('combat style');
    expect(parsed.interactivePrompt?.options).toHaveLength(2);
    expect(parsed.interactivePrompt?.options[0].recommended).toBe(true);
    expect(parsed.suggestedActions).toHaveLength(1);

    // Partial streaming directive must be sanitized so users never see raw JSON mid-stream
    const partial = 'Working on it now.\n\n[STEWARD_QUESTION]{"question":"Pick one","opt';
    expect(sanitizeStreamingDirectives(partial)).toBe('Working on it now.');
  });

  it('does not hijack delegated autonomous objectives with simple reminder regex', () => {
    expect(parseScheduleIntent("Keep working on this game design until it's complete every 15 minutes")).toBeNull();
    expect(parseScheduleIntent('Check #T1 every 5 minutes')).toBeNull();
    expect(parseScheduleIntent('Take ownership of auth refactor and drive it to completion')).toBeNull();
    // Standard explicit reminders still work
    expect(parseScheduleIntent('check the build every 15 minutes')).not.toBeNull();
  });
});

describe('Autonomous Task Ownership, Multi-Window Orchestration & Interactive Conversations', () => {
  it('delegates objectives from chat, renders selectable options, persists answers, and updates tasks via #T1 references', async () => {
    const homeDir = await makeTempDir('steward-proactive-chat-');
    const mockBin = path.join(homeDir, 'mock-proactive-claude.cjs');
    await fs.writeFile(
      mockBin,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'const sysIdx = args.indexOf("--append-system-prompt");',
        'const sysPrompt = sysIdx >= 0 ? args[sysIdx + 1] : "";',
        'const prompt = fs.readFileSync(0, "utf8").trim();',
        'let out = "Understood.";',
        'if (prompt.includes("game design")) {',
        '  out = [',
        '    "I will take full ownership of completing your game design in Cursor and monitor it every 10 minutes.",',
        '    \'[STEWARD_TASK_ACTION]{"action":"create","title":"Complete game design","objective":"Iterate on mechanics and tests until complete","instructions":"Drive Cursor through design, implementation, and tests","windowApp":"Cursor","intervalMinutes":10,"milestones":["Core loop","Enemy AI","Unit tests"],"priority":"high"}[/STEWARD_TASK_ACTION]\',',
        '    \'[STEWARD_QUESTION]{"question":"Which pillar should I drive first?","context":"Helps prioritize the next Cursor milestone","multiSelect":false,"options":[{"id":"loop","label":"Core combat loop","description":"Playable vertical slice","recommended":true},{"id":"ai","label":"Enemy AI behaviors","description":"Boss & patrol state machines"}]}[/STEWARD_QUESTION]\',',
        '    \'[STEWARD_SUGGESTIONS][{"label":"Check Cursor status","prompt":"Inspect Cursor output"}][/STEWARD_SUGGESTIONS]\',',
        '  ].join("\\n\\n");',
        '} else if (prompt.includes("Core combat loop")) {',
        '  const sawT1 = sysPrompt.includes("[T1]");',
        '  out = [',
        '    sawT1 ? "Updated #T1 to prioritize the core combat loop first." : "Missing T1 context",',
        '    \'[STEWARD_TASK_ACTION]{"action":"update","taskRef":"T1","instructions":"Prioritize core combat loop vertical slice first, then enemy AI.","intervalMinutes":5}[/STEWARD_TASK_ACTION]\',',
        '  ].join("\\n\\n");',
        '} else if (prompt.includes("pause #T1")) {',
        '  const hasRef = sysPrompt.includes("(REFERENCED)");',
        '  out = [',
        '    hasRef ? "Paused #T1 as requested." : "Could not find reference",',
        '    \'[STEWARD_TASK_ACTION]{"action":"pause","taskRef":"T1","note":"Paused by user in chat"}[/STEWARD_TASK_ACTION]\',',
        '  ].join("\\n\\n");',
        '}',
        'console.log(JSON.stringify({ type: "result", result: out }));',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.control.pause('test');

    const { port } = await host.listen();
    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '123456' });
    const token = pairRes.body.token as string;

    const wsTaskEvents: AgentTask[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=${encodeURIComponent(token)}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      const ev = JSON.parse(raw.toString('utf8')) as { type: string; payload: unknown };
      if (ev.type === 'task_updated') wsTaskEvents.push(ev.payload as AgentTask);
    });

    // 1. User delegates an entire objective in chat
    const chatRes = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: "Keep working on this game design until it's complete", channel: 'general', async: false });
    expect(chatRes.status).toBe(200);
    const reply = chatRes.body as ChatMessage;
    expect(reply.markdown).toContain('full ownership');
    expect(reply.markdown).not.toContain('[STEWARD_');
    expect(reply.interactivePrompt?.question).toContain('Which pillar');
    expect(reply.interactivePrompt?.options).toHaveLength(2);
    expect(reply.suggestedActions).toHaveLength(1);
    expect(reply.taskUpdates).toHaveLength(1);
    expect(reply.taskUpdates![0].shortId).toBe('T1');
    expect(reply.taskUpdates![0].action).toBe('created');

    // Verify task persisted & broadcast
    const tasksRes = await request(host.app).get('/api/tasks').set('Authorization', `Bearer ${token}`);
    expect(tasksRes.status).toBe(200);
    expect(tasksRes.body.tasks).toHaveLength(1);
    expect(tasksRes.body.tasks[0].shortId).toBe('T1');
    expect(tasksRes.body.tasks[0].milestones).toHaveLength(3);

    // 2. User taps selectable option ("Core combat loop")
    const answerRes = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: 'Core combat loop',
        channel: 'general',
        async: false,
        replyToMessageId: reply.id,
        selectedOptionIds: ['loop'],
        taskContextId: reply.taskUpdates![0].taskId,
      });
    expect(answerRes.status).toBe(200);
    expect(answerRes.body.markdown).toContain('Updated #T1');

    // Original question card should now be marked answered in chat history
    const histRes = await request(host.app).get('/api/chat?channel=general').set('Authorization', `Bearer ${token}`);
    const origMsg = (histRes.body.messages as ChatMessage[]).find((m) => m.id === reply.id);
    expect(origMsg?.interactivePrompt?.answered).toBe(true);
    expect(origMsg?.interactivePrompt?.selectedOptionIds).toEqual(['loop']);

    // Task #T1 schedule updated to 5m & instructions updated
    const t1After = host.tasks.get('T1');
    expect(t1After?.schedule.intervalMinutes).toBe(5);
    expect(t1After?.instructions).toContain('vertical slice');

    // 3. User references #T1 naturally to pause it
    const pauseChatRes = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'Please pause #T1 for now', channel: 'general', async: false });
    expect(pauseChatRes.status).toBe(200);
    expect(pauseChatRes.body.markdown).toContain('Paused #T1');
    expect(host.tasks.get('T1')?.status).toBe('paused');
    expect(wsTaskEvents.some((t) => t.shortId === 'T1')).toBe(true);

    ws.close();
  });

  it('coordinates multiple tasks in the same window + across multiple windows, relays instructions, escalates questions, and drives to completion', async () => {
    const homeDir = await makeTempDir('steward-multi-window-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');

    // Mock two live coding agent windows (Cursor + Antigravity)
    const mockWindows: WindowEntry[] = [
      {
        id: 'mac-101',
        app: 'Cursor',
        pid: 101,
        title: 'game-project',
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
        focused: true,
        isAgentApp: true,
        agentKind: 'cursor',
        status: 'idle',
        oneLineStatus: 'Ready for next prompt',
        lastChangedAt: new Date().toISOString(),
        readerSource: 'accessibility',
        needsAttention: false,
      },
      {
        id: 'mac-202',
        app: 'Antigravity',
        pid: 202,
        title: 'backend-api',
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
        focused: false,
        isAgentApp: true,
        agentKind: 'antigravity',
        status: 'idle',
        oneLineStatus: 'Tests passed',
        lastChangedAt: new Date().toISOString(),
        readerSource: 'dom',
        needsAttention: false,
      },
    ];

    vi.spyOn(host.inventory, 'getWindows').mockImplementation(() => mockWindows);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => mockWindows.find((w) => w.id === id));
    vi.spyOn(host.inventory, 'findWindowByApp').mockImplementation((app) =>
      mockWindows.find((w) => w.app.toLowerCase().includes(app.toLowerCase())),
    );
    vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue({
      windowId: 'mac-101',
      app: 'Cursor',
      title: 'game-project',
      markdown: 'Implemented combat loop skeleton.',
      rawText: 'Implemented combat loop skeleton.',
      source: 'accessibility',
      capturedAt: new Date().toISOString(),
      status: 'idle',
      oneLineStatus: 'Ready',
      contentHash: 'hash1',
    });

    const relayedMessages: Array<{ windowId: string; message: string }> = [];
    vi.spyOn(host.relay, 'runIdeQuickAction').mockImplementation(async (windowId, params) => {
      const win = mockWindows.find((w) => w.id === windowId);
      return {
        ok: true,
        verified: true,
        action: params.action,
        adapter: win?.agentKind ?? 'cursor',
        panel: params.panel,
        windowId,
        app: win?.app ?? 'Cursor',
        selectedChat: params.chatTitle,
      };
    });
    vi.spyOn(host.relay, 'relayToWindow').mockImplementation(async (windowId, message) => {
      relayedMessages.push({ windowId, message });
      // Mark window as actively working once relayed
      const win = mockWindows.find((w) => w.id === windowId);
      if (win) win.status = 'working';
      return {
        delivered: true,
        windowId,
        app: win?.app ?? 'Unknown',
        message,
      };
    });

    // Mock autonomous check execution callback
    let t3Step = 0;
    host.tasks.setCallbacks({
      executeTaskCheck: async (ctx) => {
        if (ctx.task.shortId === 'T1') {
          return {
            markdown: 'Verified skeleton; instructing Cursor to add damage calculation tests.',
            directive: {
              decision: 'Core skeleton ready; need damage tests next',
              actionTaken: 'Instructed Cursor to write damage unit tests',
              summary: 'Core loop done, now adding damage unit tests.',
              progress: 50,
              status: 'active',
              completedMilestones: ['Core loop'],
              nextPlannedAction: 'Verify damage tests pass',
              nextCheckInMinutes: 5,
              relayInstruction: {
                windowId: 'mac-101',
                message: 'Add comprehensive unit tests for combat damage calculation and run vitest.',
              },
            },
          };
        }
        if (ctx.task.shortId === 'T3') {
          t3Step += 1;
          if (t3Step === 1) {
            return {
              markdown: 'Need quick decision on auth token TTL before finishing.',
              directive: {
                decision: 'Need user confirmation on JWT TTL policy',
                actionTaken: 'Escalated product choice to user',
                summary: 'Waiting on your JWT TTL preference.',
                progress: 75,
                status: 'waiting_user',
                userQuestion: {
                  question: 'What JWT expiration should backend-api use?',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { id: '15m', label: '15 min + refresh token', recommended: true },
                    { id: '24h', label: '24h single token' },
                  ],
                },
              },
            };
          }
          return {
            markdown: 'Applied 15m TTL with refresh rotation and all API tests are green.',
            directive: {
              decision: 'All acceptance criteria verified',
              actionTaken: 'Verified passing tests',
              summary: 'Backend auth refactor complete and verified.',
              progress: 100,
              status: 'completed',
              blocker: null,
            },
          };
        }
        return {
          markdown: 'Checked.',
          directive: {
            decision: 'Reviewed',
            actionTaken: 'Inspected',
            summary: 'Checked ok.',
          },
        };
      },
    });

    // Create 2 tasks on SAME window (Cursor mac-101), each with its own bound chat + 1 task on DIFFERENT window (Antigravity mac-202)
    const t1 = await host.tasks.createTask({
      title: 'Game combat loop',
      windowId: 'mac-101',
      chatTitle: 'Game combat loop',
      priority: 'high',
      milestones: ['Core loop', 'Damage tests'],
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });
    const t2 = await host.tasks.createTask({
      title: 'Game sound effects',
      windowId: 'mac-101',
      chatTitle: 'Game sound effects',
      priority: 'normal',
      schedule: { mode: 'interval', intervalMinutes: 10 },
    });
    const t3 = await host.tasks.createTask({
      title: 'Backend auth refactor',
      windowId: 'mac-202',
      priority: 'high',
      schedule: { mode: 'interval', intervalMinutes: 15 },
    });

    // Verify same-window queue positions vs dedicated window
    expect(host.tasks.get(t1.id)?.queuePosition).toBe(1);
    expect(host.tasks.get(t2.id)?.queuePosition).toBe(2);
    expect(host.tasks.get(t3.id)?.queuePosition).toBeUndefined();

    // 1. Run check on #T1 -> relays to Cursor (marking Cursor status = 'working' owned by #T1)
    const t1Checked = await host.tasks.runCheck(t1.id, 'manual');
    expect(t1Checked?.progress).toBe(50);
    expect(t1Checked?.milestones[0].done).toBe(true);
    expect(t1Checked?.activity.some((a) => a.kind === 'instructed_window')).toBe(true);
    expect(relayedMessages).toHaveLength(1);
    expect(relayedMessages[0].windowId).toBe('mac-101');

    // 2. Now try running #T2 on the SAME Cursor window while Cursor is busy with #T1 -> must politely defer!
    const t2Deferred = await host.tasks.runCheck(t2.id, 'scheduled');
    expect(t2Deferred?.lastSummary).toContain('Waiting for Cursor to finish T1');
    expect(relayedMessages).toHaveLength(1); // Did NOT clobber Cursor!

    // 3. Meanwhile, #T3 on Antigravity runs completely independently and escalates a selectable question!
    const t3Escalated = await host.tasks.runCheck(t3.id, 'manual');
    expect(t3Escalated?.status).toBe('waiting_user');
    expect(t3Escalated?.pendingQuestion?.options).toHaveLength(2);

    // 4. User answers #T3's question via REST API -> resumes & completes!
    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '123456' });
    const token = pairRes.body.token as string;

    const ansRes = await request(host.app)
      .post(`/api/tasks/${encodeURIComponent(t3.id)}/answer`)
      .set('Authorization', `Bearer ${token}`)
      .send({ selectedOptionIds: ['15m'], runImmediately: false });
    expect(ansRes.status).toBe(200);
    expect(ansRes.body.status).toBe('active');
    expect(ansRes.body.instructions).toContain('15 min + refresh token');

    const t3Done = await host.tasks.runCheck(t3.id, 'user_answered');
    expect(t3Done?.status).toBe('completed');
    expect(t3Done?.progress).toBe(100);
    expect(t3Done?.schedule.enabled).toBe(false);

    // 5. Verify full schedule control API (create -> patch pause -> patch resume -> delete)
    const schedCreate = await request(host.app)
      .post('/api/schedules')
      .set('Authorization', `Bearer ${token}`)
      .send({ label: 'Check build', prompt: 'check build', kind: 'cron', cron: '*/20 * * * *' });
    expect(schedCreate.status).toBe(201);
    expect(schedCreate.body.nextRunAt).toBeTruthy();

    const schedPatch = await request(host.app)
      .patch(`/api/schedules/${encodeURIComponent(schedCreate.body.id)}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ enabled: false });
    expect(schedPatch.status).toBe(200);
    expect(schedPatch.body.enabled).toBe(false);
    expect(schedPatch.body.nextRunAt).toBeUndefined();

    // 6. Verify delete task API
    const delRes = await request(host.app)
      .delete(`/api/tasks/${encodeURIComponent(t2.id)}`)
      .set('Authorization', `Bearer ${token}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.deleted).toBe(true);
    expect(host.tasks.get(t2.id)).toBeUndefined();
  });

  it('enforces mobile-only PWA rules across new proactive UI components', async () => {
    const pwaFiles = [
      'packages/pwa/src/components/InteractiveCards.tsx',
      'packages/pwa/src/components/TasksView.tsx',
      'packages/pwa/src/components/TaskDetailView.tsx',
      'packages/pwa/src/components/GeneralChat.tsx',
    ];
    for (const rel of pwaFiles) {
      const content = await fs.readFile(path.resolve(process.cwd(), rel), 'utf8');
      expect(content).not.toMatch(/\b(?:md|lg|xl|2xl):/);
      expect(content).not.toMatch(/\bwindow\.(?:confirm|prompt)\(/);
    }
  });
});
