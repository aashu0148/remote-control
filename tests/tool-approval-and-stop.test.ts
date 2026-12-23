import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditAndJournalStore } from '../packages/host/src/audit.js';
import { resolveStewardPaths } from '../packages/host/src/config.js';
import { ControlManager } from '../packages/host/src/control.js';
import {
  isChildStillAlive,
  terminateProcessTree,
  ToolApprovalBridge,
} from '../packages/host/src/tool-approval-bridge.js';
import { inspectFileMutationPath } from '../scripts/steward-tool-guard.mjs';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-guard-t6-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function runGuardCli(payload: unknown, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stderr: string }> {
  const guardPath = path.resolve(import.meta.dirname, '../scripts/steward-tool-guard.mjs');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [guardPath], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });
    child.on('close', (code) => {
      resolve({ code, stderr });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

describe('ToolApprovalBridge & steward-tool-guard Write/Edit/Pause/Phone Approval', () => {
  it('protects ~/.ssh, ~/.zshrc, and Steward auth/config while allowing projectRoots and skills', () => {
    const roots = ['/Users/demo/coding'];
    expect(inspectFileMutationPath('/Users/demo/coding/app/src/index.ts', roots)).toEqual([]);
    expect(inspectFileMutationPath('/tmp/scratch.txt', roots)).toEqual([]);
    expect(inspectFileMutationPath('~/.ssh/authorized_keys', roots).length).toBeGreaterThan(0);
    expect(inspectFileMutationPath('~/.zshrc', roots).length).toBeGreaterThan(0);
    expect(inspectFileMutationPath('/etc/hosts', roots).length).toBeGreaterThan(0);
  });

  it('blocks Write/Edit and mutating Bash immediately when live .control-runtime.json is paused', async () => {
    const home = await makeTempDir();
    await fs.writeFile(
      path.join(home, '.control-runtime.json'),
      JSON.stringify({ state: 'paused', explicitQuit: false, bootTimeSec: 1 }),
      'utf8',
    );

    const writeRes = await runGuardCli(
      {
        tool_name: 'Write',
        tool_input: { file_path: path.join(home, 'project/app.ts'), content: 'x' },
      },
      {
        STEWARD_HOME: home,
        STEWARD_PROJECT_ROOTS: home,
        STEWARD_ENFORCE_LIVE_PAUSE: '1',
      },
    );
    expect(writeRes.code).toBe(2);
    expect(writeRes.stderr).toContain('BLOCKED_PAUSED_READ_ONLY');
  });

  it('bridges mid-turn guarded tool calls to live phone confirmation and unblocks upon approval', async () => {
    const home = await makeTempDir();
    const paths = resolveStewardPaths(home, path.resolve(import.meta.dirname, '..'));
    const store = new AuditAndJournalStore(paths);
    const control = new ControlManager('active');
    const bridge = new ToolApprovalBridge(store, control);

    const srv = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body);
      const outcome = await bridge.requestApproval(parsed);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(outcome));
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };
    const approvalUrl = `http://127.0.0.1:${addr.port}/internal/tool-approval`;

    // Start guarded Edit outside projectRoots; resolve phone confirmation 60ms later!
    const guardPromise = runGuardCli(
      {
        tool_name: 'Edit',
        tool_input: { file_path: '/opt/custom/outside-root.conf' },
      },
      {
        STEWARD_HOME: home,
        STEWARD_PROJECT_ROOTS: path.join(home, 'allowed-only'),
        STEWARD_APPROVAL_URL: approvalUrl,
      },
    );

    await new Promise((r) => setTimeout(r, 70));
    const pending = store.listConfirmations(true);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.title).toContain('Allow Edit');

    await store.resolveConfirmation(pending[0]!.id, true);
    const allowedRes = await guardPromise;
    expect(allowedRes.code).toBe(0);

    // Denial path exits 2 cleanly
    const denyPromise = runGuardCli(
      {
        tool_name: 'Edit',
        tool_input: { file_path: '/opt/custom/second-outside.conf' },
      },
      {
        STEWARD_HOME: home,
        STEWARD_PROJECT_ROOTS: path.join(home, 'allowed-only'),
        STEWARD_APPROVAL_URL: approvalUrl,
      },
    );
    await new Promise((r) => setTimeout(r, 70));
    const pending2 = store.listConfirmations(true);
    expect(pending2).toHaveLength(1);
    await store.resolveConfirmation(pending2[0]!.id, false);
    const deniedRes = await denyPromise;
    expect(deniedRes.code).toBe(2);
    expect(deniedRes.stderr).toContain('BLOCKED_REQUIRES_PHONE_CONFIRMATION');
  });

  it('escalates SIGTERM -> SIGKILL across stubborn SIGTERM-trapping process groups', async () => {
    // Spawn detached node process that ignores SIGTERM completely
    const stubborn = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log("READY");'],
      {
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );

    await new Promise<void>((resolve) => {
      stubborn.stdout?.on('data', (d: Buffer) => {
        if (d.toString('utf8').includes('READY')) resolve();
      });
    });

    expect(isChildStillAlive(stubborn)).toBe(true);
    terminateProcessTree(stubborn, { graceMs: 120, useProcessGroup: true });

    const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      stubborn.once('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(exited.signal).toBe('SIGKILL');
    expect(isChildStillAlive(stubborn)).toBe(false);
  });
});

describe('Steward operator role', () => {
  it('keeps writes and Git mutations delegated even with an approved confirmation', async () => {
    const env = { STEWARD_OPERATOR_ONLY: '1', STEWARD_SKIP_TOOL_GUARD: '1' };
    const bash = (command: string) => runGuardCli({ tool_name: 'Bash', tool_input: { command } }, env);
    for (const cmd of ['git add -A', 'git -C /demo commit -m "done"', 'git push', 'git status && git commit',
      'echo hello > server.ts', 'npm run build', 'bash -lc "git reset --hard"', 'git branch -D demo']) {
      expect((await bash(cmd)).stderr, cmd).toContain('BLOCKED_OPERATOR_ONLY');
    }
    for (const tool_name of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch']) {
      expect((await runGuardCli({ tool_name, tool_input: { file_path: '/tmp/demo.ts' } }, env)).code).toBe(2);
    }
    expect((await bash('git -C /demo status --short && git log -1')).code).toBe(0);
    expect((await bash('S="/opt/Steward Dev/steward-os.sh"; "$S" hand-task mac-1 "git add . && git commit" | head -c 100')).code).toBe(0);
    expect((await bash('steward-os.sh batch-act \'[{"openApp":"Calculator"}]\'')).code).toBe(0);
  });
});
