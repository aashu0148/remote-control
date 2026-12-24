import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/index.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(process.cwd());
const HELPER_BIN = path.join(REPO_ROOT, 'native/macos/bin/steward-helper');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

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

interface WindowMenuItemDesc {
  index: number;
  title: string;
  enabled: boolean;
  hasSubmenu: boolean;
  markChar: string;
  isSeparator: boolean;
}

interface RankedCandidate {
  index: number;
  title: string;
  score: number;
  markChar: string;
}

async function runWindowMenuMatcher(
  targetTitle: string,
  appName: string,
  items: WindowMenuItemDesc[],
): Promise<RankedCandidate[]> {
  const { stdout } = await execFileAsync(HELPER_BIN, [
    'match-window-menu',
    targetTitle,
    appName,
    JSON.stringify(items),
  ]);
  return JSON.parse(stdout.trim()) as RankedCandidate[];
}

describe('Cross-Space window switching (AX Window-menu fallback & end-to-end flows)', () => {
  it('compiled steward-helper accurately ranks Window-menu entries and avoids standard menu commands', async () => {
    if (process.platform !== 'darwin') return;
    const exists = await fs.access(HELPER_BIN).then(() => true).catch(() => false);
    if (!exists) return;

    const vscodeWindowMenu: WindowMenuItemDesc[] = [
      { index: 0, title: 'Minimize', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
      { index: 1, title: 'Zoom', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
      { index: 2, title: 'Move & Resize', enabled: true, hasSubmenu: true, markChar: '', isSeparator: false },
      { index: 3, title: '', enabled: false, hasSubmenu: false, markChar: '', isSeparator: true },
      { index: 4, title: 'Switch Window...', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
      { index: 5, title: 'Bring All to Front', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
      { index: 6, title: '', enabled: false, hasSubmenu: false, markChar: '', isSeparator: true },
      { index: 7, title: 'Chapter 1 real stages — sword-game', enabled: true, hasSubmenu: false, markChar: '✓', isSeparator: false },
      { index: 8, title: 'hello — full-stack', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
      { index: 9, title: '', enabled: false, hasSubmenu: false, markChar: '', isSeparator: true },
      { index: 10, title: 'Move to iPad', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
    ];

    // 1. Exact off-space VS Code match
    const exact = await runWindowMenuMatcher('hello — full-stack', 'Code', vscodeWindowMenu);
    expect(exact).toHaveLength(1);
    expect(exact[0].index).toBe(8);
    expect(exact[0].title).toBe('hello — full-stack');
    expect(exact[0].score).toBe(125); // 100 exact + 20 window-section + 5 unchecked

    // 2. Non-existent window returns empty instead of matching sibling window
    const none = await runWindowMenuMatcher('nonexistent-project', 'Code', vscodeWindowMenu);
    expect(none).toEqual([]);

    // 3. Guard against clicking top-of-menu "Zoom" command vs a real window titled "Zoom"
    const zoomMenu: WindowMenuItemDesc[] = [
      { index: 0, title: 'Minimize', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
      { index: 1, title: 'Zoom', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
      { index: 2, title: '', enabled: false, hasSubmenu: false, markChar: '', isSeparator: true },
      { index: 3, title: 'Settings', enabled: true, hasSubmenu: false, markChar: '✓', isSeparator: false },
      { index: 4, title: 'Zoom', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
    ];
    const zoomMatch = await runWindowMenuMatcher('Zoom', 'zoom.us', zoomMenu);
    expect(zoomMatch).toHaveLength(1);
    expect(zoomMatch[0].index).toBe(4);

    // 4. Duplicate titles across Spaces: prefers the unchecked off-space window first, still includes fallback
    const dupMenu: WindowMenuItemDesc[] = [
      { index: 0, title: 'Bring All to Front', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
      { index: 1, title: '', enabled: false, hasSubmenu: false, markChar: '', isSeparator: true },
      { index: 2, title: 'Untitled', enabled: true, hasSubmenu: false, markChar: '✓', isSeparator: false },
      { index: 3, title: 'Untitled', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
    ];
    const dupMatches = await runWindowMenuMatcher('Untitled', 'Terminal', dupMenu);
    expect(dupMatches.map((m) => m.index)).toEqual([3, 2]);

    // 5. Ellipsis truncation + app suffix + boundary suffix + NFD/NFC normalization
    const browserMenu: WindowMenuItemDesc[] = [
      { index: 0, title: 'Bring All to Front', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
      { index: 1, title: '', enabled: false, hasSubmenu: false, markChar: '', isSeparator: true },
      { index: 2, title: 'Workspace level automations…', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
      { index: 3, title: 'Docs (4 tabs)', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
      { index: 4, title: 'Cafe\u0301 Notes', enabled: true, hasSubmenu: false, markChar: '', isSeparator: false },
    ];
    const ellipMatch = await runWindowMenuMatcher(
      'Workspace level automations (Form creation trigger)',
      'Notion',
      browserMenu,
    );
    expect(ellipMatch[0]?.index).toBe(2);

    const suffixMatch = await runWindowMenuMatcher('Docs - Google Chrome', 'Google Chrome', browserMenu);
    expect(suffixMatch[0]?.index).toBe(3);

    const nfcMatch = await runWindowMenuMatcher('Caf\u00e9 Notes', 'Notes', browserMenu);
    expect(nfcMatch[0]?.index).toBe(4);
  });

  it('focus-window.sh succeeds across Spaces and fails fast without fallback on window_not_found', async () => {
    const dir = await makeTempDir('steward-xspace-focus-');
    const mockHelper = path.join(dir, 'mock-steward-helper');
    const callLog = path.join(dir, 'calls.log');

    await fs.writeFile(
      mockHelper,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'focus' && args[2] === 'mac-132985') {
  console.log(JSON.stringify({
    focused: true,
    verified: true,
    frontmostPid: 744,
    frontmostApp: 'Code',
    targetPid: 744,
    targetWindowId: 'mac-132985',
    windowExists: true,
    onCurrentSpace: true,
    minimized: false,
    windowTitle: 'hello — full-stack',
    reason: null,
  }));
  process.exit(0);
}
if (args[0] === 'focus' && args[2] === 'mac-999999') {
  console.log(JSON.stringify({
    focused: false,
    verified: false,
    frontmostPid: 744,
    frontmostApp: 'Code',
    targetPid: 744,
    targetWindowId: 'mac-999999',
    windowExists: false,
    onCurrentSpace: false,
    minimized: false,
    windowTitle: '',
    reason: 'window_not_found',
  }));
  process.exit(3);
}
process.exit(1);
`,
      { mode: 0o755 },
    );

    const focusScript = path.join(REPO_ROOT, 'scripts/macos/focus-window.sh');
    const env = { ...process.env, STEWARD_HELPER_BIN: mockHelper };

    const okRes = await execFileAsync(focusScript, ['744', 'Code', 'mac-132985', 'com.microsoft.VSCode'], { env });
    const okParsed = JSON.parse(okRes.stdout.trim()) as { verified: boolean; onCurrentSpace: boolean; targetWindowId: string };
    expect(okParsed.verified).toBe(true);
    expect(okParsed.onCurrentSpace).toBe(true);
    expect(okParsed.targetWindowId).toBe('mac-132985');

    let missingErr: (Error & { stdout?: string; code?: number }) | null = null;
    try {
      await execFileAsync(focusScript, ['744', 'Code', 'mac-999999', 'com.microsoft.VSCode'], { env });
    } catch (e) {
      missingErr = e as Error & { stdout?: string; code?: number };
    }
    expect(missingErr).not.toBeNull();
    expect(missingErr?.code).toBe(3);

    // Ensure window_not_found only invoked steward-helper focus once (no redundant activate_fallback retry)
    const calls = (await fs.readFile(callLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as string[]);
    const missingCalls = calls.filter((c) => c[0] === 'focus' && c[2] === 'mac-999999');
    expect(missingCalls).toHaveLength(1);
  });

  it('relay-message.sh and paste-media.sh switch Spaces first and then succeed against the target off-space window', async () => {
    const dir = await makeTempDir('steward-xspace-relay-paste-');
    const mockHelper = path.join(dir, 'mock-steward-helper');
    const stateFile = path.join(dir, 'space-state.json');
    const eventLog = path.join(dir, 'events.log');
    const mediaPath = path.join(dir, 'diagram.png');

    await fs.writeFile(mediaPath, TINY_PNG);
    await fs.writeFile(stateFile, JSON.stringify({ currentSpace: 1, focusedWin: 'mac-109979' }));

    await fs.writeFile(
      mockHelper,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const cmd = args[0];
const statePath = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
fs.appendFileSync(${JSON.stringify(eventLog)}, JSON.stringify({ cmd, args, spaceBefore: state.currentSpace }) + '\\n');

if (cmd === 'focus') {
  const targetWin = args[2];
  if (targetWin === 'mac-132985') {
    state.currentSpace = 2;
    state.focusedWin = 'mac-132985';
    fs.writeFileSync(statePath, JSON.stringify(state));
    console.log(JSON.stringify({
      focused: true,
      verified: true,
      frontmostPid: 744,
      frontmostApp: 'Code',
      targetPid: 744,
      targetWindowId: 'mac-132985',
      onCurrentSpace: true,
      minimized: false,
      reason: null,
    }));
    process.exit(0);
  }
  process.exit(3);
}

if (cmd === 'safe-focus-chat-input') {
  const targetWin = args[2];
  if (state.currentSpace !== 2 || state.focusedWin !== targetWin) {
    console.log(JSON.stringify({ focused: false, windowId: targetWin, reason: 'window_on_other_space' }));
    process.exit(4);
  }
  console.log(JSON.stringify({ focused: true, role: 'AXTextArea', label: 'Message input', windowId: targetWin, reason: null }));
  process.exit(0);
}

if (cmd === 'paste-media' || cmd === 'type') {
  const winIdx = args.indexOf('--window');
  const targetWin = winIdx >= 0 ? args[winIdx + 1] : null;
  if (state.currentSpace !== 2 || state.focusedWin !== targetWin) {
    console.log(JSON.stringify({ ok: false, refused: true, reason: 'window_on_other_space' }));
    process.exit(4);
  }
  if (cmd === 'paste-media') {
    console.log(JSON.stringify({ pasted: true, copied: true, kind: 'image', path: args[args.length - 1], error: null }));
  }
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const env = { ...process.env, STEWARD_HELPER_BIN: mockHelper };

    // 1. relay-message.sh from Space 1 targeting mac-132985 on Space 2
    const relayRes = await execFileAsync(
      path.join(REPO_ROOT, 'scripts/macos/relay-message.sh'),
      ['744', 'Code', 'check full-stack build', 'mac-132985', 'com.microsoft.VSCode', JSON.stringify([mediaPath])],
      { env },
    );
    expect(JSON.parse(relayRes.stdout.trim())).toEqual({ sent: true });

    // Reset back to Space 1 and test paste-media.sh targeting mac-132985 on Space 2
    await fs.writeFile(stateFile, JSON.stringify({ currentSpace: 1, focusedWin: 'mac-109979' }));
    const pasteRes = await execFileAsync(
      path.join(REPO_ROOT, 'scripts/macos/paste-media.sh'),
      ['744', 'Code', mediaPath, 'mac-132985', 'com.microsoft.VSCode'],
      { env },
    );
    expect(JSON.parse(pasteRes.stdout.trim()).pasted).toBe(true);

    const events = (await fs.readFile(eventLog, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { cmd: string; spaceBefore: number });
    // Both flows started on Space 1, switched to Space 2 via focus, then performed pre-send read-ax + input on Space 2
    expect(events.map((e) => `${e.cmd}@S${e.spaceBefore}`)).toEqual([
      'focus@S1',
      'read-ax@S2',
      'safe-focus-chat-input@S2',
      'paste-media@S2',
      'type@S2',
      'focus@S1',
      'safe-focus-chat-input@S2',
      'paste-media@S2',
    ]);
  });

  it('phone window switcher (POST /api/windows/:id/focus) switches across Desktops between sibling VS Code windows', async () => {
    const homeDir = await makeTempDir('steward-xspace-host-');
    await fs.writeFile(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ host: '127.0.0.1', port: 0, startupState: 'active' }),
      'utf8',
    );
    const runtime = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
    });
    runtimes.push(runtime);

    const pairCode = runtime.auth.getPairingCode();
    const pairRes = await request(runtime.app).post('/api/auth/pair').send({ code: pairCode, passcode: '223344' });
    const token = pairRes.body.token as string;

    const runner = (runtime.inventory as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;

    let activeSpace = 1;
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
            focused: activeSpace === 1,
            onCurrentSpace: activeSpace === 1,
            minimized: false,
          },
          {
            id: 'mac-132985',
            app: 'Code',
            bundleId: 'com.microsoft.VSCode',
            pid: 744,
            title: 'hello — full-stack',
            x: 0,
            y: 33,
            width: 1512,
            height: 949,
            focused: activeSpace === 2,
            onCurrentSpace: activeSpace === 2,
            minimized: false,
          },
        ]);
      }
      if (action === 'focus-window') {
        expect(args).toEqual(['744', 'Code', 'mac-132985', 'com.microsoft.VSCode']);
        activeSpace = 2;
        return JSON.stringify({
          focused: true,
          verified: true,
          frontmostPid: 744,
          frontmostApp: 'Code',
          targetPid: 744,
          targetWindowId: 'mac-132985',
          onCurrentSpace: true,
          minimized: false,
          reason: null,
        });
      }
      return '{}';
    });

    await runtime.inventory.refresh(false);
    expect(runtime.inventory.getWindow('mac-132985')?.onCurrentSpace).toBe(false);

    const res = await request(runtime.app)
      .post('/api/windows/mac-132985/focus')
      .set('Authorization', `Bearer ${token}`)
      .send({ captureScreenshot: false, readOutput: false });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.verified).toBe(true);
    expect(res.body.focused).toBe(true);
    expect(res.body.window.id).toBe('mac-132985');
    expect(res.body.window.onCurrentSpace).toBe(true);
    expect(res.body.window.focused).toBe(true);
    expect(runtime.inventory.getWindow('mac-109979')?.onCurrentSpace).toBe(false);
  });
});
