import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStewardPaths } from '../packages/host/src/config.js';
import { HelperDaemonClient } from '../packages/host/src/helper-daemon.js';
import { LivePerceptionEngine } from '../packages/host/src/live-perception.js';
import { activateInPage } from '../scripts/lib/browser-action.mjs';
import { inspectBashCommand } from '../scripts/steward-tool-guard.mjs';

const homes: string[] = [];
async function isolated() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-routes-'));
  homes.push(home);
  const helper = path.join(home, 'helper');
  await fs.writeFile(helper, `#!/bin/bash
printf '%s\\n' "$1" >> "$STEWARD_HOME/calls"
case "$1" in
  safe-click-element) echo '{"ok":true,"clicked":true,"method":"ax_press"}' ;;
  safe-click) echo '{"ok":false,"reason":"requires_system_pointer"}'; exit 4 ;;
  *) exit 7 ;;
esac
`, { mode: 0o700 });
  const run = (...args: string[]) => spawnSync(process.execPath, args, {
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, STEWARD_HOME: home, STEWARD_HELPER_BIN: helper, STEWARD_HELPER_NO_SOCKET: '1' },
  });
  return { home, run };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const dir of homes.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe('pointer-free indirect dispatch', () => {
  it('rejects raw pointer tools even in saved recipes and nested shells, without matching message text', async () => {
    const { home, run } = await isolated();
    expect(inspectBashCommand("bash -c 'xdotool mousemove 5 4'", [])).toContain('requires_system_pointer');
    expect(inspectBashCommand('echo "describe xdotool mousemove"', [])).toEqual([]);
    await fs.mkdir(path.join(home, 'recipes'));
    await fs.writeFile(path.join(home, 'recipes', 'old.sh'), '#!/bin/bash\nexit 9\ncliclick c:0,0\n');
    const result = run('scripts/lib/fast-flows.mjs', 'recipe', 'run', 'old');
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, reason: 'requires_system_pointer' });
  });

  it('stops the CLI batch before focus or typing and keeps preceding completions', async () => {
    const { home, run } = await isolated();
    const result = run('scripts/lib/live-actions.mjs', 'batch-act', '23', 'mac-4', JSON.stringify([
      { ax: 'Inspect' }, { click: { x: 10, y: 30 }, type: 'draft', enter: true }, { hotkey: 'return' },
    ]));
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, completedCount: 1,
      abortedReason: expect.stringContaining('requires_system_pointer') });
    expect(await fs.readFile(path.join(home, 'calls'), 'utf8')).toBe('safe-click-element\nsafe-click\n');
  });

  it('never turns an unsupported gesture into a successful no-op followed by a send', async () => {
    const { home } = await isolated();
    const request = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '{"ok":true,"clicked":true}' });
    const engine = new LivePerceptionEngine(resolveStewardPaths(home), { request } as unknown as HelperDaemonClient);
    const steps = [{ pid: 23, windowId: 'mac-4', ax: 'Inspect' }, { drag: [0, 0, 24, 32], type: 'draft' }, { enter: true }];
    expect(await engine.batchAct(steps)).toMatchObject({ ok: false, completedCount: 1, abortedReason: 'requires_system_pointer' });
    expect(request).toHaveBeenCalledOnce();
  });

  it('rejects stale marks and changed window identity before any input', async () => {
    const { home } = await isolated();
    const request = vi.fn();
    const engine = new LivePerceptionEngine(resolveStewardPaths(home), { request } as unknown as HelperDaemonClient);
    const bounds = { x: 1, y: 2, width: 80, height: 40 };
    for (const [age, windowId] of [[60000, 'mac-4'], [0, 'mac-7']] as const) {
      engine.ingestSnapshot({ ok: true, pid: 23, windowId: 'mac-4', app: 'Editor', imagePath: 'shot',
        capturedAt: new Date(Date.now() - age).toISOString(), imageWidth: 300, imageHeight: 200, logicalFrame: bounds,
        marks: [{ id: 1, source: 'ax', role: 'AXButton', label: 'Inspect', x: 40, y: 22, bounds, enabled: true }] });
      expect(await engine.executeStep({ windowId, mark: 1 })).toMatchObject({ ok: false, abortedReason: 'stale_target' });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('uses document scrolling and a unique enabled element, refusing ambiguity and occlusion', () => {
    const root = { scrollHeight: 800, clientHeight: 200, scrollTop: 0,
      scrollBy({ top }: { top: number }) { this.scrollTop += top; } };
    const el = { click: vi.fn(), matches: (selector: string) => selector.startsWith('button'),
      closest: () => null, contains: (hit: unknown) => hit === el,
      getBoundingClientRect: () => ({ width: 45, height: 45, left: 5, right: 50, top: 5, bottom: 50 }) };
    const page = { hasFocus: () => true, scrollingElement: root,
      querySelectorAll: vi.fn(() => [el]), elementFromPoint: vi.fn(() => el) };
    vi.stubGlobal('document', page);
    vi.stubGlobal('innerWidth', 400);
    vi.stubGlobal('innerHeight', 400);
    expect(activateInPage('scroll', '-90')).toBe('accepted');
    expect(root.scrollTop).toBe(90);
    expect(activateInPage('click', 'button')).toBe('accepted');
    page.querySelectorAll.mockReturnValueOnce([el, el]);
    expect(activateInPage('click', 'button')).toBe('stale_target');
    page.elementFromPoint.mockReturnValueOnce({ ...el });
    expect(activateInPage('click', 'button')).toBe('stale_target');
    expect(el.click).toHaveBeenCalledOnce();
  });
});
