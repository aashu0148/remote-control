import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  createStewardHost,
  WindowContextEnricher,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';
import { runIdeAction } from '../scripts/macos/ide-adapters.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(process.cwd());

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];
const servers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (servers.length > 0) {
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Multi-window isolation for apps sharing one PID (e.g., VS Code with 2 windows)', () => {
  it('read-window.sh returns distinct text for mac-109979 vs mac-132985 and errors instead of reading a sibling window when unmatched', async () => {
    const dir = await makeTempDir('steward-mw-helper-');
    const mockHelper = path.join(dir, 'mock-steward-helper');

    await fs.writeFile(
      mockHelper,
      `#!/usr/bin/env node
const [,, cmd, pid, winId] = process.argv;
if (cmd === 'read-ax') {
  if (pid === '744' && winId === 'mac-109979') {
    console.log(JSON.stringify({
      pid: 744,
      app: 'Code',
      windowId: 'mac-109979',
      matchedWindow: true,
      focusedTitle: 'Chapter 1 real stages — sword-game',
      text: 'Sword-game chat: implementing Chapter 1 boss arena and parry timing.',
      dialogs: [],
      trusted: true,
      error: null,
    }));
    process.exit(0);
  }
  if (pid === '744' && winId === 'mac-132985') {
    console.log(JSON.stringify({
      pid: 744,
      app: 'Code',
      windowId: 'mac-132985',
      matchedWindow: true,
      focusedTitle: 'Thermo-nuclear-review on… — full-stack',
      text: 'SuperDM full-stack review: checking API rate limits and database indexes.',
      dialogs: [],
      trusted: true,
      error: null,
    }));
    process.exit(0);
  }
  if (pid === '744' && winId === 'mac-555555') {
    console.log(JSON.stringify({
      pid: 744,
      app: 'Code',
      windowId: 'mac-555555',
      matchedWindow: false,
      focusedTitle: '',
      text: '',
      dialogs: [],
      trusted: true,
      error: 'window_on_other_space',
    }));
    process.exit(4);
  }
  console.log(JSON.stringify({
    pid: Number(pid),
    app: 'Code',
    windowId: winId || null,
    matchedWindow: false,
    focusedTitle: '',
    text: '',
    dialogs: [],
    trusted: true,
    error: 'window_not_found',
  }));
  process.exit(4);
}
process.exit(1);
`,
      { mode: 0o755 },
    );

    const readWindowScript = path.join(REPO_ROOT, 'scripts/macos/read-window.sh');
    const env = { ...process.env, STEWARD_HELPER_BIN: mockHelper };

    const resSword = await execFileAsync(readWindowScript, ['744', 'Code', 'mac-109979', '--no-ocr'], { env });
    const parsedSword = JSON.parse(resSword.stdout.trim()) as { source: string; text: string; windowId?: string };

    const resSuperDm = await execFileAsync(readWindowScript, ['744', 'Code', 'mac-132985', '--no-ocr'], { env });
    const parsedSuperDm = JSON.parse(resSuperDm.stdout.trim()) as { source: string; text: string; windowId?: string };

    expect(parsedSword.source).toBe('accessibility');
    expect(parsedSword.windowId).toBe('mac-109979');
    expect(parsedSword.text).toContain('Sword-game chat');
    expect(parsedSword.text).not.toContain('SuperDM');

    expect(parsedSuperDm.source).toBe('accessibility');
    expect(parsedSuperDm.windowId).toBe('mac-132985');
    expect(parsedSuperDm.text).toContain('SuperDM full-stack review');
    expect(parsedSuperDm.text).not.toContain('Sword-game');
    expect(parsedSword.text).not.toBe(parsedSuperDm.text);

    // Unmatched off-space window must fail with an error instead of returning another window's text
    let offSpaceErr: (Error & { stdout?: string; code?: number }) | null = null;
    try {
      await execFileAsync(readWindowScript, ['744', 'Code', 'mac-555555', '--no-ocr'], { env });
    } catch (err) {
      offSpaceErr = err as Error & { stdout?: string; code?: number };
    }
    expect(offSpaceErr).not.toBeNull();
    expect(offSpaceErr?.code).toBe(1);
    const parsedOffSpace = JSON.parse((offSpaceErr?.stdout ?? '').trim()) as {
      source: string;
      text: string;
      matchedWindow: boolean;
      error: string;
    };
    expect(parsedOffSpace.source).toBe('none');
    expect(parsedOffSpace.text).toBe('');
    expect(parsedOffSpace.matchedWindow).toBe(false);
    expect(parsedOffSpace.error).toBe('window_on_other_space');

    // Nonexistent window ID must also fail with window_not_found
    let missingErr: (Error & { stdout?: string; code?: number }) | null = null;
    try {
      await execFileAsync(readWindowScript, ['744', 'Code', 'mac-999999', '--no-ocr'], { env });
    } catch (err) {
      missingErr = err as Error & { stdout?: string; code?: number };
    }
    expect(missingErr).not.toBeNull();
    const parsedMissing = JSON.parse((missingErr?.stdout ?? '').trim()) as { error: string; matchedWindow: boolean };
    expect(parsedMissing.matchedWindow).toBe(false);
    expect(parsedMissing.error).toBe('window_not_found');
  });

  it('relay-message.sh aborts without typing if focus-chat-input fails to match the requested window ID', async () => {
    const dir = await makeTempDir('steward-mw-relay-');
    const mockHelper = path.join(dir, 'mock-steward-helper');
    const typedLog = path.join(dir, 'typed.log');

    await fs.writeFile(
      mockHelper,
      `#!/usr/bin/env node
const fs = require('node:fs');
const [,, cmd, arg1, arg2] = process.argv;
if (cmd === 'focus') {
  console.log(JSON.stringify({ focused: true, verified: true, targetPid: Number(arg1), targetWindowId: arg2 }));
  process.exit(0);
}
if (cmd === 'safe-focus-chat-input') {
  console.log(JSON.stringify({ focused: false, windowId: arg2, reason: 'different_window_focused_in_app' }));
  process.exit(4);
}
if (cmd === 'type') {
  fs.appendFileSync(${JSON.stringify(typedLog)}, arg1 + '\\n');
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const relayScript = path.join(REPO_ROOT, 'scripts/macos/relay-message.sh');
    let relayErr: (Error & { stdout?: string; code?: number }) | null = null;
    try {
      await execFileAsync(relayScript, ['744', 'Code', 'do not send to wrong window', 'mac-109979', 'com.microsoft.VSCode'], {
        env: { ...process.env, STEWARD_HELPER_BIN: mockHelper },
      });
    } catch (err) {
      relayErr = err as Error & { stdout?: string; code?: number };
    }

    expect(relayErr).not.toBeNull();
    expect(relayErr?.code).toBe(1);
    const out = JSON.parse((relayErr?.stdout ?? '').trim()) as { sent: boolean; error: string; windowId?: string };
    expect(out.sent).toBe(false);
    expect(out.windowId).toBe('mac-109979');
    expect(out.error).toContain('different_window_focused_in_app');

    // Confirm `steward-helper type` was NEVER invoked
    const typedExists = await fs.access(typedLog).then(() => true).catch(() => false);
    expect(typedExists).toBe(false);
  });

  it('ide-adapters read-reply isolates two windows of one PID and reports an error when a window ID cannot be matched', async () => {
    const byWindow: Record<string, { text: string; title: string; error?: string; matchedWindow?: boolean }> = {
      'mac-109979': {
        text: 'Sword-game agent finished stage 1 enemy spawner.',
        title: 'Chapter 1 real stages — sword-game',
        matchedWindow: true,
      },
      'mac-132985': {
        text: 'SuperDM thermo-nuclear-review found 2 auth issues.',
        title: 'Thermo-nuclear-review on… — full-stack',
        matchedWindow: true,
      },
      'mac-404040': {
        text: '',
        title: '',
        matchedWindow: false,
        error: 'window_on_other_space',
      },
    };

    const deps = {
      sleep: async () => undefined,
      focusWindow: async () => ({ focused: true, verified: true }),
      verifyFocus: async () => ({ focused: true, verified: true }),
      inspectUI: async (_pid: number, windowId: string) => {
        const entry = byWindow[windowId];
        if (!entry || entry.error) {
          return { trusted: true, matchedWindow: false, error: entry?.error ?? 'window_not_found', elements: [] };
        }
        return { trusted: true, matchedWindow: true, windowTitle: entry.title, windowWidth: 1200, windowHeight: 800, windowX: 0, windowY: 0, elements: [] };
      },
      readText: async (_pid: number, _app: string, windowId: string) => {
        const entry = byWindow[windowId];
        if (!entry || entry.error) {
          return { source: 'none', text: '', trusted: true, matchedWindow: false, error: entry?.error ?? 'window_not_found' };
        }
        return { source: 'accessibility', text: entry.text, focusedTitle: entry.title, trusted: true, matchedWindow: true };
      },
      clickElement: async () => ({ clicked: false }),
      mouseClick: async () => ({ clicked: false }),
      typeText: async () => ({ typed: true }),
      hotkey: async () => ({ sent: true }),
    };

    const swordReply = await runIdeAction(
      { action: 'read-reply', agentKind: 'vscode', pid: 744, app: 'Code', windowId: 'mac-109979' },
      deps,
    );
    const superDmReply = await runIdeAction(
      { action: 'read-reply', agentKind: 'vscode', pid: 744, app: 'Code', windowId: 'mac-132985' },
      deps,
    );
    const unmatchedReply = await runIdeAction(
      { action: 'read-reply', agentKind: 'vscode', pid: 744, app: 'Code', windowId: 'mac-404040' },
      deps,
    );

    expect(swordReply.ok).toBe(true);
    expect(swordReply.replyText).toContain('Sword-game');
    expect(swordReply.replyText).not.toContain('SuperDM');

    expect(superDmReply.ok).toBe(true);
    expect(superDmReply.replyText).toContain('SuperDM');
    expect(superDmReply.replyText).not.toContain('Sword-game');

    expect(unmatchedReply.ok).toBe(false);
    expect(unmatchedReply.verified).toBe(false);
    expect(unmatchedReply.error).toContain('window_on_other_space');
  });

  it('WindowInventory isolates outputs and CDP DOM reads between two VS Code windows of the same PID', async () => {
    const homeDir = await makeTempDir('steward-mw-inv-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);

    const runner = (host.inventory as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'list-windows') {
        return JSON.stringify([
          {
            id: 'mac-109979',
            app: 'Code',
            bundleId: 'com.microsoft.VSCode',
            pid: 744,
            title: 'Chapter 1 real stages — sword-game',
            x: 156,
            y: 91,
            width: 1200,
            height: 800,
            focused: false,
            onCurrentSpace: true,
            minimized: false,
          },
          {
            id: 'mac-132985',
            app: 'Code',
            bundleId: 'com.microsoft.VSCode',
            pid: 744,
            title: 'Thermo-nuclear-review on… — full-stack',
            x: 0,
            y: 33,
            width: 1512,
            height: 949,
            focused: false,
            onCurrentSpace: false,
            minimized: false,
          },
        ]);
      }
      if (action === 'read-window') {
        const winId = args[2];
        if (winId === 'mac-109979') {
          return JSON.stringify({
            source: 'accessibility',
            text: 'All sword-game unit tests passed. Ready for next prompt.',
            dialogs: [],
            windowId: 'mac-109979',
          });
        }
        if (winId === 'mac-132985') {
          const err = new Error('window_on_other_space') as Error & { stdout?: string };
          err.stdout = JSON.stringify({
            source: 'none',
            text: '',
            dialogs: [],
            windowId: 'mac-132985',
            matchedWindow: false,
            error: 'window_on_other_space',
          });
          throw err;
        }
      }
      return '{}';
    });

    await host.inventory.refresh(false);
    const outSword = await host.inventory.readWindowOutput('mac-109979', { allowOcr: false });
    const outSuperDm = await host.inventory.readWindowOutput('mac-132985', { allowOcr: false });

    expect(outSword?.rawText).toContain('sword-game unit tests passed');
    expect(outSword?.source).toBe('accessibility');

    expect(outSuperDm?.rawText).toBe('');
    expect(outSuperDm?.source).toBe('none');
    expect(outSuperDm?.markdown).toContain('another macOS Space');
    expect(outSuperDm?.oneLineStatus).toContain('another Space');

    // Verify CDP DOM fallback with 2 VS Code page targets never cross-reads when allowUnscopedFallback is false
    const cdpServer = http.createServer((req, res) => {
      const addr = cdpServer.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              type: 'page',
              title: 'Thermo-nuclear-review on… — full-stack',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/superdm`,
            },
            {
              type: 'page',
              title: 'Chapter 1 real stages — sword-game',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/sword`,
            },
          ]),
        );
        return;
      }
      res.writeHead(404).end();
    });
    const wss = new WebSocketServer({ server: cdpServer });
    wss.on('connection', (ws, req) => {
      ws.on('message', () => {
        const value =
          req.url === '/sword'
            ? 'DOM text strictly from sword-game window'
            : 'DOM text strictly from superDM full-stack window';
        ws.send(JSON.stringify({ id: 1, result: { result: { value } } }));
      });
    });
    await new Promise<void>((resolve) => cdpServer.listen(0, '127.0.0.1', resolve));
    servers.push(cdpServer);
    const cdpPort = (cdpServer.address() as { port: number }).port;

    const swordDom = await host.inventory.tryReadElectronDom('Code', {
      ports: [cdpPort],
      windowTitle: 'Chapter 1 real stages — sword-game',
      projectName: 'sword-game',
      allowUnscopedFallback: false,
    });
    const superDmDom = await host.inventory.tryReadElectronDom('Code', {
      ports: [cdpPort],
      windowTitle: 'Thermo-nuclear-review on… — full-stack',
      projectName: 'full-stack',
      allowUnscopedFallback: false,
    });
    const unknownWindowDom = await host.inventory.tryReadElectronDom('Code', {
      ports: [cdpPort],
      windowTitle: 'Untitled-1 — other-repo',
      projectName: 'other-repo',
      allowUnscopedFallback: false,
    });

    expect(swordDom).toBe('DOM text strictly from sword-game window');
    expect(superDmDom).toBe('DOM text strictly from superDM full-stack window');
    expect(unknownWindowDom).toBeNull();
  });

  it('WindowContextEnricher never copies a sibling window project onto an unmatched window of the same PID', async () => {
    const rootDir = await makeTempDir('steward-mw-ctx-');
    const swordRepo = path.join(rootDir, 'mw-test-sword-game');
    const fullStackRepo = path.join(rootDir, 'mw-test-full-stack');
    await fs.mkdir(path.join(swordRepo, '.git'), { recursive: true });
    await fs.mkdir(path.join(fullStackRepo, '.git'), { recursive: true });
    await fs.writeFile(path.join(swordRepo, '.git', 'HEAD'), 'ref: refs/heads/feat/chapter-1\n', 'utf8');
    await fs.writeFile(path.join(fullStackRepo, '.git', 'HEAD'), 'ref: refs/heads/feat/superdm\n', 'utf8');

    const enricher = new WindowContextEnricher(() => [rootDir]);
    // Simulate process tree returning mw-test-full-stack as pidDirs[0] for PID 744
    vi.spyOn(
      enricher as unknown as { getProcessTreeCwds: (pids: number[]) => Promise<Map<number, string[]>> },
      'getProcessTreeCwds',
    ).mockResolvedValue(new Map([[744, [fullStackRepo]]]));

    const enriched = await enricher.enrichWindows([
      {
        id: 'mac-132985',
        app: 'Code',
        pid: 744,
        title: 'Thermo-nuclear-review on… — mw-test-full-stack',
        bounds: { x: 0, y: 33, width: 1512, height: 949 },
        focused: false,
        onCurrentSpace: false,
        minimized: false,
        isAgentApp: true,
        agentKind: 'vscode',
        status: 'idle',
        oneLineStatus: 'Idle',
        lastChangedAt: new Date().toISOString(),
        readerSource: 'none',
        needsAttention: false,
      },
      {
        id: 'mac-109979',
        app: 'Code',
        pid: 744,
        title: 'Welcome — Code',
        bounds: { x: 156, y: 91, width: 1200, height: 800 },
        focused: false,
        onCurrentSpace: false,
        minimized: false,
        isAgentApp: true,
        agentKind: 'vscode',
        status: 'idle',
        oneLineStatus: 'Idle',
        lastChangedAt: new Date().toISOString(),
        readerSource: 'none',
        needsAttention: false,
      },
    ]);

    expect(enriched[0].projectName).toBe('mw-test-full-stack');
    expect(enriched[0].gitBranch).toBe('feat/superdm');
    // The second window of PID 744 must NOT inherit mw-test-full-stack from pidDirs[0]!
    expect(enriched[1].projectPath).toBeUndefined();
    expect(enriched[1].projectName).toBeUndefined();
  });

  it('TaskOrchestrator binds multi-window tasks strictly by windowId/project and never hijacks a sibling VS Code window', async () => {
    const homeDir = await makeTempDir('steward-mw-tasks-');
    const rootDir = await makeTempDir('steward-mw-repos-');
    const swordRepo = path.join(rootDir, 'mw-test-sword-game');
    const fullStackRepo = path.join(rootDir, 'mw-test-full-stack');
    await fs.mkdir(path.join(swordRepo, '.git'), { recursive: true });
    await fs.mkdir(path.join(fullStackRepo, '.git'), { recursive: true });
    await fs.writeFile(path.join(swordRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    await fs.writeFile(path.join(fullStackRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

    await fs.writeFile(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ host: '127.0.0.1', port: 0, startupState: 'active', projectRoots: [rootDir] }),
      'utf8',
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);

    let swordOpen = true;
    const runner = (host.inventory as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string) => {
      if (action === 'list-windows') {
        const wins = [
          {
            id: 'mac-132985',
            app: 'Code',
            bundleId: 'com.microsoft.VSCode',
            pid: 744,
            title: 'Thermo-nuclear-review on… — mw-test-full-stack',
            x: 0,
            y: 33,
            width: 1512,
            height: 949,
            focused: false,
            onCurrentSpace: false,
            minimized: false,
          },
          ...(swordOpen
            ? [
                {
                  id: 'mac-109979',
                  app: 'Code',
                  bundleId: 'com.microsoft.VSCode',
                  pid: 744,
                  title: 'Chapter 1 real stages — mw-test-sword-game',
                  x: 156,
                  y: 91,
                  width: 1200,
                  height: 800,
                  focused: false,
                  onCurrentSpace: false,
                  minimized: false,
                },
              ]
            : []),
        ];
        return JSON.stringify(wins);
      }
      return '{}';
    });

    await host.inventory.refresh(false);

    // Creating a task with windowApp="Code" + projectPath=swordRepo must bind to mac-109979, NOT mac-132985 (even though mac-132985 is listed first!)
    const task = await host.tasks.createTask({
      title: 'Build Chapter 1 stages',
      windowApp: 'Code',
      projectPath: path.resolve(swordRepo),
    });
    expect(task.windowId).toBe('mac-109979');
    expect(task.windowTitle).toContain('mw-test-sword-game');

    // When mac-109979 closes while mac-132985 (mw-test-full-stack) remains open, resolveTaskWindow MUST return null (never hijack mac-132985!)
    swordOpen = false;
    await host.inventory.refresh(false);

    const resolvedAfterClose = host.tasks.resolveTaskWindow(task);
    expect(resolvedAfterClose).toBeNull();
  });

  it('compiled macOS steward-helper rejects bogus window IDs and PID mismatches in verify-focus', async () => {
    if (process.platform !== 'darwin') return;
    const helperBin = path.join(REPO_ROOT, 'native/macos/bin/steward-helper');
    const exists = await fs.access(helperBin).then(() => true).catch(() => false);
    if (!exists) return;

    const bogus = await execFileAsync(helperBin, ['verify-focus', String(process.pid), 'mac-999999999']);
    const parsedBogus = JSON.parse(bogus.stdout.trim()) as {
      focused: boolean;
      verified: boolean;
      windowExists: boolean;
      reason: string;
    };
    expect(parsedBogus.focused).toBe(false);
    expect(parsedBogus.verified).toBe(false);
    expect(parsedBogus.windowExists).toBe(false);
    expect(parsedBogus.reason).toBe('window_not_found');

    // If list-windows exposes at least one real mac-<wid> window, verify querying it with a different PID returns window_pid_mismatch
    const listOut = await execFileAsync(helperBin, ['list-windows']);
    const wins = JSON.parse(listOut.stdout.trim()) as Array<{ id: string; pid: number }>;
    const realWin = wins.find((w) => /^mac-\d+$/.test(w.id) && w.pid > 0 && w.pid !== 1);
    if (realWin) {
      const wrongPid = realWin.pid === process.pid ? 1 : process.pid;
      const mismatchOut = await execFileAsync(helperBin, ['verify-focus', String(wrongPid), realWin.id]);
      const parsedMismatch = JSON.parse(mismatchOut.stdout.trim()) as {
        focused: boolean;
        verified: boolean;
        windowExists: boolean;
        reason: string;
      };
      expect(parsedMismatch.focused).toBe(false);
      expect(parsedMismatch.verified).toBe(false);
      expect(parsedMismatch.windowExists).toBe(false);
      expect(parsedMismatch.reason).toBe('window_pid_mismatch');
    }
  });
});
