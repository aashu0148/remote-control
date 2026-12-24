import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { findMatchingElement, runIdeAction } from '../scripts/macos/ide-adapters.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(process.cwd());
const HELPER_BIN = path.join(REPO_ROOT, 'native/macos/bin/steward-helper');
const OS_SH = path.join(REPO_ROOT, 'scripts/steward-os.sh');
const CLICK_ELEMENT_SH = path.join(REPO_ROOT, 'scripts/macos/click-element.sh');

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

interface ElementFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ElementSnapshotFixture {
  treeIndex?: number;
  role: string;
  subrole?: string;
  title?: string;
  description?: string;
  help?: string;
  value?: string;
  identifier?: string;
  domId?: string;
  enabled?: boolean;
  hidden?: boolean;
  focused?: boolean;
  selected?: boolean;
  frame?: ElementFrame | null;
}

interface ClickElementFixture {
  windowFrame?: ElementFrame | null;
  elements: ElementSnapshotFixture[];
}

interface ElementCandidateResult {
  role: string;
  subrole: string;
  title: string;
  description: string;
  help: string;
  identifier: string;
  domId: string;
  enabled: boolean;
  visible: boolean;
  frame?: ElementFrame | null;
  usableFrame: boolean;
  clickPoint?: { x: number; y: number } | null;
  reason?: string | null;
}

interface ClickElementResult {
  ok: boolean;
  clicked: boolean;
  method: string;
  role: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  matchCount: number;
  clickedElement?: ElementCandidateResult | null;
  reason?: string | null;
  error?: string | null;
  candidates?: ElementCandidateResult[] | null;
}

async function runNativeMatch(
  spec: Record<string, unknown>,
  fixture: ClickElementFixture,
): Promise<{ exitCode: number; result: ClickElementResult }> {
  try {
    const { stdout } = await execFileAsync(HELPER_BIN, [
      'match-click-element',
      JSON.stringify(spec),
      JSON.stringify(fixture),
    ]);
    return { exitCode: 0, result: JSON.parse(stdout.trim()) as ClickElementResult };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string };
    const stdout = (e.stdout ?? '').trim();
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      result: JSON.parse(stdout) as ClickElementResult,
    };
  }
}

const ANTIGRAVITY_WINDOW: ElementFrame = { x: 56, y: 33, width: 1400, height: 900 };

describe('steward-helper click-element strict matching and frame guards', () => {
  it('match found: matches role + title/titleContains/description/help/label/identifier and targets element frame center (never window center)', async () => {
    if (process.platform !== 'darwin') return;
    const exists = await fs.access(HELPER_BIN).then(() => true).catch(() => false);
    if (!exists) return;

    const fixture: ClickElementFixture = {
      windowFrame: ANTIGRAVITY_WINDOW,
      elements: [
        { role: 'AXWindow', title: 'Antigravity', frame: ANTIGRAVITY_WINDOW, enabled: true },
        // Icon-only Antigravity button: empty AXTitle, accessible name in AXDescription & AXHelp
        {
          role: 'AXButton',
          title: '',
          description: 'Toggle Sidebar',
          help: 'Toggle Sidebar (⌘B)',
          identifier: 'antigravity.toggleSidebar',
          domId: 'toggle-sidebar-btn',
          enabled: true,
          frame: { x: 664, y: 84, width: 28, height: 28 },
        },
        {
          role: 'AXButton',
          title: 'New Conversation',
          description: '',
          help: 'Start a new conversation',
          enabled: true,
          frame: { x: 1344, y: 84, width: 28, height: 28 },
        },
      ],
    };

    const windowCenterX = ANTIGRAVITY_WINDOW.x + ANTIGRAVITY_WINDOW.width / 2;
    const windowCenterY = ANTIGRAVITY_WINDOW.y + ANTIGRAVITY_WINDOW.height / 2;

    // 1. role + titleContains matches AXDescription even when AXTitle is empty
    const byTitleContains = await runNativeMatch(
      { role: 'AXButton', titleContains: 'Toggle Sidebar' },
      fixture,
    );
    expect(byTitleContains.exitCode).toBe(0);
    expect(byTitleContains.result.ok).toBe(true);
    expect(byTitleContains.result.role).toBe('AXButton');
    expect(byTitleContains.result.label).toBe('Toggle Sidebar');
    expect(byTitleContains.result.x).toBe(678); // 664 + 28/2
    expect(byTitleContains.result.y).toBe(98); // 84 + 28/2
    expect(byTitleContains.result.x).not.toBe(windowCenterX);
    expect(byTitleContains.result.y).not.toBe(windowCenterY);
    expect(byTitleContains.result.clickedElement).toMatchObject({
      role: 'AXButton',
      description: 'Toggle Sidebar',
      help: 'Toggle Sidebar (⌘B)',
      identifier: 'antigravity.toggleSidebar',
      usableFrame: true,
      frame: { x: 664, y: 84, width: 28, height: 28 },
      clickPoint: { x: 678, y: 98 },
    });

    // 2. role + title exact matches AXDescription
    const byTitle = await runNativeMatch({ role: 'AXButton', title: 'Toggle Sidebar' }, fixture);
    expect(byTitle.exitCode).toBe(0);
    expect(byTitle.result.ok).toBe(true);
    expect(byTitle.result.x).toBe(678);
    expect(byTitle.result.y).toBe(98);

    // 3. role + description / label / helpContains / identifier all resolve to the same button
    for (const spec of [
      { role: 'AXButton', description: 'Toggle Sidebar' },
      { role: 'AXButton', label: 'Toggle Sidebar' },
      { role: 'AXButton', helpContains: '⌘B' },
      { role: 'AXButton', titleContains: '⌘B' },
      { role: 'AXButton', identifier: 'antigravity.toggleSidebar' },
      { roles: ['AXButton'], domIds: ['toggle-sidebar-btn'] },
    ]) {
      const res = await runNativeMatch(spec, fixture);
      expect(res.exitCode).toBe(0);
      expect(res.result.ok).toBe(true);
      expect(res.result.x).toBe(678);
      expect(res.result.y).toBe(98);
    }
  });

  it('no match: refuses to click (never clicks window center) and returns ok:false with error and closest candidates', async () => {
    if (process.platform !== 'darwin') return;
    const exists = await fs.access(HELPER_BIN).then(() => true).catch(() => false);
    if (!exists) return;

    const fixture: ClickElementFixture = {
      windowFrame: ANTIGRAVITY_WINDOW,
      elements: [
        { role: 'AXWindow', title: 'Antigravity', frame: ANTIGRAVITY_WINDOW, enabled: true },
        {
          role: 'AXButton',
          title: '',
          description: 'Close Sidebar',
          help: 'Hide conversation sidebar',
          enabled: true,
          frame: { x: 664, y: 84, width: 28, height: 28 },
        },
        {
          role: 'AXButton',
          title: 'Search Conversations',
          description: '',
          enabled: true,
          frame: { x: 696, y: 84, width: 28, height: 28 },
        },
        {
          role: 'AXStaticText',
          title: 'Unrelated status text',
          enabled: true,
          frame: { x: 100, y: 890, width: 120, height: 18 },
        },
      ],
    };

    const res = await runNativeMatch(
      { role: 'AXButton', titleContains: 'Toggle Sidebar' },
      fixture,
    );
    expect(res.exitCode).toBe(1);
    expect(res.result.ok).toBe(false);
    expect(res.result.clicked).toBe(false);
    expect(res.result.reason).toBe('no_matching_element');
    expect(res.result.error).toContain('No element matched spec');
    expect(res.result.x).toBe(0);
    expect(res.result.y).toBe(0);

    const candidates = res.result.candidates ?? [];
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    // Closest candidate should be the AXButton with "Sidebar" in its description (NOT AXWindow!)
    expect(candidates.some((c) => c.role === 'AXWindow')).toBe(false);
    expect(candidates[0]).toMatchObject({
      role: 'AXButton',
      description: 'Close Sidebar',
      frame: { x: 664, y: 84, width: 28, height: 28 },
      usableFrame: true,
    });
  });

  it('rejects empty specs, empty criteria, and unsupported keys without ever matching AXWindow', async () => {
    if (process.platform !== 'darwin') return;
    const exists = await fs.access(HELPER_BIN).then(() => true).catch(() => false);
    if (!exists) return;

    const fixture: ClickElementFixture = {
      windowFrame: ANTIGRAVITY_WINDOW,
      elements: [
        { role: 'AXWindow', title: 'Antigravity', frame: ANTIGRAVITY_WINDOW, enabled: true },
        { role: 'AXButton', title: 'Toggle Sidebar', frame: { x: 664, y: 84, width: 28, height: 28 }, enabled: true },
      ],
    };

    const empty = await runNativeMatch({}, fixture);
    expect(empty.exitCode).toBe(1);
    expect(empty.result.ok).toBe(false);
    expect(empty.result.clicked).toBe(false);
    expect(empty.result.reason).toBe('empty_spec');

    const unsupported = await runNativeMatch({ role: 'AXButton', bogusKey: 'Toggle Sidebar' }, fixture);
    expect(unsupported.exitCode).toBe(1);
    expect(unsupported.result.ok).toBe(false);
    expect(unsupported.result.clicked).toBe(false);
    expect(unsupported.result.reason).toBe('unsupported_spec_keys');
    expect(unsupported.result.error).toContain('bogusKey');

    const emptyCriterion = await runNativeMatch({ role: 'AXButton', title: '   ' }, fixture);
    expect(emptyCriterion.exitCode).toBe(1);
    expect(emptyCriterion.result.ok).toBe(false);
    expect(emptyCriterion.result.clicked).toBe(false);
    expect(emptyCriterion.result.reason).toBe('empty_spec_criterion');
  });

  it('match without frame: refuses to click when matched element has missing, zero, hidden, or off-window frame', async () => {
    if (process.platform !== 'darwin') return;
    const exists = await fs.access(HELPER_BIN).then(() => true).catch(() => false);
    if (!exists) return;

    const cases: Array<{ name: string; elem: ElementSnapshotFixture; expectedFrameReason: string }> = [
      {
        name: 'missing frame (null)',
        elem: { role: 'AXButton', description: 'Toggle Sidebar', enabled: true, frame: null },
        expectedFrameReason: 'missing_frame',
      },
      {
        name: 'zero-sized frame',
        elem: { role: 'AXButton', description: 'Toggle Sidebar', enabled: true, frame: { x: 664, y: 84, width: 0, height: 0 } },
        expectedFrameReason: 'empty_or_tiny_frame',
      },
      {
        name: '1x1 sr-only frame',
        elem: { role: 'AXButton', description: 'Toggle Sidebar', enabled: true, frame: { x: 664, y: 84, width: 1, height: 1 } },
        expectedFrameReason: 'empty_or_tiny_frame',
      },
      {
        name: 'hidden element',
        elem: { role: 'AXButton', description: 'Toggle Sidebar', enabled: true, hidden: true, frame: { x: 664, y: 84, width: 28, height: 28 } },
        expectedFrameReason: 'element_hidden',
      },
      {
        name: 'off-window frame',
        elem: { role: 'AXButton', description: 'Toggle Sidebar', enabled: true, frame: { x: -9999, y: -9999, width: 28, height: 28 } },
        expectedFrameReason: 'outside_window_bounds',
      },
    ];

    for (const tc of cases) {
      const res = await runNativeMatch(
        { role: 'AXButton', titleContains: 'Toggle Sidebar' },
        {
          windowFrame: ANTIGRAVITY_WINDOW,
          elements: [
            { role: 'AXWindow', title: 'Antigravity', frame: ANTIGRAVITY_WINDOW, enabled: true },
            tc.elem,
            { role: 'AXButton', title: 'Search Conversations', enabled: true, frame: { x: 696, y: 84, width: 28, height: 28 } },
          ],
        },
      );
      expect(res.exitCode, tc.name).toBe(1);
      expect(res.result.ok, tc.name).toBe(false);
      expect(res.result.clicked, tc.name).toBe(false);
      expect(res.result.reason, tc.name).toBe('match_without_usable_frame');
      expect(res.result.error, tc.name).toContain(tc.expectedFrameReason);
      expect(res.result.candidates?.[0]).toMatchObject({
        role: 'AXButton',
        description: 'Toggle Sidebar',
        usableFrame: false,
        reason: tc.expectedFrameReason,
      });
    }
  });

  it('refuses tied matches unless the selector disambiguates them', async () => {
    if (process.platform !== 'darwin' || !await fs.access(HELPER_BIN).then(() => true, () => false)) return;
    const fixture = {
      windowFrame: ANTIGRAVITY_WINDOW,
      elements: [200, 400].map(x => ({
        role: 'AXButton', title: 'Apply', enabled: true, frame: { x, y: 84, width: 28, height: 28 },
      })),
    };
    const result = await runNativeMatch({ role: 'AXButton', title: 'Apply' }, fixture);
    expect(result).toMatchObject({ exitCode: 1, result: { clicked: false, reason: 'ambiguous_element' } });
    const explicit = await runNativeMatch({ role: 'AXButton', title: 'Apply', index: 1 }, fixture);
    expect(explicit).toMatchObject({ exitCode: 0, result: { x: 414 } });
  });

  it('multiple matches: deterministically picks visible + enabled + tighter match first and reports which one was selected', async () => {
    if (process.platform !== 'darwin') return;
    const exists = await fs.access(HELPER_BIN).then(() => true).catch(() => false);
    if (!exists) return;

    const fixture: ClickElementFixture = {
      windowFrame: ANTIGRAVITY_WINDOW,
      elements: [
        // 1. Frameless match (must be skipped)
        {
          treeIndex: 1,
          role: 'AXButton',
          description: 'Toggle Sidebar',
          enabled: true,
          frame: null,
        },
        // 2. Disabled match with valid frame (must lose to enabled)
        {
          treeIndex: 2,
          role: 'AXButton',
          description: 'Toggle Sidebar',
          enabled: false,
          frame: { x: 100, y: 84, width: 28, height: 28 },
        },
        // 3. Enabled but looser substring match
        {
          treeIndex: 3,
          role: 'AXButton',
          description: 'Toggle Sidebar Layout Options Menu',
          enabled: true,
          frame: { x: 200, y: 84, width: 28, height: 28 },
        },
        // 4. Visible + enabled + exact label match (winner!)
        {
          treeIndex: 4,
          role: 'AXButton',
          description: 'Toggle Sidebar',
          enabled: true,
          frame: { x: 664, y: 84, width: 28, height: 28 },
        },
      ],
    };

    const res = await runNativeMatch(
      { role: 'AXButton', titleContains: 'Toggle Sidebar' },
      fixture,
    );
    expect(res.exitCode).toBe(0);
    expect(res.result.ok).toBe(true);
    expect(res.result.matchCount).toBe(3); // 3 usable matches (frameless excluded from usable)
    expect(res.result.x).toBe(678); // element #4 center
    expect(res.result.y).toBe(98);
    expect(res.result.clickedElement).toMatchObject({
      role: 'AXButton',
      description: 'Toggle Sidebar',
      enabled: true,
      visible: true,
      frame: { x: 664, y: 84, width: 28, height: 28 },
    });

    // Out-of-range index fails cleanly without clicking
    const badIdx = await runNativeMatch(
      { role: 'AXButton', titleContains: 'Toggle Sidebar', index: 9 },
      fixture,
    );
    expect(badIdx.exitCode).toBe(1);
    expect(badIdx.result.ok).toBe(false);
    expect(badIdx.result.clicked).toBe(false);
    expect(badIdx.result.reason).toBe('index_out_of_range');
  });
});

describe('steward-os.sh / click-element.sh / ide-adapters.mjs integration guards', () => {
  it('steward-os.sh click-element propagates non-zero exit and ok:false JSON when helper is missing or args are invalid', async () => {
    if (process.platform !== 'darwin') return;
    const tmpHome = await makeTempDir('steward-click-el-');

    // Missing helper binary -> exit 1 + ok:false JSON
    let errMissing: { code?: number; stdout?: string } = {};
    try {
      await execFileAsync(OS_SH, ['click-element', '51068', 'mac-6150', '{"role":"AXButton","title":"Toggle Sidebar"}'], {
        env: {
          ...process.env,
          STEWARD_HOME: tmpHome,
          STEWARD_HELPER_BIN: path.join(tmpHome, 'does-not-exist'),
        },
      });
      throw new Error('Expected click-element to exit non-zero when helper is missing');
    } catch (err: unknown) {
      errMissing = err as { code?: number; stdout?: string };
    }
    expect(errMissing.code).toBe(1);
    expect(JSON.parse((errMissing.stdout ?? '').trim())).toMatchObject({
      ok: false,
      clicked: false,
      reason: 'helper_missing',
    });

    // Missing spec argument -> exit 1 + ok:false JSON
    let errArgs: { code?: number; stdout?: string } = {};
    try {
      await execFileAsync(CLICK_ELEMENT_SH, ['51068', 'mac-6150'], {
        env: { ...process.env, STEWARD_HOME: tmpHome },
      });
      throw new Error('Expected click-element.sh to exit non-zero when spec is missing');
    } catch (err: unknown) {
      errArgs = err as { code?: number; stdout?: string };
    }
    expect(errArgs.code).toBe(1);
    expect(JSON.parse((errArgs.stdout ?? '').trim())).toMatchObject({
      ok: false,
      clicked: false,
      reason: 'invalid_arguments',
    });
  });

  it('ide-adapters.mjs findMatchingElement supports AXDescription/AXHelp/identifier, ranks enabled+usable first, and never matches frameless or empty specs', async () => {
    const ui = {
      windowX: 56,
      windowY: 33,
      windowWidth: 1400,
      windowHeight: 900,
      elements: [
        { role: 'AXWindow', title: 'Antigravity', x: 56, y: 33, width: 1400, height: 900, enabled: true },
        { role: 'AXButton', title: '', description: 'Toggle Sidebar', help: 'Toggle Sidebar (⌘B)', x: 664, y: 84, width: 0, height: 0, enabled: true },
        { role: 'AXButton', title: '', description: 'Toggle Sidebar', help: 'Toggle Sidebar (⌘B)', x: 200, y: 84, width: 28, height: 28, enabled: false },
        { role: 'AXButton', title: '', description: 'Toggle Sidebar', help: 'Toggle Sidebar (⌘B)', identifier: 'toggle.sidebar', x: 664, y: 84, width: 28, height: 28, enabled: true },
      ],
    };

    // Empty spec and unknown keys never match anything
    expect(findMatchingElement(ui, {})).toEqual([]);
    expect(findMatchingElement(ui, { bogus: 'Toggle Sidebar' })).toEqual([]);

    // Matches via AXDescription / AXHelp / identifier and puts usable + enabled first
    const hits = findMatchingElement(ui, { role: 'AXButton', titleContains: 'Toggle Sidebar' });
    expect(hits.length).toBe(3);
    expect(hits[0]).toMatchObject({ identifier: 'toggle.sidebar', x: 664, y: 84, width: 28, height: 28, enabled: true });

    // ide-action with only frameless Toggle Sidebar button does NOT click window center
    const mouseClicks: Array<{ x: number; y: number }> = [];
    const axCalls: Array<Record<string, unknown>> = [];
    const framelessUi = {
      windowX: 56,
      windowY: 33,
      windowWidth: 1400,
      windowHeight: 900,
      windowTitle: 'Antigravity',
      trusted: true,
      elements: [
        { role: 'AXButton', title: '', description: 'Toggle Sidebar', x: 664, y: 84, width: 0, height: 0, enabled: true },
      ],
    };
    const res = await runIdeAction(
      { action: 'list-chats', agentKind: 'antigravity', pid: 51068, app: 'Antigravity', windowId: 'mac-6150' },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => framelessUi,
        clickElement: async (_pid: number, _winId: string, spec: Record<string, unknown>) => {
          axCalls.push(spec);
          return { ok: false, clicked: false, reason: 'match_without_usable_frame' };
        },
        mouseClick: async (x: number, y: number) => {
          mouseClicks.push({ x, y });
          return { clicked: true, x, y };
        },
        typeText: async () => ({ typed: true }),
        hotkey: async () => ({ sent: true }),
        readText: async () => ({ text: '', trusted: true }),
      },
    );
    expect(mouseClicks).toEqual([]);
    expect(axCalls.length).toBeGreaterThan(0);
    expect(res.ok).toBe(false);
  });
});
