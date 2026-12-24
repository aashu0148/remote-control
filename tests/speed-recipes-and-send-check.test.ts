import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  autoMineRecipesFromLogs,
  createStewardHost,
  extractStewardOsCallsFromCommand,
  formatRecipesPromptSection,
  listSavedRecipes,
  mineRepeatedSequencesFromLogs,
  saveRecipe,
  summarizeTraceSpeed,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';
import {
  buildDeliveryVerification,
  countMessageOccurrencesInChat,
  detectAgentActivityState,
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

describe('Item 1: Automatic recipe mining from traces.jsonl & audit.jsonl', () => {
  it('extracts steward-os.sh calls including shell variable aliases, quoted paths, and chained commands', () => {
    const cmd = [
      'OS="/Applications/Steward Dev.app/Contents/Resources/runtime/scripts/steward-os.sh";',
      '"$OS" focus-window 718 "Code" mac-82 "com.microsoft.VSCode" >/dev/null 2>&1 &&',
      '"$OS" read-window 718 "Code" mac-82 --no-ocr 2>&1 | tail -40',
    ].join(' ');

    const calls = extractStewardOsCallsFromCommand(cmd);
    expect(calls.map((c) => c.stepKey)).toEqual(['focus-window', 'read-window']);
    expect(calls[0].args).toEqual(['718', 'Code', 'mac-82', 'com.microsoft.VSCode']);
    expect(calls[1].args).toEqual(['718', 'Code', 'mac-82', '--no-ocr']);

    const ideCmd =
      'S="/Applications/Steward Dev.app/Contents/Resources/runtime/scripts/steward-os.sh"; ' +
      '"$S" ide-action switch-chat antigravity 2500 "Antigravity" mac-343 "" \'{"chatTitle":"Fix Bug"}\'; ' +
      '"$S" ide-action read-reply antigravity 2500 "Antigravity" mac-343 ""';
    const ideCalls = extractStewardOsCallsFromCommand(ideCmd);
    expect(ideCalls.map((c) => c.stepKey)).toEqual(['ide-action:switch-chat', 'ide-action:read-reply']);
  });

  it('mines repeated sequences from traces & audit logs, skips fragile clicks and redundant send+read, and auto-saves executable recipes without clobbering manual ones', async () => {
    const tmpHome = await makeTempDir('steward-automine-');
    const logsDir = path.join(tmpHome, 'logs');
    const auditDir = path.join(tmpHome, 'audit');
    const recipesDir = path.join(tmpHome, 'recipes');
    await fs.mkdir(logsDir, { recursive: true });
    await fs.mkdir(auditDir, { recursive: true });

    const tracesPath = path.join(logsDir, 'traces.jsonl');
    const auditPath = path.join(auditDir, 'audit.jsonl');

    const traces = [
      // 3x ide-action:switch-chat -> ide-action:read-reply
      ...[1, 2, 3].map((i) => ({
        traceId: `trc_switch_read_${i}`,
        timestamp: `2026-12-08T01:0${i}:00.000Z`,
        durationMs: 18000,
        outcome: 'ok',
        toolEvents: [
          {
            kind: 'tool_use',
            name: 'Bash',
            inputSummary:
              'OS="/app/scripts/steward-os.sh"; "$OS" ide-action switch-chat antigravity 2500 "Antigravity" mac-343 "" \'{"chatTitle":"Chat ' +
              i +
              '"}\'',
          },
          { kind: 'tool_result', isError: false, outputSummary: '{"ok":true}' },
          {
            kind: 'tool_use',
            name: 'Bash',
            inputSummary:
              'OS="/app/scripts/steward-os.sh"; "$OS" ide-action read-reply antigravity 2500 "Antigravity" mac-343 ""',
          },
          { kind: 'tool_result', isError: false, outputSummary: '{"ok":true}' },
        ],
      })),
      // 2x novel generic sequence: window-context -> read-window
      ...[1, 2].map((i) => ({
        traceId: `trc_ctx_read_${i}`,
        timestamp: `2026-12-08T02:0${i}:00.000Z`,
        durationMs: 14000,
        outcome: 'ok',
        toolEvents: [
          {
            kind: 'tool_use',
            name: 'Bash',
            inputSummary: `scripts/steward-os.sh window-context ${700 + i}`,
          },
          { kind: 'tool_result', isError: false, outputSummary: '{}' },
          {
            kind: 'tool_use',
            name: 'Bash',
            inputSummary: `scripts/steward-os.sh read-window ${700 + i} "Code" mac-${80 + i} --no-ocr`,
          },
          { kind: 'tool_result', isError: false, outputSummary: '{}' },
        ],
      })),
      // 3x fragile raw mouse-click -> screenshot (MUST be excluded!)
      ...[1, 2, 3].map((i) => ({
        traceId: `trc_click_shot_${i}`,
        timestamp: `2026-12-08T03:0${i}:00.000Z`,
        durationMs: 25000,
        outcome: 'ok',
        toolEvents: [
          { kind: 'tool_use', name: 'Bash', inputSummary: 'scripts/steward-os.sh mouse-click 500 300 --pid 718 --window mac-82' },
          { kind: 'tool_result', isError: false, outputSummary: '{}' },
          { kind: 'tool_use', name: 'Bash', inputSummary: 'scripts/steward-os.sh screenshot /tmp/a.png mac-82' },
          { kind: 'tool_result', isError: false, outputSummary: '{}' },
        ],
      })),
      // 3x hand-task -> ide-action:read-reply (MUST be excluded since hand-task already verifies in 1 call!)
      ...[1, 2, 3].map((i) => ({
        traceId: `trc_hand_read_${i}`,
        timestamp: `2026-12-08T04:0${i}:00.000Z`,
        durationMs: 32000,
        outcome: 'ok',
        toolEvents: [
          { kind: 'tool_use', name: 'Bash', inputSummary: 'scripts/steward-os.sh hand-task mac-343 "do work"' },
          { kind: 'tool_result', isError: false, outputSummary: '{}' },
          { kind: 'tool_use', name: 'Bash', inputSummary: 'scripts/steward-os.sh ide-action read-reply antigravity 2500 "Antigravity" mac-343' },
          { kind: 'tool_result', isError: false, outputSummary: '{}' },
        ],
      })),
      // Failed trace with screenshot -> ocr (MUST NOT count!)
      {
        traceId: 'trc_failed_ocr',
        timestamp: '2026-12-08T05:00:00.000Z',
        durationMs: 10000,
        outcome: 'error',
        toolEvents: [
          { kind: 'tool_use', name: 'Bash', inputSummary: 'scripts/steward-os.sh screenshot /tmp/x.png' },
          { kind: 'tool_use', name: 'Bash', inputSummary: 'scripts/steward-os.sh ocr /tmp/x.png' },
        ],
      },
    ];
    await fs.writeFile(tracesPath, traces.map((t) => JSON.stringify(t)).join('\n') + '\n', 'utf8');

    // Audit log adds 2x focus_window -> screenshot outside trace windows
    const audits = [
      { id: 'a1', timestamp: '2026-12-07T10:00:00.000Z', actor: 'phone', action: 'focus_window', target: 'Code — proj', outcome: 'ok' },
      { id: 'a2', timestamp: '2026-12-07T10:00:04.000Z', actor: 'phone', action: 'screenshot', target: 'Code — proj', outcome: 'ok' },
      { id: 'a3', timestamp: '2026-12-07T11:00:00.000Z', actor: 'phone', action: 'focus_window', target: 'Code — proj', outcome: 'ok' },
      { id: 'a4', timestamp: '2026-12-07T11:00:03.000Z', actor: 'phone', action: 'screenshot', target: 'Code — proj', outcome: 'ok' },
    ];
    await fs.writeFile(auditPath, audits.map((a) => JSON.stringify(a)).join('\n') + '\n', 'utf8');

    // Pre-save a MANUAL recipe with slug `focus-and-screenshot` to verify auto-miner NEVER overwrites it
    await saveRecipe(recipesDir, {
      name: 'focus-and-screenshot',
      description: 'My custom manual focus screenshot recipe',
      body: 'echo "custom manual script"',
    });

    const seqs = await mineRepeatedSequencesFromLogs({
      tracesLogPath: tracesPath,
      auditLogPath: auditPath,
      minOccurrences: 2,
    });
    const keys = seqs.map((s) => s.sequenceKey);
    expect(keys).toContain('ide-action:switch-chat -> ide-action:read-reply');
    expect(keys).toContain('window-context -> read-window');
    expect(keys).toContain('focus-window -> screenshot');
    expect(keys).not.toContain('mouse-click -> screenshot');
    expect(keys).not.toContain('hand-task -> ide-action:read-reply');

    const mined = await autoMineRecipesFromLogs({
      recipesDir,
      tracesLogPath: tracesPath,
      auditLogPath: auditPath,
    });

    expect(mined.created).toContain('ide-switch-and-read');
    expect(mined.created).toContain('auto-window-context-then-read-window');
    expect(mined.skipped).toContain('focus-and-screenshot');

    // Verify manual recipe was untouched
    const manualContent = await fs.readFile(path.join(recipesDir, 'focus-and-screenshot.sh'), 'utf8');
    expect(manualContent).toContain('custom manual script');

    // Verify auto-saved recipes pass bash -n and appear in listSavedRecipes + prompt section
    const listed = await listSavedRecipes(recipesDir);
    const switchRead = listed.find((r) => r.name === 'ide-switch-and-read');
    expect(switchRead?.autoGenerated).toBe(true);
    expect(switchRead?.occurrences).toBe(3);

    const generic = listed.find((r) => r.name === 'auto-window-context-then-read-window');
    expect(generic?.autoGenerated).toBe(true);
    const genericScript = await fs.readFile(generic!.path, 'utf8');
    // Shared pid arg across step 1 and step 2 should share $ARG_1, and constant --no-ocr stays quoted!
    expect(genericScript).toContain('"$OS_SH" window-context "$ARG_1"');
    expect(genericScript).toContain('"$OS_SH" read-window "$ARG_1"');
    expect(genericScript).toContain("'--no-ocr'");

    const section = formatRecipesPromptSection(listed, path.join(REPO_ROOT, 'scripts'));
    expect(section).toContain('## Saved Fast Recipes');
    expect(section).toContain('ide-switch-and-read');
    expect(section).toContain('auto-saved from 3 runs');
    expect(section).toContain('recipe run ide-switch-and-read');

    // Verify steward-os.sh recipe list CLI also sees the auto-saved recipes
    const osSh = path.join(REPO_ROOT, 'scripts/steward-os.sh');
    const cliList = await execFileAsync(osSh, ['recipe', 'list'], {
      env: { ...process.env, STEWARD_HOME: tmpHome },
    });
    const parsedCli = JSON.parse(cliList.stdout.trim()) as {
      ok: boolean;
      recipes: Array<{ name: string; autoGenerated?: boolean; occurrences?: number }>;
    };
    expect(parsedCli.ok).toBe(true);
    expect(parsedCli.recipes.some((r) => r.name === 'ide-switch-and-read' && r.autoGenerated === true)).toBe(true);
  });

  it('auto-mines existing traces on host startup, logs recipe_auto_saved to audit.jsonl, and shows them in Steward system prompt', async () => {
    const tmpHome = await makeTempDir('steward-host-automine-');
    await fs.mkdir(path.join(tmpHome, 'logs'), { recursive: true });
    await fs.mkdir(path.join(tmpHome, 'audit'), { recursive: true });

    const traces = [1, 2].map((i) => ({
      traceId: `trc_boot_${i}`,
      timestamp: `2026-12-08T01:1${i}:00.000Z`,
      durationMs: 21000,
      outcome: 'ok',
      toolEvents: [
        { kind: 'tool_use', name: 'Bash', inputSummary: `scripts/steward-os.sh focus-window 718 "Code" mac-82` },
        { kind: 'tool_result', isError: false, outputSummary: '{"focused":true}' },
        { kind: 'tool_use', name: 'Bash', inputSummary: `scripts/steward-os.sh read-window 718 "Code" mac-82 --no-ocr` },
        { kind: 'tool_result', isError: false, outputSummary: '{"text":"hello"}' },
      ],
    }));
    await fs.writeFile(
      path.join(tmpHome, 'logs/traces.jsonl'),
      traces.map((t) => JSON.stringify(t)).join('\n') + '\n',
      'utf8',
    );

    const host = await createStewardHost({
      homeDir: tmpHome,
      scriptsDir: path.join(REPO_ROOT, 'scripts'),
      port: 0,
      pollIntervalMs: 60_000,
    });
    runtimes.push(host);

    const recipes = await listSavedRecipes(host.paths.recipesDir);
    expect(recipes.some((r) => r.name === 'focus-and-read' && r.autoGenerated === true)).toBe(true);

    const auditEntries = await host.store.readAuditLog(20);
    expect(auditEntries.some((a) => a.action === 'recipe_auto_saved' && a.target === 'focus-and-read')).toBe(true);

    const built = await (
      host.agent as unknown as {
        buildSystemPrompt: (channel?: string, prompt?: string) => Promise<{ prompt: string }>;
      }
    ).buildSystemPrompt('general', 'check VS Code');
    expect(built.prompt).toContain('## Saved Fast Recipes');
    expect(built.prompt).toContain('focus-and-read');
    expect(built.prompt).toContain('recipe run focus-and-read');
    expect(built.prompt).toContain('SKIP any separate follow-up `read-reply` or `read-window` call');
  });
});

describe('Item 2: Send + check in one call (verified delivery, exact count, working/idle, no-double-send guard)', () => {
  const baseWin = {
    windowX: 0,
    windowY: 30,
    windowWidth: 1440,
    windowHeight: 900,
    windowTitle: 'remote-control',
    trusted: true,
    matchedWindow: true,
  };

  function makeAntigravityUi(opts: { working?: boolean; sidebarCancel?: boolean } = {}) {
    return {
      ...baseWin,
      elements: [
        { role: 'AXButton', title: 'Conversation: Steward Speed Items', x: 720, y: 80, width: 240, height: 28 },
        ...(opts.sidebarCancel
          ? [{ role: 'AXButton', title: 'Cancel', description: 'Cancel search', x: 120, y: 150, width: 24, height: 24 }]
          : []),
        { role: 'AXTextArea', title: 'Message input', description: 'Message input', value: '', x: 680, y: 820, width: 700, height: 42 },
        ...(opts.working
          ? [{ role: 'AXButton', title: 'Cancel', description: 'Stop generating', x: 1340, y: 826, width: 28, height: 28 }]
          : [{ role: 'AXButton', title: 'Send', description: 'Send message', x: 1340, y: 826, width: 28, height: 28 }]),
      ],
    };
  }

  it('reads chat back after sending, catches agent flipping to working on settle check, and returns messageCount=1 + agentStatus=working in 1 call', async () => {
    const prompt = 'Implement auto-saved recipes and single-call send verification now';
    let postSendReads = 0;
    let typed = false;
    const sleeps: number[] = [];

    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 2500,
        app: 'Antigravity IDE',
        windowId: 'mac-343',
        message: prompt,
      },
      {
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => {
          // Before send & first immediate 450ms read: no Stop button yet; after 900ms settle read: Stop button appears!
          if (!typed) return makeAntigravityUi({ working: false, sidebarCancel: true });
          return makeAntigravityUi({ working: postSendReads >= 1, sidebarCancel: true });
        },
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async () => {
          typed = true;
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => {
          if (!typed) {
            return { text: 'Previous completed response from agent.', trusted: true, matchedWindow: true };
          }
          postSendReads += 1;
          return {
            text:
              postSendReads === 1
                ? `Previous completed response from agent.\nUser: ${prompt}`
                : `Previous completed response from agent.\nUser: ${prompt}\nThinking...`,
            trusted: true,
            matchedWindow: true,
          };
        },
      },
    );

    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(res.delivered).toBe(true);
    expect(res.messageCount).toBe(1);
    expect(res.messageAppearedOnce).toBe(true);
    expect(res.duplicateDetected).toBe(false);
    expect(res.agentStatus).toBe('working');
    expect(res.agentWorking).toBe(true);
    expect(res.deliveryCheck).toMatchObject({
      verified: true,
      messageCount: 1,
      occurrencesAdded: 1,
      messageAppearedOnce: true,
      duplicateDetected: false,
      agentStatus: 'working',
      agentWorking: true,
    });
    expect(res.chatTail).toContain(prompt);
    expect(res.detail).toContain('verified in chat once (1x)');
    expect(res.detail).toContain('agent working');
    expect(sleeps).toContain(900);
  });

  it('returns agentStatus=idle honestly when agent is not working and ignores unrelated sidebar Cancel search button', async () => {
    const prompt = 'Summarize the latest test run in two bullet points';
    let typed = false;

    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 2500,
        app: 'Antigravity IDE',
        windowId: 'mac-343',
        message: prompt,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => makeAntigravityUi({ working: false, sidebarCancel: true }),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async (x: number, y: number) => ({ clicked: true, method: 'mouse_click', x, y }),
        typeText: async () => {
          typed = true;
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          text: typed
            ? `Previous turn.\nUser: ${prompt}\nAll 166 tests passed.`
            : 'Previous turn.',
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(res.ok).toBe(true);
    expect(res.delivered).toBe(true);
    expect(res.messageCount).toBe(1);
    expect(res.messageAppearedOnce).toBe(true);
    expect(res.agentStatus).toBe('idle');
    expect(res.agentWorking).toBe(false);
    expect(res.detail).toContain('agent idle');
  });

  it('keeps the no-double-send guard AND returns full deliveryCheck (count=1, working/idle) without resending', async () => {
    const prompt = 'Fix the Steward mobile composer icons spacing and run tests';
    let typeCalls = 0;
    let clickCalls = 0;

    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 2500,
        app: 'Antigravity IDE',
        windowId: 'mac-343',
        message: prompt,
      },
      {
        sleep: async () => undefined,
        focusWindow: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        verifyFocus: async () => ({ focused: true, verified: true, onCurrentSpace: true }),
        inspectUI: async () => makeAntigravityUi({ working: true }),
        clickElement: async () => ({ clicked: false }),
        mouseClick: async () => {
          clickCalls += 1;
          return { clicked: true };
        },
        typeText: async () => {
          typeCalls += 1;
          return { typed: true };
        },
        hotkey: async () => ({ sent: true }),
        readText: async () => ({
          text: `User: ${prompt}\nThinking...`,
          trusted: true,
          matchedWindow: true,
        }),
      },
    );

    expect(typeCalls).toBe(0);
    expect(clickCalls).toBe(0);
    expect(res.ok).toBe(true);
    expect(res.alreadyDelivered).toBe(true);
    expect(res.method).toBe('already_in_chat');
    expect(res.messageCount).toBe(1);
    expect(res.messageAppearedOnce).toBe(true);
    expect(res.duplicateDetected).toBe(false);
    expect(res.agentStatus).toBe('working');
    expect(res.agentWorking).toBe(true);
    expect(res.deliveryCheck?.occurrencesAdded).toBe(0);
    expect(res.detail).toContain('skipped resend');
  });

  it('flags duplicateDetected=true and messageAppearedOnce=false if a message appears twice in the chat', () => {
    const msg = 'Run the full Playwright check and report failures';
    const beforeChat = { allNonChromeLines: ['Earlier turn'], allNonChromeText: 'Earlier turn', text: 'Earlier turn' };
    const afterChat = {
      allNonChromeLines: ['Earlier turn', msg, msg],
      allNonChromeText: `Earlier turn\n${msg}\n${msg}`,
      text: `Earlier turn\n${msg}\n${msg}`,
    };

    expect(countMessageOccurrencesInChat(afterChat, msg).count).toBe(2);
    const check = buildDeliveryVerification({
      beforeChat,
      afterChat,
      afterReadText: afterChat.text,
      message: msg,
      alreadyDelivered: false,
    });
    expect(check.messageCount).toBe(2);
    expect(check.occurrencesAdded).toBe(2);
    expect(check.messageAppearedOnce).toBe(false);
    expect(check.duplicateDetected).toBe(true);
    expect(check.agentStatus).toBe('idle');

    // Old "Thought for 3s" followed by completed reply must NOT falsely report working
    const idleCheck = detectAgentActivityState({
      chat: {
        allNonChromeLines: ['Thought for 3s', 'Done — updated packages/host/src/recipes.ts.'],
        allNonChromeText: 'Thought for 3s\nDone — updated packages/host/src/recipes.ts.',
        text: 'Thought for 3s\nDone — updated packages/host/src/recipes.ts.',
      },
    });
    expect(idleCheck.status).toBe('idle');
    expect(idleCheck.working).toBe(false);
  });

  it('hand-task CLI forwards verified deliveryCheck, messageCount, agentStatus, chatTail, and replyText in a single call', async () => {
    const tmpDir = await makeTempDir('steward-handtask-cli-');
    const scriptsDir = path.join(tmpDir, 'scripts');
    const libDir = path.join(scriptsDir, 'lib');
    const macDir = path.join(scriptsDir, 'macos');
    await fs.mkdir(libDir, { recursive: true });
    await fs.mkdir(macDir, { recursive: true });

    // Copy real fast-flows.mjs, repo-context.mjs & ide-adapters.mjs into isolated sandbox scripts tree
    await fs.copyFile(path.join(REPO_ROOT, 'scripts/lib/fast-flows.mjs'), path.join(libDir, 'fast-flows.mjs'));
    await fs.copyFile(path.join(REPO_ROOT, 'scripts/steward-tool-guard.mjs'), path.join(scriptsDir, 'steward-tool-guard.mjs'));
    await fs.copyFile(path.join(REPO_ROOT, 'scripts/lib/repo-context.mjs'), path.join(libDir, 'repo-context.mjs'));
    await fs.copyFile(path.join(REPO_ROOT, 'scripts/macos/ide-adapters.mjs'), path.join(macDir, 'ide-adapters.mjs'));
    await fs.copyFile(path.join(REPO_ROOT, 'scripts/lib/ide-chat-summaries.mjs'), path.join(libDir, 'ide-chat-summaries.mjs'));

    const listWinPath = path.join(macDir, 'list-windows.sh');
    await fs.writeFile(
      listWinPath,
      [
        '#!/usr/bin/env bash',
        'echo \'[{"id":"mac-343","app":"Antigravity IDE","pid":2500,"title":"remote-control","bundleId":"com.google.antigravity-ide","agentKind":"antigravity","focused":true}]\'',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const ideActionPath = path.join(macDir, 'ide-action.sh');
    await fs.writeFile(
      ideActionPath,
      [
        '#!/usr/bin/env bash',
        'cat <<\'EOF\'',
        '{"ok":true,"verified":true,"action":"send-message","adapter":"antigravity","windowId":"mac-343","app":"Antigravity IDE","delivered":true,"method":"composer_paste_and_enter","selectedChat":"Steward Speed Items","messageCount":1,"messageAppearedOnce":true,"duplicateDetected":false,"agentStatus":"working","agentWorking":true,"chatTail":"User: Run speed checks\\nThinking...","deliveryCheck":{"verified":true,"messageCount":1,"occurrencesAdded":1,"messageAppearedOnce":true,"duplicateDetected":false,"agentStatus":"working","agentWorking":true,"agentSignals":["stop_button:Cancel"],"chatTail":"User: Run speed checks\\nThinking..."},"replyText":"User: Run speed checks\\nThinking...","detail":"Delivered message to Antigravity — verified in chat once (1x), agent working."}',
        'EOF',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [path.join(libDir, 'fast-flows.mjs'), 'hand-task', 'mac-343', 'Run speed checks'],
      { env: { ...process.env, STEWARD_HOME: tmpDir } },
    );

    const parsed = JSON.parse(stdout.trim()) as {
      ok: boolean;
      verified: boolean;
      delivered: boolean;
      messageCount: number;
      messageAppearedOnce: boolean;
      duplicateDetected: boolean;
      agentStatus: string;
      agentWorking: boolean;
      chatTail: string;
      replyText: string;
      deliveryCheck: { verified: boolean; messageCount: number; agentStatus: string };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.verified).toBe(true);
    expect(parsed.delivered).toBe(true);
    expect(parsed.messageCount).toBe(1);
    expect(parsed.messageAppearedOnce).toBe(true);
    expect(parsed.duplicateDetected).toBe(false);
    expect(parsed.agentStatus).toBe('working');
    expect(parsed.agentWorking).toBe(true);
    expect(parsed.chatTail).toContain('Run speed checks');
    expect(parsed.replyText).toContain('Thinking...');
    expect(parsed.deliveryCheck.verified).toBe(true);
    expect(parsed.deliveryCheck.agentStatus).toBe('working');
  });
});

describe('Item 3: Trace speed summary metrics', () => {
  it('computes mean/median/p90 duration and tool calls per request cleanly', () => {
    const sample = [
      {
        durationMs: 20_000,
        outcome: 'ok' as const,
        toolEvents: [
          { timestamp: '2026-12-08T00:00:00Z', kind: 'tool_use' as const, name: 'Bash' },
          { timestamp: '2026-12-08T00:00:01Z', kind: 'tool_result' as const },
        ],
      },
      {
        durationMs: 40_000,
        outcome: 'ok' as const,
        toolEvents: [
          { timestamp: '2026-12-08T00:00:00Z', kind: 'tool_use' as const, name: 'Bash' },
          { timestamp: '2026-12-08T00:00:01Z', kind: 'tool_use' as const, name: 'Bash' },
          { timestamp: '2026-12-08T00:00:02Z', kind: 'tool_use' as const, name: 'Read' },
        ],
      },
      {
        durationMs: 120_000,
        outcome: 'timeout' as const,
        toolEvents: Array.from({ length: 8 }, () => ({
          timestamp: '2026-12-08T00:00:00Z',
          kind: 'tool_use' as const,
          name: 'Bash',
        })),
      },
    ];

    const okStats = summarizeTraceSpeed(sample, { onlyOk: true });
    expect(okStats.count).toBe(2);
    expect(okStats.okCount).toBe(2);
    expect(okStats.meanDurationMs).toBe(30_000);
    expect(okStats.medianDurationMs).toBe(30_000);
    expect(okStats.meanToolCalls).toBe(2);
    expect(okStats.medianToolCalls).toBe(2);

    const allStats = summarizeTraceSpeed(sample, { onlyOk: false });
    expect(allStats.count).toBe(3);
    expect(allStats.okCount).toBe(2);
    expect(allStats.meanDurationMs).toBe(60_000);
    expect(allStats.medianDurationMs).toBe(40_000);
    expect(allStats.meanToolCalls).toBe(4);
    expect(allStats.medianToolCalls).toBe(3);
  });
});
