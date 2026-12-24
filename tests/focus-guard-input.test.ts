import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { runIdeAction } from '../scripts/macos/ide-adapters.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(process.cwd());
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Target-guarded input & focus-flip refusal', () => {
  it('relay-message.sh passes target pid/window to type and refuses without typing if focus flips to another app after focusing', async () => {
    const dir = await makeTempDir('steward-focus-flip-relay-');
    const mockHelper = path.join(dir, 'mock-steward-helper');
    const eventLog = path.join(dir, 'events.log');
    const deliveredLog = path.join(dir, 'delivered.log');

    await fs.writeFile(
      mockHelper,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const cmd = args[0].replace(/^safe-/, '');
fs.appendFileSync(${JSON.stringify(eventLog)}, JSON.stringify(args) + '\\n');

if (cmd === 'focus') {
  console.log(JSON.stringify({
    focused: true,
    verified: true,
    frontmostPid: 744,
    frontmostApp: 'Code',
    targetPid: Number(args[1]),
    targetWindowId: args[2],
    onCurrentSpace: true,
    minimized: false,
    reason: null,
  }));
  process.exit(0);
}
if (cmd === 'focus-chat-input') {
  console.log(JSON.stringify({
    focused: true,
    role: 'AXTextArea',
    label: 'Message input',
    windowId: args[2],
    reason: null,
  }));
  process.exit(0);
}
if (cmd === 'type') {
  // Simulate Space flipping back to Antigravity right between focus-chat-input and typing!
  const pidIdx = args.indexOf('--pid');
  const winIdx = args.indexOf('--window');
  const targetPid = pidIdx >= 0 ? Number(args[pidIdx + 1]) : -1;
  const targetWin = winIdx >= 0 ? args[winIdx + 1] : null;
  if (targetPid === 744 && targetWin === 'mac-132985') {
    console.log(JSON.stringify({
      ok: false,
      refused: true,
      action: 'type',
      reason: 'frontmost_is_Antigravity',
      error: 'Refused type: target pid 744 window mac-132985 is not frontmost and visible on screen (frontmost_is_Antigravity; frontmost=Antigravity (pid 999), onCurrentSpace=false)',
      targetPid: 744,
      targetWindowId: 'mac-132985',
      frontmostPid: 999,
      frontmostApp: 'Antigravity',
      onCurrentSpace: false,
    }));
    process.exit(4);
  }
  fs.appendFileSync(${JSON.stringify(deliveredLog)}, 'TYPED_BLINDLY\\n');
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const relayScript = path.join(REPO_ROOT, 'scripts/macos/relay-message.sh');
    let err: (Error & { stdout?: string; code?: number }) | null = null;
    try {
      await execFileAsync(relayScript, ['744', 'Code', 'hello', 'mac-132985', 'com.microsoft.VSCode'], {
        env: { ...process.env, STEWARD_HELPER_BIN: mockHelper },
      });
    } catch (e) {
      err = e as Error & { stdout?: string; code?: number };
    }

    expect(err).not.toBeNull();
    expect(err?.code).toBe(1);
    const out = JSON.parse((err?.stdout ?? '').trim()) as {
      sent: boolean;
      refused: boolean;
      reason: string;
      frontmostApp?: string;
      error: string;
    };
    expect(out.sent).toBe(false);
    expect(out.refused).toBe(true);
    expect(out.reason).toBe('frontmost_is_Antigravity');
    expect(out.frontmostApp).toBe('Antigravity');
    expect(out.error).toContain('not frontmost and visible on screen');

    // Verify `type` received --pid 744 --window mac-132985 and nothing was delivered
    const recorded = (await fs.readFile(eventLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    const typeCall = recorded.find((a) => a[0] === 'type');
    expect(typeCall).toBeDefined();
    expect(typeCall).toContain('--pid');
    expect(typeCall).toContain('744');
    expect(typeCall).toContain('--window');
    expect(typeCall).toContain('mac-132985');

    const deliveredExists = await fs.access(deliveredLog).then(() => true).catch(() => false);
    expect(deliveredExists).toBe(false);
  });

  it('ide-adapters send-message refuses without typing if focus flips to another app between focusing/clicking composer and typing', async () => {
    const vscodeUi = {
      trusted: true,
      matchedWindow: true,
      windowTitle: 'full-stack — Code',
      windowX: 0,
      windowY: 0,
      windowWidth: 1512,
      windowHeight: 982,
      elements: [
        { role: 'AXButton', title: 'New session', description: '', help: '', value: '', domId: '', x: 1380, y: 70, width: 28, height: 28 },
        { role: 'AXTextArea', title: 'Message input', description: 'Ask Claude', help: '', value: '', domId: '', x: 760, y: 860, width: 680, height: 44 },
      ],
    };

    // Case 1: focus flips right between composer click and typing text
    let verifyCount = 0;
    const events: string[] = [];
    const resMidFlip = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 744,
        app: 'Code',
        windowId: 'mac-132985',
        message: 'hello',
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => {
          verifyCount += 1;
          if (verifyCount === 1) {
            return { focused: true, verified: true, onCurrentSpace: true, frontmostApp: 'Code' };
          }
          // Space flipped back to Antigravity right before typing!
          return {
            focused: false,
            verified: false,
            onCurrentSpace: false,
            frontmostApp: 'Antigravity',
            reason: 'frontmost_is_Antigravity',
          };
        },
        inspectUI: async () => vscodeUi,
        readText: async () => ({ source: 'accessibility', text: 'Ready', trusted: true, matchedWindow: true }),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number, target?: { pid?: number; windowId?: string }) => {
          events.push(`click:${Math.round(x)},${Math.round(y)}:${target?.pid}:${target?.windowId}`);
          return { clicked: true, method: 'mouse_click', x, y };
        },
        typeText: async (text: string) => {
          events.push(`type:${text}`);
          return { typed: true };
        },
        hotkey: async (combo: string) => {
          events.push(`hotkey:${combo}`);
          return { sent: true };
        },
      },
    );

    expect(resMidFlip.ok).toBe(false);
    expect(resMidFlip.verified).toBe(false);
    expect(resMidFlip.delivered).toBe(false);
    expect((resMidFlip as { refused?: boolean }).refused).toBe(true);
    expect(resMidFlip.error).toContain('frontmost_is_Antigravity');
    expect(events).toEqual(['click:1100,882:744:mac-132985']);
    expect(events.some((e) => e.startsWith('type:') || e.startsWith('hotkey:'))).toBe(false);

    // Case 2: focus flips to another Space right before clicking New session in new-chat
    const newChatEvents: string[] = [];
    const resNewChatFlip = await runIdeAction(
      {
        action: 'new-chat',
        agentKind: 'vscode',
        pid: 744,
        app: 'Code',
        windowId: 'mac-132985',
        panel: 'claude',
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({
          focused: false,
          verified: false,
          onCurrentSpace: false,
          frontmostApp: 'Code',
          reason: 'window_on_other_space',
        }),
        inspectUI: async () => vscodeUi,
        readText: async () => ({ source: 'accessibility', text: 'Old session', trusted: true, matchedWindow: true }),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async () => {
          newChatEvents.push('clicked');
          return { clicked: true };
        },
        typeText: async () => ({ typed: true }),
        hotkey: async () => ({ sent: true }),
      },
    );

    expect(resNewChatFlip.ok).toBe(false);
    expect(resNewChatFlip.verified).toBe(false);
    expect((resNewChatFlip as { refused?: boolean }).refused).toBe(true);
    expect(resNewChatFlip.error).toContain('window_on_other_space');
    expect(newChatEvents).toEqual([]);
  });

  it('macOS raw input scripts refuse blind calls missing --pid and --window', async () => {
    const scripts: Array<[string, string[]]> = [
      ['mouse-click.sh', ['900', '870']],
      ['right-click.sh', ['900', '870']],
      ['mouse-move.sh', ['900', '870']],
      ['mouse-drag.sh', ['100', '100', '200', '200']],
      ['mouse-scroll.sh', ['-120']],
      ['type-text.sh', ['hello', '--enter']],
      ['hotkey.sh', ['return']],
    ];

    for (const [scriptName, args] of scripts) {
      const scriptPath = path.join(REPO_ROOT, 'scripts/macos', scriptName);
      let err: (Error & { stdout?: string; code?: number }) | null = null;
      try {
        await execFileAsync(scriptPath, args);
      } catch (e) {
        err = e as Error & { stdout?: string; code?: number };
      }
      expect(err, `${scriptName} must reject calls without --pid and --window`).not.toBeNull();
      expect(err?.code).toBe(1);
      const parsed = JSON.parse((err?.stdout ?? '').trim()) as { ok: boolean; refused: boolean; reason: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.refused).toBe(true);
      expect(parsed.reason).toBe('missing_target_window');
    }
  });

  it('compiled macOS steward-helper refuses input without target window and refuses input targeting a non-frontmost or missing window', async () => {
    if (process.platform !== 'darwin') return;
    const helperBin = path.join(REPO_ROOT, 'native/macos/bin/steward-helper');
    const exists = await fs.access(helperBin).then(() => true).catch(() => false);
    if (!exists) return;

    // 1. Missing --pid / --window must be refused (exit 4)
    for (const args of [
      ['click', '900', '870'],
      ['type', 'hello', '--enter'],
      ['hotkey', 'return'],
    ]) {
      let err: (Error & { stdout?: string; code?: number }) | null = null;
      try {
        await execFileAsync(helperBin, args);
      } catch (e) {
        err = e as Error & { stdout?: string; code?: number };
      }
      expect(err).not.toBeNull();
      // Exit code 4 (missing_target_window) or 2 (if Accessibility is not granted in CI)
      expect([2, 4]).toContain(err?.code);
      if (err?.code === 4) {
        const parsed = JSON.parse((err.stdout ?? '').trim()) as { refused: boolean; reason: string };
        expect(parsed.refused).toBe(true);
        expect(parsed.reason).toBe('missing_target_window');
      }
    }

    // 2. Nonexistent / non-frontmost target window must be refused (exit 4)
    let targetErr: (Error & { stdout?: string; code?: number }) | null = null;
    try {
      await execFileAsync(helperBin, ['type', '--pid', String(process.pid), '--window', 'mac-999999999', '--enter', '--', 'should-never-type']);
    } catch (e) {
      targetErr = e as Error & { stdout?: string; code?: number };
    }
    expect(targetErr).not.toBeNull();
    expect([2, 4]).toContain(targetErr?.code);
    if (targetErr?.code === 4) {
      const parsed = JSON.parse((targetErr.stdout ?? '').trim()) as { ok: boolean; refused: boolean; reason: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.refused).toBe(true);
      expect(parsed.reason).toBe('window_not_found');
    }

    // 3. If there is a real non-frontmost or off-space window on this Mac, verify steward-helper refuses typing into it
    const listOut = await execFileAsync(helperBin, ['list-windows']);
    const wins = JSON.parse(listOut.stdout.trim()) as Array<{
      id: string;
      pid: number;
      focused: boolean;
      onCurrentSpace: boolean;
    }>;
    const bgWin = wins.find((w) => /^mac-\d+$/.test(w.id) && (!w.focused || !w.onCurrentSpace));
    if (bgWin) {
      let bgErr: (Error & { stdout?: string; code?: number }) | null = null;
      try {
        await execFileAsync(helperBin, [
          'type',
          '--pid',
          String(bgWin.pid),
          '--window',
          bgWin.id,
          '--',
          'never-deliver-to-background-app',
        ]);
      } catch (e) {
        bgErr = e as Error & { stdout?: string; code?: number };
      }
      expect(bgErr).not.toBeNull();
      expect([2, 4]).toContain(bgErr?.code);
      if (bgErr?.code === 4) {
        const parsed = JSON.parse((bgErr.stdout ?? '').trim()) as {
          ok: boolean;
          refused: boolean;
          reason: string;
          targetWindowId: string;
        };
        expect(parsed.ok).toBe(false);
        expect(parsed.refused).toBe(true);
        expect(parsed.targetWindowId).toBe(bgWin.id);
        expect(parsed.reason).toBeTruthy();
      }
    }
  });

  it('drive-coding-agent skill mandates ide-action / relay-message and forbids raw click+type into coding agents', async () => {
    const skillContent = await fs.readFile(path.join(REPO_ROOT, 'skills/drive-coding-agent/SKILL.md'), 'utf8');
    expect(skillContent).toContain('ide-action new-chat');
    expect(skillContent).toContain('ide-action send-message');
    expect(skillContent).toContain('relay-message');
    expect(skillContent).toMatch(/NEVER use raw `mouse-click`/i);
  });
});
