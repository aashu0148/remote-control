import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { ChatMessage, StructuredOutput, WindowEntry } from '@steward/shared';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/server.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createGitRepoWithOrigin(): Promise<{ repoDir: string; originDir: string }> {
  const originDir = await makeTempDir('steward-recheck-origin-');
  const repoDir = await makeTempDir('steward-recheck-repo-');

  await execFileAsync('git', ['init', '--bare', '--initial-branch=main'], { cwd: originDir });
  await execFileAsync('git', ['init', '--initial-branch=main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@steward.local'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Steward Test'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# test repo\n', 'utf8');
  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'chore: init'], { cwd: repoDir });
  await execFileAsync('git', ['remote', 'add', 'origin', originDir], { cwd: repoDir });
  await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: repoDir });

  return { repoDir, originDir };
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

describe('Pending Item Live-State Recheck & Auto-Resolution', () => {
  it('auto-completes a commit & push task only after user both commits and pushes to origin, and broadcasts over WS', async () => {
    const homeDir = await makeTempDir('steward-recheck-home-');
    const { repoDir } = await createGitRepoWithOrigin();

    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    const { url } = await host.listen();
    host.control.resume('test');
    const cookie = await pairAndGetCookie(host);

    // Dirty the repo
    await fs.writeFile(path.join(repoDir, 'feature.ts'), 'export const ok = true;\n', 'utf8');

    const t1 = await host.tasks.createTask({
      title: 'Commit and push feature.ts',
      objective: 'Commit and push pending changes in test repo',
      projectPath: repoDir,
    });

    const invokeCliSpy = vi.spyOn(host.agent, 'invokeClaudeCli');
    host.tasks.setCallbacks({
      executeTaskCheck: async () => ({
        markdown: 'Ready to commit and push `feature.ts`.',
        directive: {
          decision: 'Ask user before committing and pushing',
          actionTaken: 'Checked git status',
          summary: 'Waiting for your confirmation to commit and push',
          progress: 90,
          status: 'waiting_user',
          userQuestion: {
            question: 'Commit and push these files?',
            multiSelect: false,
            allowCustom: true,
            options: [
              { id: 'yes', label: 'Commit & push', recommended: true },
              { id: 'no', label: 'Not now' },
            ],
          },
        },
      }),
    });
    await host.tasks.runCheck(t1.id, 'manual');
    expect(host.tasks.get(t1.id)?.status).toBe('waiting_user');

    // 1. While files are still dirty, recheck keeps it pending
    const r1 = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'all', force: true });
    expect(r1.status).toBe(200);
    expect(r1.body.resolved).toHaveLength(0);
    expect(host.tasks.get(t1.id)?.status).toBe('waiting_user');

    // 2. User commits locally, but hasn't pushed yet -> HEAD is ahead of origin -> still pending!
    await execFileAsync('git', ['add', 'feature.ts'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'feat: add feature.ts'], { cwd: repoDir });

    const r2 = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'all', force: true });
    expect(r2.status).toBe(200);
    expect(r2.body.resolved).toHaveLength(0);
    expect(host.tasks.get(t1.id)?.status).toBe('waiting_user');

    // Connect a WS client to confirm progressive live broadcast when resolved
    const wsUrl = url.replace(/^http/, 'ws') + '/ws/events';
    const wsEvents: Array<{ type: string; payload: unknown }> = [];
    const ws = new WebSocket(wsUrl, { headers: { Cookie: cookie } });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (data) => {
      try {
        wsEvents.push(JSON.parse(data.toString('utf8')));
      } catch {
        // ignore
      }
    });

    // 3. User pushes to origin by hand -> HEAD now matches origin/main & tree is clean!
    await execFileAsync('git', ['push', 'origin', 'main'], { cwd: repoDir });

    const r3 = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'all', force: true });
    expect(r3.status).toBe(200);
    expect(r3.body.resolved.some((x: { kind: string; id: string }) => x.kind === 'task' && x.id === t1.id)).toBe(true);

    // Zero LLM calls used
    expect(invokeCliSpy).not.toHaveBeenCalled();

    const fresh = host.tasks.get(t1.id)!;
    expect(fresh.status).toBe('completed');
    expect(fresh.progress).toBe(100);
    expect(fresh.pendingQuestion).toBeUndefined();
    expect(fresh.lastSummary).toMatch(/^Done by you/i);

    // Thread interactive prompt was also marked answered
    const threadMsgs = host.agent.getChatHistory(`task:${t1.id}`);
    const promptMsg = threadMsgs.find((m) => m.interactivePrompt);
    expect(promptMsg?.interactivePrompt?.answered).toBe(true);
    expect(promptMsg?.interactivePrompt?.customAnswer).toMatch(/^Done by you/i);

    // WS received task_updated & chat_message
    await new Promise((r) => setTimeout(r, 80));
    expect(wsEvents.some((e) => e.type === 'task_updated')).toBe(true);
    expect(wsEvents.some((e) => e.type === 'chat_message')).toBe(true);
    ws.close();
  });

  it('auto-answers a General Chat commit question when mentioned file is committed (even with unrelated untracked file)', async () => {
    const homeDir = await makeTempDir('steward-recheck-chat-home-');
    const { repoDir } = await createGitRepoWithOrigin();

    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    const cookie = await pairAndGetCookie(host);

    await fs.writeFile(path.join(repoDir, 'app.ts'), 'export const x = 1;\n', 'utf8');

    const promptMsg: ChatMessage = {
      id: 'msg_commit_q_1',
      channel: 'general',
      role: 'steward',
      markdown: `I found uncommitted edits to \`app.ts\` in ${repoDir}.`,
      timestamp: new Date().toISOString(),
      interactivePrompt: {
        id: 'q_commit_1',
        question: 'Commit `app.ts`?',
        multiSelect: false,
        allowCustom: true,
        options: [
          { id: 'yes', label: 'Commit now', recommended: true },
          { id: 'no', label: 'Skip' },
        ],
        askedAt: new Date().toISOString(),
      },
    };
    host.agent.appendMessage(promptMsg);

    // Before commit -> remains unanswered
    const before = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'all', channels: ['general'], force: true });
    expect(before.status).toBe(200);
    expect(before.body.resolved).toHaveLength(0);

    // User commits app.ts and leaves an unrelated untracked file around
    await execFileAsync('git', ['add', 'app.ts'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'feat: add app.ts'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'unrelated-scratch.txt'), 'temp\n', 'utf8');

    const after = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'all', channels: ['general'], force: true });
    expect(after.status).toBe(200);
    expect(after.body.resolved.some((r: { kind: string; id: string }) => r.kind === 'prompt' && r.id === 'msg_commit_q_1')).toBe(true);

    const updatedMsg = host.agent.getChatHistory('general').find((m) => m.id === 'msg_commit_q_1');
    expect(updatedMsg?.interactivePrompt?.answered).toBe(true);
    expect(updatedMsg?.interactivePrompt?.customAnswer).toMatch(/^Done by you/i);
  });

  it('never falsely resolves an unanswered non-git design question even when repo is clean', async () => {
    const homeDir = await makeTempDir('steward-recheck-nogit-home-');
    const { repoDir } = await createGitRepoWithOrigin();

    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    const cookie = await pairAndGetCookie(host);

    const t1 = await host.tasks.createTask({
      title: 'Choose session database',
      objective: 'Pick backend store for user sessions',
      projectPath: repoDir,
    });
    host.tasks.setCallbacks({
      executeTaskCheck: async () => ({
        markdown: 'Need your architectural choice.',
        directive: {
          decision: 'Need DB choice',
          actionTaken: 'Analyzed options',
          summary: 'Waiting on your choice',
          status: 'waiting_user',
          userQuestion: {
            question: 'Should we use Postgres or SQLite for sessions?',
            multiSelect: false,
            allowCustom: true,
            options: [
              { id: 'pg', label: 'Postgres', recommended: true },
              { id: 'sqlite', label: 'SQLite' },
            ],
          },
        },
      }),
    });
    await host.tasks.runCheck(t1.id, 'manual');

    const res = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'all', force: true });
    expect(res.status).toBe(200);
    expect(res.body.resolved).toHaveLength(0);
    expect(host.tasks.get(t1.id)?.status).toBe('waiting_user');
    expect(host.tasks.get(t1.id)?.pendingQuestion?.question).toContain('Postgres');
  });

  it('auto-resumes a waiting_user task when the bound coding window is actively working again', async () => {
    const homeDir = await makeTempDir('steward-recheck-win-home-');
    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    const cookie = await pairAndGetCookie(host);

    const fakeWin: WindowEntry = {
      id: 'mac-win-42',
      app: 'Cursor',
      pid: 4242,
      title: 'remote-control',
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      focused: true,
      isAgentApp: true,
      agentKind: 'cursor',
      status: 'waiting_for_input',
      oneLineStatus: 'Waiting for approval',
      lastChangedAt: new Date(Date.now() - 60_000).toISOString(),
      readerSource: 'accessibility',
      needsAttention: true,
    };

    vi.spyOn(host.inventory, 'refresh').mockResolvedValue([fakeWin]);
    vi.spyOn(host.inventory, 'getWindows').mockReturnValue([fakeWin]);
    vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) => (id === fakeWin.id ? fakeWin : undefined));

    const t1 = await host.tasks.createTask({
      title: 'Fix failing test suite',
      objective: 'Run tests and fix failures in Cursor',
      windowId: fakeWin.id,
      windowApp: fakeWin.app,
    });

    host.tasks.setCallbacks({
      executeTaskCheck: async () => ({
        markdown: 'Cursor is waiting on your approval.',
        directive: {
          decision: 'Waiting for user',
          actionTaken: 'Checked Cursor',
          summary: 'Cursor is waiting for approval',
          status: 'waiting_user',
          userQuestion: {
            question: 'Approve the command in Cursor?',
            multiSelect: false,
            allowCustom: true,
            options: [
              { id: 'yes', label: 'Approve', recommended: true },
              { id: 'no', label: 'Cancel' },
            ],
          },
        },
      }),
    });
    await host.tasks.runCheck(t1.id, 'manual');
    expect(host.tasks.get(t1.id)?.status).toBe('waiting_user');

    // Now simulate the user clicking Approve directly in Cursor -> Cursor is actively working!
    const workingOutput: StructuredOutput = {
      windowId: fakeWin.id,
      app: fakeWin.app,
      title: fakeWin.title,
      markdown: 'Running vitest suite…',
      rawText: 'Running vitest suite…',
      source: 'accessibility',
      capturedAt: new Date().toISOString(),
      status: 'working',
      oneLineStatus: 'Running vitest suite…',
      contentHash: 'hash_working_1',
    };
    vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue(workingOutput);

    const res = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'tasks', force: true });
    expect(res.status).toBe(200);
    expect(res.body.resolved).toHaveLength(1);
    expect(res.body.resolved[0]).toMatchObject({
      kind: 'task',
      id: t1.id,
      action: 'resumed',
      reason: 'window_working',
    });

    const updated = host.tasks.get(t1.id)!;
    expect(updated.status).toBe('active');
    expect(updated.pendingQuestion).toBeUndefined();
    expect(updated.lastSummary).toMatch(/^Done by you/i);
  });

  it('auto-resolves a pending confirmation once handled by hand without executing onApprove callback', async () => {
    const homeDir = await makeTempDir('steward-recheck-conf-home-');
    const { repoDir } = await createGitRepoWithOrigin();

    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    const cookie = await pairAndGetCookie(host);

    // Create a local unpushed commit
    await fs.writeFile(path.join(repoDir, 'pushed.txt'), 'hello\n', 'utf8');
    await execFileAsync('git', ['add', 'pushed.txt'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'chore: test push'], { cwd: repoDir });

    const onApproveSpy = vi.fn(async () => undefined);
    const conf = host.store.createConfirmation({
      kind: 'destructive_action',
      title: 'Confirm git push',
      description: `Push commits in ${repoDir}`,
      commandOrTarget: `git push origin main`,
      riskReasons: ['Pushes commits to remote'],
      metadata: { projectPath: repoDir },
      onApprove: onApproveSpy,
    });

    // While unpushed, confirmation remains pending
    const r1 = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'confirmations', force: true });
    expect(r1.status).toBe(200);
    expect(r1.body.resolved).toHaveLength(0);
    expect(host.store.getConfirmation(conf.id)?.status).toBe('pending');

    // User pushes by hand
    await execFileAsync('git', ['push', 'origin', 'main'], { cwd: repoDir });

    const r2 = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'confirmations', force: true });
    expect(r2.status).toBe(200);
    expect(r2.body.resolved.some((x: { kind: string; id: string }) => x.kind === 'confirmation' && x.id === conf.id)).toBe(true);
    expect(host.store.getConfirmation(conf.id)?.status).toBe('expired');
    expect(onApproveSpy).not.toHaveBeenCalled();
  });

  it('enforces per-item 60s cooldown so repeated page loads do not re-check the same item', async () => {
    const homeDir = await makeTempDir('steward-recheck-cd-home-');
    const { repoDir } = await createGitRepoWithOrigin();

    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
      pendingRecheckCooldownMs: 60_000,
    });
    runtimes.push(host);
    const cookie = await pairAndGetCookie(host);

    await fs.writeFile(path.join(repoDir, 'dirty.ts'), 'export const d = 1;\n', 'utf8');

    const t1 = await host.tasks.createTask({
      title: 'Commit dirty.ts',
      objective: 'Commit dirty.ts',
      projectPath: repoDir,
    });
    host.tasks.setCallbacks({
      executeTaskCheck: async () => ({
        markdown: 'Commit dirty.ts?',
        directive: {
          decision: 'Ask commit',
          actionTaken: 'Checked git',
          summary: 'Waiting to commit',
          status: 'waiting_user',
          userQuestion: {
            question: 'Commit these files?',
            multiSelect: false,
            allowCustom: true,
            options: [
              { id: 'yes', label: 'Commit', recommended: true },
              { id: 'no', label: 'Skip' },
            ],
          },
        },
      }),
    });
    await host.tasks.runCheck(t1.id, 'manual');

    // First call: checks task + thread prompt
    const first = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'tasks' });
    expect(first.status).toBe(200);
    expect(first.body.checkedCount).toBeGreaterThanOrEqual(1);
    expect(first.body.skippedCooldownCount).toBe(0);

    // Immediate second call: skipped due to 60s cooldown!
    const second = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'tasks' });
    expect(second.status).toBe(200);
    expect(second.body.checkedCount).toBe(0);
    expect(second.body.skippedCooldownCount).toBeGreaterThanOrEqual(1);

    // Explicit force bypasses cooldown
    const forced = await request(host.app)
      .post('/api/pending/recheck')
      .set('Cookie', cookie)
      .send({ scope: 'tasks', force: true });
    expect(forced.status).toBe(200);
    expect(forced.body.checkedCount).toBeGreaterThanOrEqual(1);
    expect(forced.body.skippedCooldownCount).toBe(0);
  });
});
