import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskCheckContext } from '../packages/host/src/tasks.js';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/server.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe('Context-Aware Task Reconciliation & Dismissible Prompts', () => {
  it('reconciles a stale waiting_user task against real git commits on startup and auto-completes without OS relays', async () => {
    const homeDir = await makeTempDir('steward-reconcile-home-');
    const repoDir = await makeTempDir('steward-reconcile-repo-');

    // Create a real local git repository
    await execFileAsync('git', ['init'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.email', 'test@steward.local'], { cwd: repoDir });
    await execFileAsync('git', ['config', 'user.name', 'Steward Test'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'auth.ts'), 'export const v = 1;\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'chore: initial commit'], { cwd: repoDir });

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');

    const t1 = await host.tasks.createTask({
      title: 'Finish passkey login flow',
      objective: 'Complete WebAuthn passkey verification',
      projectPath: repoDir,
      windowId: 'mac-closed-999',
      windowApp: 'Cursor',
    });

    // Simulate task asking a question yesterday
    host.tasks.setCallbacks({
      executeTaskCheck: async () => ({
        markdown: 'Should I auto-migrate tokens?',
        directive: {
          decision: 'Need token migration choice',
          actionTaken: 'Paused for input',
          summary: 'Waiting on token migration choice',
          progress: 60,
          status: 'waiting_user',
          userQuestion: {
            question: 'Auto-migrate existing tokens?',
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

    // Backdate task.pendingQuestion.askedAt & updatedAt by 26 hours in tasks.json and reload
    const rawFile = JSON.parse(await fs.readFile(host.paths.tasksPath, 'utf8'));
    const yesterdayIso = new Date(Date.now() - 26 * 60 * 60_000).toISOString();
    rawFile.tasks[0].updatedAt = yesterdayIso;
    rawFile.tasks[0].schedule.lastCheckAt = yesterdayIso;
    rawFile.tasks[0].pendingQuestion.askedAt = yesterdayIso;
    await fs.writeFile(host.paths.tasksPath, JSON.stringify(rawFile, null, 2), 'utf8');
    await host.tasks.load();

    // Now simulate the user finishing the work themselves directly on their Mac!
    await fs.writeFile(path.join(repoDir, 'auth.ts'), 'export const v = 2; // passkey complete\n', 'utf8');
    await execFileAsync('git', ['add', '.'], { cwd: repoDir });
    await execFileAsync('git', ['commit', '-m', 'feat: finish WebAuthn passkey login flow'], { cwd: repoDir });

    const relaySpy = vi.spyOn(host.relay, 'relayToWindow');
    const capturedCtx: TaskCheckContext[] = [];

    host.tasks.setCallbacks({
      executeTaskCheck: async (ctx) => {
        capturedCtx.push(ctx);
        // Verify Steward detected the real git commit + closed window and runs read-only
        expect(ctx.triggerReason).toBe('reconcile_startup');
        expect(ctx.effectiveActing).toBe(false);
        expect(ctx.realitySnapshot?.boundWindowOpen).toBe(false);
        expect(
          ctx.realitySnapshot?.recentCommitsSinceLastUpdate.some((c) =>
            c.includes('finish WebAuthn passkey login flow'),
          ),
        ).toBe(true);

        return {
          markdown: 'Detected your commit finishing WebAuthn passkey login — marking complete.',
          directive: {
            decision: 'User already completed this directly on Mac',
            actionTaken: 'Verified recent git commit in repo',
            summary: 'Already completed on your Mac (commit: finish WebAuthn passkey login flow).',
            progress: 100,
            status: 'completed',
            // Even if a rogue model emitted relayInstruction, reconcile mode MUST block it!
            relayInstruction: { windowId: 'mac-closed-999', message: 'should never run' },
          },
        };
      },
    });

    const reconciled = await host.tasks.reconcileStaleTasks('reconcile_startup');
    expect(reconciled).toHaveLength(1);
    expect(capturedCtx).toHaveLength(1);
    expect(relaySpy).not.toHaveBeenCalled();

    const fresh = host.tasks.get(t1.id)!;
    expect(fresh.status).toBe('completed');
    expect(fresh.progress).toBe(100);
    expect(fresh.pendingQuestion).toBeUndefined();
    expect(fresh.staleNote).toBeUndefined();
  });

  it('supports POST /api/tasks/:id/dismiss and POST /api/tasks/:id/recheck cleanly', async () => {
    const homeDir = await makeTempDir('steward-dismiss-home-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.control.resume('test');
    const cookie = await pairAndGetCookie(host);

    const t1 = await host.tasks.createTask({
      title: 'Old stuck task',
      objective: 'Test dismiss and recheck endpoints',
      windowId: 'mac-gone-1',
      windowApp: 'NonexistentEditorApp999',
    });

    host.tasks.setCallbacks({
      executeTaskCheck: async (ctx) => {
        if (ctx.triggerReason === 'reconcile_startup') {
          return {
            markdown: 'Bound window is closed; keeping waiting_user so user can decide.',
            directive: {
              decision: 'Window is closed',
              actionTaken: 'Checked live windows',
              summary: 'Antigravity window is closed.',
              status: 'waiting_user',
            },
          };
        }
        return {
          markdown: 'Please pick an option',
          directive: {
            decision: 'Need user decision',
            actionTaken: 'Asked user',
            summary: 'Waiting for user',
            status: 'waiting_user',
            userQuestion: {
              question: 'Still want to proceed?',
              multiSelect: false,
              allowCustom: true,
              options: [
                { id: 'yes', label: 'Yes', recommended: true },
                { id: 'no', label: 'No' },
              ],
            },
          },
        };
      },
    });

    await host.tasks.runCheck(t1.id, 'manual');
    expect(host.tasks.get(t1.id)?.status).toBe('waiting_user');
    expect(host.tasks.get(t1.id)?.pendingQuestion?.askedAt).toBeTruthy();

    // 1. POST /api/tasks/:id/recheck -> runs reconcile_startup even while waiting_user, sets staleNote because window is closed
    const recheckRes = await request(host.app)
      .post(`/api/tasks/${t1.id}/recheck`)
      .set('Cookie', cookie)
      .send({});
    expect(recheckRes.status).toBe(200);
    expect(recheckRes.body.staleNote).toContain('closed');

    // 2. POST /api/tasks/:id/dismiss -> clears pendingQuestion & staleNote, pauses task, marks thread prompt answered
    const dismissRes = await request(host.app)
      .post(`/api/tasks/${t1.id}/dismiss`)
      .set('Cookie', cookie)
      .send({ pause: true });
    expect(dismissRes.status).toBe(200);
    expect(dismissRes.body.status).toBe('paused');
    expect(dismissRes.body.pendingQuestion).toBeUndefined();
    expect(dismissRes.body.staleNote).toBeUndefined();

    const threadMsgs = host.agent.getChatHistory(`task:${t1.id}`);
    const promptMsg = threadMsgs.find((m) => m.interactivePrompt);
    expect(promptMsg?.interactivePrompt?.answered).toBe(true);
  });
});
