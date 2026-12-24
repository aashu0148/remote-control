import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/index.js';
import {
  detectVscodeClaudeTabs,
  extractChatContent,
  findMatchingElement,
  messageAlreadyInChat,
  runIdeAction,
} from '../scripts/macos/ide-adapters.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(process.cwd());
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

const VSCODE_CHROME_TEXT = [
  'Claude Code — sword-game',
  'EXPLORER',
  'SWORD-GAME',
  'assets',
  'scenes',
  'src',
  'package.json',
  'tsconfig.json',
  'README.md',
  'OUTLINE',
  'TIMELINE',
  'Claude Code',
  'Chapter 1 real stages',
  'Ask Claude...',
  'Plan mode',
  'Sonnet 4.5',
  'main*',
  '0 0',
  'Ln 1, Col 1',
  'Spaces: 2',
  'UTF-8',
  'LF',
  'TypeScript',
  'Prettier',
  'Go Live',
  'Notifications',
].join('\n');

function makeVscodeBaseUi(overrides: {
  windowTitle?: string;
  tabs?: Array<{ title: string; selected: boolean; x: number; width?: number }>;
  composerValue?: string;
  extraElements?: Array<Record<string, unknown>>;
} = {}) {
  const tabs = overrides.tabs ?? [
    { title: 'Chapter 1 real stages', selected: false, x: 280, width: 200 },
    { title: 'Claude Code', selected: true, x: 486, width: 150 },
  ];
  return {
    trusted: true,
    matchedWindow: true,
    windowTitle: overrides.windowTitle ?? 'Claude Code — sword-game',
    windowX: 156,
    windowY: 91,
    windowWidth: 1200,
    windowHeight: 800,
    elements: [
      // Left Explorer sidebar items
      { role: 'AXStaticText', title: 'EXPLORER', value: 'EXPLORER', x: 170, y: 150, width: 100, height: 20, domId: 'workbench.parts.sidebar' },
      { role: 'AXRow', title: 'package.json', value: 'package.json', x: 170, y: 210, width: 180, height: 22, domId: 'workbench.view.explorer' },
      // Code file tab (should NOT be treated as a Claude chat tab)
      { role: 'AXRadioButton', subrole: 'AXTabButton', title: 'stage1.ts', selected: false, x: 1120, y: 125, width: 110, height: 32 },
      // Claude tabs
      ...tabs.map((t) => ({
        role: 'AXRadioButton',
        subrole: 'AXTabButton',
        title: t.title,
        description: `${t.title}, tab`,
        selected: t.selected,
        x: t.x,
        y: 125,
        width: t.width ?? 180,
        height: 32,
      })),
      // Toolbar buttons & unrelated Cancel button (must not cause false-positive stopButtonVisible)
      { role: 'AXButton', title: 'Session history', description: 'Session history', x: 1260, y: 168, width: 28, height: 28 },
      { role: 'AXButton', title: 'New session', description: 'New session', x: 1292, y: 168, width: 28, height: 28 },
      { role: 'AXButton', title: 'Cancel', description: 'Cancel search', x: 240, y: 190, width: 24, height: 24 },
      // Composer & Send button
      {
        role: 'AXTextArea',
        title: 'Message input',
        description: 'Ask Claude',
        value: overrides.composerValue ?? '',
        x: 420,
        y: 760,
        width: 720,
        height: 44,
      },
      { role: 'AXButton', title: 'Send message', description: 'Send message', x: 1110, y: 770, width: 28, height: 28 },
      // Bottom status bar items
      { role: 'AXStaticText', title: 'main*', value: 'main*', x: 170, y: 874, width: 60, height: 18, domId: 'status.scm.0' },
      { role: 'AXStaticText', title: 'Spaces: 2', value: 'Spaces: 2', x: 960, y: 874, width: 70, height: 18, domId: 'status.editor.indentation' },
      ...(overrides.extraElements ?? []),
    ],
  };
}

describe('IDE delivery verification, read-reply chrome filtering, and VS Code multi-tab Claude routing', () => {
  it.each(['auto', 'codex'])('opens the selected Codex New chat control in VS Code (%s)', async panel => {
    const controls = [
      { role: 'AXRadioButton', description: 'Claude Code', selected: false },
      { role: 'AXRadioButton', description: 'Codex', selected: true },
      { role: 'AXButton', description: 'New chat', x: 1390, y: 110, width: 22, height: 22 },
      { role: 'AXTextArea', description: 'Ask for follow-up changes', x: 890, y: 760, width: 510, height: 40 },
    ];
    const ui = { windowX: 0, windowY: 0, windowWidth: 1440, windowHeight: 900, elements: [
      ...controls, { role: 'AXButton', title: 'Review changes', x: 900, y: 110, width: 370, height: 20 },
    ] };
    const focus = async () => ({ focused: true, verified: true, onCurrentSpace: true });
    let opened = false;
    const clickElement = vi.fn(async (_pid, _id, spec) => {
      const [hit] = findMatchingElement(ui, spec);
      opened = hit?.description === 'New chat';
      return { clicked: opened, label: hit?.description };
    });
    const result = await runIdeAction(
      { action: 'new-chat', agentKind: 'vscode', pid: 123, app: 'Code', windowId: 'mac-42', panel },
      { preferClickElement: true, focusWindow: focus, verifyFocus: focus, sleep: async () => {},
        inspectUI: async () => opened ? { ...ui, elements: controls } : ui,
        readText: async () => ({ text: '' }), clickElement },
    );
    expect(clickElement).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ verified: true, panel: 'codex', buttonClicked: 'New chat' });
  });

  it('reproduces the false-positive bug: returns delivered:false when composer stays empty and readText only has window chrome', async () => {
    // Exact bug scenario: single Untitled Claude tab (so no tab switch occurs), composer starts empty and
    // stays empty after paste+Enter, readText returns only VS Code sidebar/status-bar chrome (even with a
    // changing status bar timer like WakaTime "12 mins" -> "13 mins" and an existing Cancel button in UI).
    const ui = makeVscodeBaseUi({
      windowTitle: 'Claude Code — sword-game',
      tabs: [{ title: 'Claude Code', selected: true, x: 280, width: 150 }],
      composerValue: '',
    });

    const singleTabChromeText = VSCODE_CHROME_TEXT.split('\n')
      .filter((l) => l !== 'Chapter 1 real stages')
      .join('\n');

    let readCalls = 0;
    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: 'Implement the Chapter 1 real stages boss encounter with parry timing and wave spawning',
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => ui,
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async () => ({ typed: true }),
        hotkey: async () => ({ sent: true }),
        readText: async () => {
          readCalls += 1;
          // Even if status bar WakaTime ticks from "12 mins" to "13 mins", that is chrome — NOT delivery!
          return {
            source: 'accessibility',
            text: `${singleTabChromeText}\n${readCalls === 1 ? '12 mins' : '13 mins'}`,
            trusted: true,
            matchedWindow: true,
          };
        },
      },
    );

    expect(res.ok).toBe(false);
    expect(res.verified).toBe(false);
    expect(res.delivered).toBe(false);
    expect((res as { reason?: string }).reason).toBe('chat_unreadable_chrome_only');
    expect(res.error).toContain('window chrome');
  });

  it('returns delivered:false with reason message_not_seen_in_chat when chat is readable but sent text never arrives', async () => {
    const ui = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 real stages — sword-game',
      tabs: [{ title: 'Chapter 1 real stages', selected: true, x: 280, width: 200 }],
      composerValue: '',
    });
    const unchangedChatText = `${VSCODE_CHROME_TEXT}\nUser: Set up the Chapter 1 tilemap.\nDone — created the stage 1 tilemap in src/stages/chapter1.ts.`;

    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: 'Now add the mini-boss parry mechanic and test it thoroughly',
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => ui,
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async () => ({ typed: true }),
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          source: 'accessibility',
          text: unchangedChatText,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(res.ok).toBe(false);
    expect(res.verified).toBe(false);
    expect(res.delivered).toBe(false);
    expect((res as { reason?: string }).reason).toBe('message_not_seen_in_chat');
    expect(res.selectedChat).toBe('Chapter 1 real stages');
  });

  it('reports delivered:true only when sent text actually appears in chat OR composer clearly empties after send AND a new user message appears', async () => {
    const uiBase = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 real stages — sword-game',
      tabs: [{ title: 'Chapter 1 real stages', selected: true, x: 280, width: 200 }],
      composerValue: '',
    });
    const prompt = 'Add a 180ms parry window to the Chapter 1 boss arena and run vitest';
    const uiWithStuckComposer = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 real stages — sword-game',
      tabs: [{ title: 'Chapter 1 real stages', selected: true, x: 280, width: 200 }],
      composerValue: prompt,
    });

    // Case A: composer holds sent text -> Send button clicked -> composer empties AND a new collapsed user message appears
    let sentViaButton = false;
    let typed = false;
    const resButtonSend = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: prompt,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => {
          if (typed && !sentViaButton) return uiWithStuckComposer;
          return uiBase;
        },
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => {
          // Clicking Send button (x=1124, y=784)
          if (x > 1050 && y > 750) sentViaButton = true;
          return { clicked: true, method: 'mouse_click', x, y };
        },
        typeText: async () => {
          typed = true;
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          source: 'accessibility',
          text: sentViaButton
            ? `${VSCODE_CHROME_TEXT}\nPrevious reply about stage 1.\nUser: [Pasted text #1 +12 lines]`
            : `${VSCODE_CHROME_TEXT}\nPrevious reply about stage 1.`,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(resButtonSend.ok).toBe(true);
    expect(resButtonSend.verified).toBe(true);
    expect(resButtonSend.delivered).toBe(true);
    expect(resButtonSend.method).toBe('composer_paste_and_send_button');
    expect(resButtonSend.selectedChat).toBe('Chapter 1 real stages');

    // Case B: composer empties after Send button, but NO new user message appeared -> must fail!
    sentViaButton = false;
    typed = false;
    const resEmptiedNoMsg = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: prompt,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => {
          if (typed && !sentViaButton) return uiWithStuckComposer;
          return uiBase;
        },
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => {
          if (x > 1050 && y > 750) sentViaButton = true;
          return { clicked: true, method: 'mouse_click', x, y };
        },
        typeText: async () => {
          typed = true;
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          source: 'accessibility',
          text: `${VSCODE_CHROME_TEXT}\nPrevious reply about stage 1.`,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(resEmptiedNoMsg.ok).toBe(false);
    expect(resEmptiedNoMsg.verified).toBe(false);
    expect(resEmptiedNoMsg.delivered).toBe(false);
    expect((resEmptiedNoMsg as { reason?: string }).reason).toBe('message_not_seen_in_chat');
  });

  it('read-reply fails (verified:false) when Accessibility only returns window chrome or empty text, and strips chrome when real chat content exists', async () => {
    const ui = makeVscodeBaseUi();

    // 1. Chrome-only readText -> verified: false
    const chromeOnlyRes = await runIdeAction(
      { action: 'read-reply', agentKind: 'vscode', pid: 718, app: 'Code', windowId: 'mac-82', panel: 'claude' },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true }),
        verifyFocus: async () => ({ focused: true, verified: true }),
        inspectUI: async () => ui,
        readText: async () => ({ source: 'accessibility', text: VSCODE_CHROME_TEXT, trusted: true, matchedWindow: true }),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async () => ({ clicked: false }),
        typeText: async () => ({ typed: true }),
        hotkey: async () => ({ sent: true }),
      },
    );

    expect(chromeOnlyRes.ok).toBe(false);
    expect(chromeOnlyRes.verified).toBe(false);
    expect(chromeOnlyRes.replyText).toBe('');
    expect((chromeOnlyRes as { reason?: string }).reason).toBe('chrome_only_no_chat_content');
    expect(chromeOnlyRes.error).toContain('window chrome');

    // 2. Empty readText -> verified: false
    const emptyRes = await runIdeAction(
      { action: 'read-reply', agentKind: 'vscode', pid: 718, app: 'Code', windowId: 'mac-82', panel: 'claude' },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true }),
        verifyFocus: async () => ({ focused: true, verified: true }),
        inspectUI: async () => ui,
        readText: async () => ({ source: 'accessibility', text: '', trusted: true, matchedWindow: true }),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async () => ({ clicked: false }),
        typeText: async () => ({ typed: true }),
        hotkey: async () => ({ sent: true }),
      },
    );

    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.verified).toBe(false);
    expect((emptyRes as { reason?: string }).reason).toBe('no_chat_content');

    // 3. Real chat content mixed with chrome -> verified: true and chrome stripped
    const realChat = `${VSCODE_CHROME_TEXT}\nUser: Build Chapter 1 boss arena.\nImplemented the boss arena in src/stages/boss.ts with 3 attack phases.`;
    const realRes = await runIdeAction(
      { action: 'read-reply', agentKind: 'vscode', pid: 718, app: 'Code', windowId: 'mac-82', panel: 'claude' },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true }),
        verifyFocus: async () => ({ focused: true, verified: true }),
        inspectUI: async () => ui,
        readText: async () => ({ source: 'accessibility', text: realChat, trusted: true, matchedWindow: true }),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async () => ({ clicked: false }),
        typeText: async () => ({ typed: true }),
        hotkey: async () => ({ sent: true }),
      },
    );

    expect(realRes.ok).toBe(true);
    expect(realRes.verified).toBe(true);
    expect(realRes.replyText).toContain('Implemented the boss arena');
    expect(realRes.replyText).not.toContain('EXPLORER');
    expect(realRes.replyText).not.toContain('Spaces: 2');
    expect(realRes.replyText).not.toContain('Prettier');

    // Unit check on extractChatContent helper
    const filtered = extractChatContent(VSCODE_CHROME_TEXT, ui, { id: 'vscode' });
    expect(filtered.hasChatContent).toBe(false);
    expect(filtered.text).toBe('');
  });

  it('auto-switches from an active empty Untitled Claude tab to the single real named Claude tab and reports which tab was used', async () => {
    const untitledActiveUi = makeVscodeBaseUi({
      windowTitle: 'Claude Code — sword-game',
      tabs: [
        { title: 'Chapter 1 real stages', selected: false, x: 280, width: 200 },
        { title: 'Claude Code', selected: true, x: 486, width: 150 },
      ],
    });
    const chapterActiveUi = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 real stages — sword-game',
      tabs: [
        { title: 'Chapter 1 real stages', selected: true, x: 280, width: 200 },
        { title: 'Claude Code', selected: false, x: 486, width: 150 },
      ],
    });

    // Verify tab detector ignores stage1.ts and finds both Claude tabs
    const detected = detectVscodeClaudeTabs(untitledActiveUi, 'claude');
    expect(detected.map((t) => ({ title: t.title, untitled: t.untitled, active: t.active }))).toEqual([
      { title: 'Chapter 1 real stages', untitled: false, active: false },
      { title: 'Claude Code', untitled: true, active: true },
    ]);

    let activeTab = 'Claude Code';
    let deliveredInChapter = '';
    const clicks: Array<{ x: number; y: number }> = [];

    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: 'Add parry sparks and camera shake on perfect parry',
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => (activeTab === 'Chapter 1 real stages' ? chapterActiveUi : untitledActiveUi),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => {
          clicks.push({ x, y });
          // Tab click inside "Chapter 1 real stages" tab bounds (x=280..480, y=125..157)
          if (x >= 280 && x <= 440 && y >= 125 && y <= 157) {
            activeTab = 'Chapter 1 real stages';
          }
          return { clicked: true, method: 'mouse_click', x, y };
        },
        typeText: async (text: string) => {
          if (activeTab === 'Chapter 1 real stages') {
            deliveredInChapter = text;
          }
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => {
          if (activeTab === 'Claude Code') {
            return { source: 'accessibility', text: VSCODE_CHROME_TEXT, trusted: true, matchedWindow: true };
          }
          return {
            source: 'accessibility',
            text: deliveredInChapter
              ? `${VSCODE_CHROME_TEXT}\nExisting Chapter 1 discussion.\nUser: ${deliveredInChapter}`
              : `${VSCODE_CHROME_TEXT}\nExisting Chapter 1 discussion.`,
            trusted: true,
            matchedWindow: true,
          };
        },
      },
    );

    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.delivered).toBe(true);
    expect(res.selectedChat).toBe('Chapter 1 real stages');
    expect((res as { switchedFromTab?: string }).switchedFromTab).toBe('Claude Code');
    expect((res as { availableChats?: string[] }).availableChats).toEqual(['Chapter 1 real stages', 'Claude Code']);
    expect(res.detail).toContain('Chapter 1 real stages');
    expect(deliveredInChapter).toBe('Add parry sparks and camera shake on perfect parry');
    // Tab click should hit the left side of the tab title (safely away from right-side close button at x=460..480)
    expect(clicks[0].x).toBeGreaterThanOrEqual(280);
    expect(clicks[0].x).toBeLessThan(440);
  });

  it('refuses to silently paste into an empty Untitled tab when multiple named Claude tabs exist, and supports explicit chatTitle selection', async () => {
    const multiTabUntitledActiveUi = makeVscodeBaseUi({
      windowTitle: 'Claude Code — sword-game',
      tabs: [
        { title: 'Chapter 1 real stages', selected: false, x: 280, width: 190 },
        { title: 'Boss AI refactor', selected: false, x: 476, width: 170 },
        { title: 'Claude Code', selected: true, x: 652, width: 140 },
      ],
    });
    const bossTabActiveUi = makeVscodeBaseUi({
      windowTitle: 'Boss AI refactor — sword-game',
      tabs: [
        { title: 'Chapter 1 real stages', selected: false, x: 280, width: 190 },
        { title: 'Boss AI refactor', selected: true, x: 476, width: 170 },
        { title: 'Claude Code', selected: false, x: 652, width: 140 },
      ],
    });

    const typedCalls: string[] = [];
    const ambigRes = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: 'Refactor phase 2 telegraph timing',
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => multiTabUntitledActiveUi,
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async (text: string) => {
          typedCalls.push(text);
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({ source: 'accessibility', text: VSCODE_CHROME_TEXT, trusted: true, matchedWindow: true }),
      },
    );

    expect(ambigRes.ok).toBe(false);
    expect(ambigRes.verified).toBe(false);
    expect(ambigRes.delivered).toBe(false);
    expect((ambigRes as { reason?: string }).reason).toBe('ambiguous_claude_tabs');
    expect((ambigRes as { availableChats?: string[] }).availableChats).toEqual([
      'Chapter 1 real stages',
      'Boss AI refactor',
      'Claude Code',
    ]);
    expect(typedCalls).toEqual([]);

    // Now specify chatTitle: "Boss AI refactor" -> switches to that exact tab and delivers!
    let activeTab = 'Claude Code';
    let sentText = '';
    const explicitRes = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        chatTitle: 'Boss AI refactor',
        message: 'Refactor phase 2 telegraph timing',
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => (activeTab === 'Boss AI refactor' ? bossTabActiveUi : multiTabUntitledActiveUi),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => {
          if (x >= 476 && x <= 620 && y >= 125 && y <= 157) {
            activeTab = 'Boss AI refactor';
          }
          return { clicked: true, method: 'mouse_click', x, y };
        },
        typeText: async (text: string) => {
          sentText = text;
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          source: 'accessibility',
          text:
            activeTab === 'Boss AI refactor' && sentText
              ? `${VSCODE_CHROME_TEXT}\nBoss AI notes.\nUser: ${sentText}`
              : activeTab === 'Boss AI refactor'
                ? `${VSCODE_CHROME_TEXT}\nBoss AI notes.`
                : VSCODE_CHROME_TEXT,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(explicitRes.ok).toBe(true);
    expect(explicitRes.verified).toBe(true);
    expect(explicitRes.delivered).toBe(true);
    expect(explicitRes.selectedChat).toBe('Boss AI refactor');
    expect((explicitRes as { switchedFromTab?: string }).switchedFromTab).toBe('Claude Code');

    // allowUntitledTab: true (used after --new-chat) allows sending into the active Untitled tab and reports it
    let untitledSentText = '';
    const newChatRes = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        allowUntitledTab: true,
        message: 'Start a fresh investigation of hitboxes',
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => multiTabUntitledActiveUi,
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async (text: string) => {
          untitledSentText = text;
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          source: 'accessibility',
          text: untitledSentText ? `${VSCODE_CHROME_TEXT}\nUser: ${untitledSentText}` : VSCODE_CHROME_TEXT,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(newChatRes.ok).toBe(true);
    expect(newChatRes.verified).toBe(true);
    expect(newChatRes.delivered).toBe(true);
    expect(newChatRes.selectedChat).toBe('Claude Code');
  });

  it('refuses to paste into an empty Untitled tab if switching to the single named Claude tab fails', async () => {
    const stuckUntitledUi = makeVscodeBaseUi({
      windowTitle: 'Claude Code — sword-game',
      tabs: [
        { title: 'Chapter 1 real stages', selected: false, x: 280, width: 200 },
        { title: 'Claude Code', selected: true, x: 486, width: 150 },
      ],
    });
    const typedCalls: string[] = [];

    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: 'Do not paste into the wrong tab',
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => stuckUntitledUi,
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async (text: string) => {
          typedCalls.push(text);
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({ source: 'accessibility', text: VSCODE_CHROME_TEXT, trusted: true, matchedWindow: true }),
      },
    );

    expect(res.ok).toBe(false);
    expect(res.verified).toBe(false);
    expect(res.delivered).toBe(false);
    expect((res as { reason?: string }).reason).toBe('tab_switch_failed');
    expect(typedCalls).toEqual([]);
  });

  it('idempotency: skips resend and reports alreadyDelivered when message (or its first ~80 chars) is already in the target chat', async () => {
    const meshyPrompt =
      "You're checking the wrong Chrome profile for Meshy. Meshy is logged in on Chrome Profile 2 (named Aashu) — switch to Profile 2 before downloading the Chapter 1 props.";
    const ui = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 props from Meshy — sword-game',
      tabs: [{ title: 'Chapter 1 props from Meshy', selected: true, x: 280, width: 220 }],
      composerValue: '',
    });

    const interactions: string[] = [];
    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: meshyPrompt,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => ui,
        clickElement: async () => {
          interactions.push('clickElement');
          return { clicked: true };
        },
        mouseClick: async () => {
          interactions.push('mouseClick');
          return { clicked: true };
        },
        typeText: async () => {
          interactions.push('typeText');
          return { typed: true };
        },
        hotkey: async () => {
          interactions.push('hotkey');
          return { sent: true };
        },
        readText: async () => ({
          source: 'accessibility',
          // Even if only the first ~90 chars are visible in the chat history (e.g. wrapped/truncated), it matches!
          text: `${VSCODE_CHROME_TEXT}\nUser: You're checking the wrong Chrome profile for Meshy. Meshy is logged in on Chrome Profile 2 (named Aashu)...\nSwitching to Chrome Profile 2 now.`,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.delivered).toBe(true);
    expect((res as { alreadyDelivered?: boolean }).alreadyDelivered).toBe(true);
    expect(res.method).toBe('already_in_chat');
    expect(res.detail).toContain('already delivered');
    // Zero clicks, zero pastes, zero keystrokes!
    expect(interactions).toEqual([]);

    // Short-command guard: "run tests" at the bottom blocks immediate duplicate, but allows repeating after a reply
    expect(
      messageAlreadyInChat(
        { allNonChromeLines: ['Earlier discussion', 'User: run tests'] },
        'run tests',
      ),
    ).toBe(true);
    expect(
      messageAlreadyInChat(
        {
          allNonChromeLines: [
            'User: run tests',
            'Line 1 of reply',
            'Line 2 of reply',
            'Line 3 of reply',
            'Line 4 of reply',
            'All 14 tests passed.',
          ],
        },
        'run tests',
      ),
    ).toBe(false);
  });

  it('prevents false failure when Chrome steals focus right after paste+Enter and the message actually landed in the chat', async () => {
    const meshyPrompt =
      "You're checking the wrong Chrome profile for Meshy. Meshy is logged in on Chrome Profile 2 (named Aashu).";
    const ui = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 props from Meshy — sword-game',
      tabs: [{ title: 'Chapter 1 props from Meshy', selected: true, x: 280, width: 220 }],
      composerValue: '',
    });

    let verifyCalls = 0;
    let messageDeliveredOnScreen = false;

    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: meshyPrompt,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => {
          verifyCalls += 1;
          // Focus is good before clicking composer and before typing; Chrome grabs focus right AFTER typing!
          if (verifyCalls <= 2) {
            return { focused: true, verified: true, onCurrentSpace: true, frontmostApp: 'Code' };
          }
          return {
            focused: false,
            verified: false,
            onCurrentSpace: true,
            frontmostApp: 'Google Chrome',
            reason: 'frontmost_is_Google Chrome',
          };
        },
        inspectUI: async () => ui,
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async () => {
          // Simulate message landing in VS Code right before Chrome steals focus and typeText reports error!
          messageDeliveredOnScreen = true;
          return {
            typed: false,
            refused: true,
            reason: 'frontmost_is_Google Chrome',
            error: 'Focus moved to Google Chrome during type-enter',
          };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          source: 'accessibility',
          text: messageDeliveredOnScreen
            ? `${VSCODE_CHROME_TEXT}\nChecking Meshy assets...\nUser: ${meshyPrompt}`
            : `${VSCODE_CHROME_TEXT}\nChecking Meshy assets...`,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.delivered).toBe(true);
    expect((res as { focusLostAfterSend?: boolean }).focusLostAfterSend).toBe(true);
    expect(res.selectedChat).toBe('Chapter 1 props from Meshy');
  });

  it('handles partial paste when focus is stolen between Cmd+V and Enter, and retries by submitting without double-pasting', async () => {
    const prompt = 'Switch to Chrome Profile 2 (Aashu) for Meshy downloads and retry export';
    const emptyComposerUi = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 props from Meshy — sword-game',
      tabs: [{ title: 'Chapter 1 props from Meshy', selected: true, x: 280, width: 220 }],
      composerValue: '',
    });
    const draftInComposerUi = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 props from Meshy — sword-game',
      tabs: [{ title: 'Chapter 1 props from Meshy', selected: true, x: 280, width: 220 }],
      composerValue: prompt,
    });

    // Attempt 1: Cmd+V lands in composer, then Chrome grabs focus before Enter
    let pastedIntoComposer = false;
    let attempt1VerifyCalls = 0;
    const attempt1 = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: prompt,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => {
          attempt1VerifyCalls += 1;
          if (attempt1VerifyCalls <= 2) return { focused: true, verified: true, onCurrentSpace: true };
          return { focused: false, verified: false, onCurrentSpace: true, frontmostApp: 'Google Chrome', reason: 'frontmost_is_Google Chrome' };
        },
        inspectUI: async () => (pastedIntoComposer ? draftInComposerUi : emptyComposerUi),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async () => {
          pastedIntoComposer = true;
          return { typed: false, refused: true, reason: 'frontmost_is_Google Chrome', error: 'Refused type-enter' };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          source: 'accessibility',
          // read-ax echoes unsent composer value too — extractChatContent must strip composer value so it isn't mistaken for chat!
          text: pastedIntoComposer ? `${VSCODE_CHROME_TEXT}\nEarlier chat.\n${prompt}` : `${VSCODE_CHROME_TEXT}\nEarlier chat.`,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(attempt1.ok).toBe(false);
    expect(attempt1.delivered).toBe(false);
    expect((attempt1 as { partialPaste?: boolean }).partialPaste).toBe(true);
    expect((attempt1 as { reason?: string }).reason).toBe('focus_lost_after_paste_in_composer');

    // Attempt 2: Retry sees prompt already in composer -> presses Return WITHOUT calling typeText again!
    let submitted = false;
    let typeCalled = 0;
    const hotkeys: string[] = [];
    const attempt2 = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: prompt,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => (submitted ? emptyComposerUi : draftInComposerUi),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async () => {
          typeCalled += 1;
          return { typed: true };
        },
        hotkey: async (combo: string) => {
          hotkeys.push(combo);
          if (combo === 'return') submitted = true;
          return { sent: true };
        },
        readText: async () => ({
          source: 'accessibility',
          text: submitted ? `${VSCODE_CHROME_TEXT}\nEarlier chat.\nUser: ${prompt}` : `${VSCODE_CHROME_TEXT}\nEarlier chat.\n${prompt}`,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(attempt2.ok).toBe(true);
    expect(attempt2.verified).toBe(true);
    expect(attempt2.delivered).toBe(true);
    expect(attempt2.method).toBe('composer_draft_enter');
    expect(typeCalled).toBe(0);
    expect(hotkeys).toEqual(['return']);
  });

  it('replaces a partial prefix in the composer with cmd+a before pasting, and avoids double-submit when message already appeared', async () => {
    const prompt = 'Download the Chapter 1 Meshy props from Chrome Profile 2 and import to assets/';
    const partialPrefixUi = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 props from Meshy — sword-game',
      tabs: [{ title: 'Chapter 1 props from Meshy', selected: true, x: 280, width: 220 }],
      composerValue: 'Download the Chapter 1',
    });
    const emptyUi = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 props from Meshy — sword-game',
      tabs: [{ title: 'Chapter 1 props from Meshy', selected: true, x: 280, width: 220 }],
      composerValue: '',
    });

    const hotkeys: string[] = [];
    let typed = false;
    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: prompt,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => (typed ? emptyUi : partialPrefixUi),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async () => {
          typed = true;
          return { typed: true };
        },
        hotkey: async (combo: string) => {
          hotkeys.push(combo);
          return { sent: true };
        },
        readText: async () => ({
          source: 'accessibility',
          text: typed ? `${VSCODE_CHROME_TEXT}\nUser: ${prompt}` : `${VSCODE_CHROME_TEXT}\nEarlier chat.`,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(res.ok).toBe(true);
    expect(res.delivered).toBe(true);
    expect(hotkeys).toContain('cmd+a');
  });

  it('treats queued messages as delivered instead of falsely failing when the agent is busy', async () => {
    const prompt = 'After this build finishes, run the stage 1 smoke test suite';
    const beforeUi = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 real stages — sword-game',
      tabs: [{ title: 'Chapter 1 real stages', selected: true, x: 280, width: 200 }],
      composerValue: '',
    });
    const afterQueuedUi = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 real stages — sword-game',
      tabs: [{ title: 'Chapter 1 real stages', selected: true, x: 280, width: 200 }],
      composerValue: '',
      extraElements: [
        { role: 'AXStaticText', title: '1 queued', value: '1 queued', x: 430, y: 720, width: 90, height: 20 },
      ],
    });

    let typed = false;
    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'vscode',
        pid: 718,
        app: 'Code',
        windowId: 'mac-82',
        panel: 'claude',
        message: prompt,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => (typed ? afterQueuedUi : beforeUi),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async () => {
          typed = true;
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          source: 'accessibility',
          text: typed
            ? `${VSCODE_CHROME_TEXT}\nStreaming build output...\n1 queued`
            : `${VSCODE_CHROME_TEXT}\nStreaming build output...`,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.delivered).toBe(true);
    expect((res as { queued?: boolean }).queued).toBe(true);
  });

  it('new-chat ignores chrome ticks and reports verified:true when a new Claude tab opened even if focus drifted afterward', async () => {
    const beforeUi = makeVscodeBaseUi({
      windowTitle: 'Chapter 1 real stages — sword-game',
      tabs: [{ title: 'Chapter 1 real stages', selected: true, x: 280, width: 200 }],
    });
    const afterNewTabUi = makeVscodeBaseUi({
      windowTitle: 'Claude Code — sword-game',
      tabs: [
        { title: 'Chapter 1 real stages', selected: false, x: 280, width: 200 },
        { title: 'Claude Code', selected: true, x: 486, width: 150 },
      ],
    });

    let clicked = false;
    let verifyCount = 0;
    const res = await runIdeAction(
      { action: 'new-chat', agentKind: 'vscode', pid: 718, app: 'Code', windowId: 'mac-82', panel: 'claude' },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => {
          verifyCount += 1;
          if (verifyCount === 1) return { focused: true, verified: true, onCurrentSpace: true };
          return { focused: false, verified: false, onCurrentSpace: true, frontmostApp: 'Google Chrome', reason: 'frontmost_is_Google Chrome' };
        },
        inspectUI: async () => (clicked ? afterNewTabUi : beforeUi),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => {
          clicked = true;
          return { clicked: true, method: 'mouse_click', x, y };
        },
        typeText: async () => ({ typed: true }),
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          source: 'accessibility',
          text: clicked ? VSCODE_CHROME_TEXT : `${VSCODE_CHROME_TEXT}\nExisting Chapter 1 transcript.`,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
  });

  it('relay-message.sh and paste-media.sh enforce focus-chat-input JSON focused:false, idempotency, and post-error AX verification', async () => {
    const dir = await makeTempDir('steward-relay-audit-');
    const mockHelper = path.join(dir, 'mock-steward-helper');
    const typedLog = path.join(dir, 'typed.log');
    const sampleImg = path.join(dir, 'sample.png');
    await fs.writeFile(sampleImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    await fs.writeFile(
      mockHelper,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const cmd = args[0];
const mode = process.env.TEST_MODE || 'no_input_exit0';

if (cmd === 'focus') {
  console.log(JSON.stringify({ focused: true, verified: true, targetPid: Number(args[1]), targetWindowId: args[2], onCurrentSpace: true }));
  process.exit(0);
}
if (cmd === 'read-ax') {
  if (mode === 'already_delivered') {
    console.log(JSON.stringify({
      matchedWindow: true,
      focusedTitle: 'Chapter 1 props — sword-game',
      text: "User: You're checking the wrong Chrome profile for Meshy. Meshy is logged in on Chrome Profile 2 (named Aashu).",
    }));
    process.exit(0);
  }
  if (mode === 'recovered_after_type_fail') {
    const sawType = fs.existsSync(${JSON.stringify(typedLog)});
    console.log(JSON.stringify({
      matchedWindow: true,
      focusedTitle: 'Chapter 1 props — sword-game',
      text: sawType
        ? "Earlier chat.\\nUser: Switch to Chrome Profile 2 for Meshy and retry the download."
        : "Earlier chat.",
    }));
    process.exit(0);
  }
  console.log(JSON.stringify({ matchedWindow: true, text: 'Earlier chat.' }));
  process.exit(0);
}
if (cmd === 'safe-focus-chat-input') {
  if (mode === 'no_input_exit0') {
    // Regression: old steward-helper returned exit 0 with focused:false!
    console.log(JSON.stringify({ focused: false, reason: 'no_editable_input_found' }));
    process.exit(0);
  }
  console.log(JSON.stringify({ focused: true, role: 'AXTextArea', label: 'Message input' }));
  process.exit(0);
}
if (cmd === 'type') {
  fs.appendFileSync(${JSON.stringify(typedLog)}, args.join(' ') + '\\n');
  if (mode === 'recovered_after_type_fail') {
    console.log(JSON.stringify({ ok: false, refused: true, reason: 'frontmost_is_Google Chrome', error: 'Focus moved to Chrome' }));
    process.exit(4);
  }
  console.log(JSON.stringify({ typed: true }));
  process.exit(0);
}
if (cmd === 'paste-media') {
  console.log(JSON.stringify({ pasted: true, copied: true, kind: 'image', path: args[args.length - 1] }));
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const relayScript = path.join(REPO_ROOT, 'scripts/macos/relay-message.sh');
    const pasteScript = path.join(REPO_ROOT, 'scripts/macos/paste-media.sh');

    // 1. focus-chat-input returns focused:false with exit 0 -> relay-message.sh MUST refuse without typing!
    let noInputErr: (Error & { stdout?: string }) | null = null;
    try {
      await execFileAsync(relayScript, ['718', 'Code', 'should not type', 'mac-82', 'com.microsoft.VSCode'], {
        env: { ...process.env, STEWARD_HELPER_BIN: mockHelper, TEST_MODE: 'no_input_exit0' },
      });
    } catch (e) {
      noInputErr = e as Error & { stdout?: string };
    }
    expect(noInputErr).not.toBeNull();
    expect(JSON.parse((noInputErr?.stdout ?? '').trim())).toMatchObject({
      sent: false,
      refused: true,
      reason: 'no_editable_input_found',
    });
    expect(await fs.access(typedLog).then(() => true).catch(() => false)).toBe(false);

    // 2. Same guard for paste-media.sh when focus-chat-input returns focused:false with exit 0
    let pasteNoInputErr: (Error & { stdout?: string }) | null = null;
    try {
      await execFileAsync(pasteScript, ['718', 'Code', sampleImg, 'mac-82', 'com.microsoft.VSCode'], {
        env: { ...process.env, STEWARD_HELPER_BIN: mockHelper, TEST_MODE: 'no_input_exit0' },
      });
    } catch (e) {
      pasteNoInputErr = e as Error & { stdout?: string };
    }
    expect(pasteNoInputErr).not.toBeNull();
    expect(JSON.parse((pasteNoInputErr?.stdout ?? '').trim())).toMatchObject({
      pasted: false,
      refused: true,
      reason: 'no_editable_input_found',
    });

    // 3. Idempotency: message already in read-ax -> returns alreadyDelivered:true and NEVER calls type!
    const alreadyOut = await execFileAsync(
      relayScript,
      [
        '718',
        'Code',
        "You're checking the wrong Chrome profile for Meshy. Meshy is logged in on Chrome Profile 2 (named Aashu).",
        'mac-82',
        'com.microsoft.VSCode',
      ],
      { env: { ...process.env, STEWARD_HELPER_BIN: mockHelper, TEST_MODE: 'already_delivered' } },
    );
    expect(JSON.parse(alreadyOut.stdout.trim())).toMatchObject({
      sent: true,
      delivered: true,
      alreadyDelivered: true,
      method: 'already_in_chat',
    });
    expect(await fs.access(typedLog).then(() => true).catch(() => false)).toBe(false);

    // 4. Post-error AX verification: type exits 4 (Chrome stole focus), but message landed -> reports delivered:true!
    const recoveredOut = await execFileAsync(
      relayScript,
      ['718', 'Code', 'Switch to Chrome Profile 2 for Meshy and retry the download.', 'mac-82', 'com.microsoft.VSCode'],
      { env: { ...process.env, STEWARD_HELPER_BIN: mockHelper, TEST_MODE: 'recovered_after_type_fail' } },
    );
    expect(JSON.parse(recoveredOut.stdout.trim())).toMatchObject({
      sent: true,
      delivered: true,
      recoveredAfterFocusLoss: true,
    });
  });

  it('Host RelayManager: enforces idempotency, strict verification, post-error recovery, stale window rejection, and safe pasteMedia parsing', async () => {
    const homeDir = await makeTempDir('steward-relay-host-');
    await fs.writeFile(
      path.join(homeDir, 'config.json'),
      JSON.stringify({ host: '127.0.0.1', port: 0, startupState: 'active' }),
      'utf8',
    );
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);

    const runner = (host.inventory as unknown as {
      runner: { runOsScript: (action: string, args?: string[]) => Promise<string> };
    }).runner;

    let liveWindows = [
      {
        id: 'mac-82',
        app: 'Code',
        bundleId: 'com.microsoft.VSCode',
        pid: 718,
        title: 'Chapter 1 props from Meshy — sword-game',
        x: 156,
        y: 91,
        width: 1200,
        height: 800,
        focused: true,
        onCurrentSpace: true,
        minimized: false,
      },
    ];
    let windowText = 'Earlier Meshy discussion.';
    let relayMode: 'ok_no_appear' | 'error_but_landed' | 'normal' = 'normal';
    let relayCallCount = 0;

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'list-windows') return JSON.stringify(liveWindows);
      if (action === 'read-window') {
        return JSON.stringify({ source: windowText ? 'accessibility' : 'none', text: windowText, dialogs: [] });
      }
      if (action === 'relay-message') {
        relayCallCount += 1;
        if (relayMode === 'ok_no_appear') {
          return JSON.stringify({ sent: true });
        }
        if (relayMode === 'error_but_landed') {
          windowText = `${windowText}\nUser: ${args[2]}`;
          throw new Error('Command timed out after Enter');
        }
        windowText = `${windowText}\nUser: ${args[2]}`;
        return JSON.stringify({ sent: true });
      }
      if (action === 'paste-media') {
        return 'not-json-garbage';
      }
      return '{}';
    });

    await host.inventory.refresh(false);

    // 1. Unreadable / unchanged window must NOT falsely report delivered:true
    relayMode = 'ok_no_appear';
    windowText = '';
    const unverifiedRes = await host.relay.relayToWindow('mac-82', 'Check Meshy Chrome Profile 2 please', {
      liveViewActive: true,
    });
    expect(unverifiedRes.delivered).toBe(false);
    expect(unverifiedRes.reason).toBe('chat_unreadable_empty');

    // 2. Post-error recovery: relay-message throws timeout AFTER message landed -> reports delivered:true, recoveredAfterError:true!
    relayMode = 'error_but_landed';
    windowText = 'Earlier Meshy discussion.';
    const recoveredRes = await host.relay.relayToWindow(
      'mac-82',
      "You're checking the wrong Chrome profile for Meshy. Use Profile 2 (Aashu).",
      { liveViewActive: true },
    );
    expect(recoveredRes.delivered).toBe(true);
    expect(recoveredRes.recoveredAfterError).toBe(true);

    // 3. Idempotency: calling relayToWindow again with same message skips relay-message completely!
    const countBeforeRetry = relayCallCount;
    const retryRes = await host.relay.relayToWindow(
      'mac-82',
      "You're checking the wrong Chrome profile for Meshy. Use Profile 2 (Aashu).",
      { liveViewActive: true },
    );
    expect(retryRes.delivered).toBe(true);
    expect(retryRes.alreadyDelivered).toBe(true);
    expect(relayCallCount).toBe(countBeforeRetry);

    // 4. pasteMediaToWindow does not default pasted=true on invalid output
    const pasteRes = await host.relay.pasteMediaToWindow('mac-82', '/tmp/fake.png');
    expect(pasteRes.pasted).toBe(false);

    // 5. Stale window ID: if mac-82 closed since last poll, relayToWindow rejects immediately!
    liveWindows = [];
    await expect(
      host.relay.relayToWindow('mac-82', 'Message for closed window', { liveViewActive: true }),
    ).rejects.toThrow(/stale or closed/i);
  });
});
