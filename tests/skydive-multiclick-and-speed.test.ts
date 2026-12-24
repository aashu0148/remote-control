import { spawnSync } from 'node:child_process';
import { resolveStewardPaths } from '../packages/host/src/config.js';
import { LivePerceptionEngine } from '../packages/host/src/live-perception.js';
import { executePlaybookLifecycleStep, quitApp, resolveOpenedApp } from '../scripts/lib/live-playbook-steps.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexAppServerClient, selectCodexSpeedProfile, type CodexCatalogModel } from '../packages/host/src/codex-app-server.js';
import { executeReadChatsAction, readAntigravityLocalChats } from '../scripts/lib/ide-chat-summaries.mjs';
import { runIdeAction } from '../scripts/macos/ide-adapters.mjs';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('selectCodexSpeedProfile', () => {
  const catalog: CodexCatalogModel[] = [
    { id: 'gpt-6.3-astra', defaultEffort: 'medium', supportedEfforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-6.2-sol', defaultEffort: 'low', supportedEfforts: ['low', 'medium', 'high'] },
    { id: 'gpt-6.1-terra', defaultEffort: 'low', supportedEfforts: ['low', 'medium', 'high'] },
  ];

  it('routes fast mode to Terra (effort=none), deep mode to Astra (high), and balanced GUI/chat prompts to Sol (low)', () => {
    const fast = selectCodexSpeedProfile({
      prompt: 'Click the Export button and read the result',
      liveConfig: {
        modelSpeed: 'fast',
        fastModel: 'sonnet',
        actionSpeed: 'balanced',
        verifyUiDelta: true,
        annotationsEnabled: true,
        handsFreeVoice: false,
      },
      catalog,
    });
    expect(fast).toEqual({ model: 'gpt-6.1-terra', effort: 'none' });

    const balancedGui = selectCodexSpeedProfile({
      prompt: `[Live Turn Context]\n${'window metadata line mentioning architecture repo\n'.repeat(60)}\n\n[User Request]\nWhat happened in the last 10 chats? Summarize them for me.`,
      liveConfig: {
        modelSpeed: 'balanced',
        fastModel: 'sonnet',
        actionSpeed: 'balanced',
        verifyUiDelta: true,
        annotationsEnabled: true,
        handsFreeVoice: false,
      },
      catalog,
    });
    expect(balancedGui).toEqual({ model: 'gpt-6.2-sol', effort: 'low' });

    const balancedDeep = selectCodexSpeedProfile({
      prompt: 'Architect and refactor the multi-file migration schema across host and pwa',
      liveConfig: {
        modelSpeed: 'balanced',
        fastModel: 'sonnet',
        actionSpeed: 'balanced',
        verifyUiDelta: true,
        annotationsEnabled: true,
        handsFreeVoice: false,
      },
      catalog,
    });
    expect(balancedDeep).toEqual({ model: 'gpt-6.3-astra', effort: 'medium' });

    const deep = selectCodexSpeedProfile({
      prompt: 'Click button',
      liveConfig: {
        modelSpeed: 'deep',
        fastModel: 'sonnet',
        actionSpeed: 'balanced',
        verifyUiDelta: true,
        annotationsEnabled: true,
        handsFreeVoice: false,
      },
      catalog,
    });
    expect(deep).toEqual({ model: 'gpt-6.3-astra', effort: 'high' });
  });
});

describe('CodexAppServerClient JSON-RPC & live tool guard approval', () => {
  it('runs a warm turn over JSON-RPC, enforces steward-tool-guard on requestApproval, and streams tool + text events', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-appserver-test-'));
    tempDirs.push(dir);

    const mockCodex = path.join(dir, 'mock-codex');
    const mockGuard = path.join(dir, 'mock-guard.mjs');

    // Mock guard blocks commands containing "FORBIDDEN_CMD" and allows everything else
    await fs.writeFile(
      mockGuard,
      [
        'let buf = "";',
        'process.stdin.on("data", (c) => buf += c);',
        'process.stdin.on("end", () => {',
        '  if (buf.includes("FORBIDDEN_CMD")) { process.stderr.write("Blocked forbidden cmd"); process.exit(2); }',
        '  process.exit(0);',
        '});',
      ].join('\n'),
      'utf8',
    );

    // Mock `codex app-server` speaking the official JSON-RPC protocol
    await fs.writeFile(
      mockCodex,
      [
        '#!/usr/bin/env node',
        'const readline = require("node:readline");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
        'let pendingCmdId = 99;',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock" } });',
        '  } else if (msg.method === "model/list") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { data: [{ id: "gpt-6.2-sol", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] } });',
        '  } else if (msg.method === "thread/start") {',
        '    if (msg.params.dynamicTools?.[0]?.name !== "steward_focus_window") process.exit(10);',
        '    if (!msg.params.dynamicTools.some(t => t.name === "steward_desktop" && t.inputSchema.properties.action.enum.includes("hand-task"))) process.exit(12);',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_warm_1" } } });',
        '  } else if (msg.method === "turn/start") {',
        '    if (msg.params.sandboxPolicy.type !== "readOnly" || msg.params.approvalPolicy !== "untrusted") process.exit(6);',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn_1" } } });',
        '    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr_warm_1", turn: { id: "turn_1" } } });',
        '    send({ jsonrpc: "2.0", id: 97, method: "item/fileChange/requestApproval", params: {threadId:"thr_warm_1",filePath:"/demo/app.ts"} });',
        '  } else if (msg.id === 97) {',
        '    if (msg.result.decision !== "decline") process.exit(7);',
        '    send({ jsonrpc: "2.0", id: 98, method: "item/commandExecution/requestApproval", params: {threadId:"thr_warm_1",command:"FORBIDDEN_CMD"} });',
        '  } else if (msg.id === 98) {',
        '    if (msg.result.decision !== "decline") process.exit(8);',
        '    send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "thr_warm_1", item: { id: "cmd_1", type: "commandExecution", command: "/bin/bash -lc \'echo fast\'" } } });',
        '    send({ jsonrpc: "2.0", id: pendingCmdId, method: "item/commandExecution/requestApproval", params: { threadId: "thr_warm_1", turnId: "turn_1", itemId: "cmd_1", command: "/bin/bash -lc \'echo fast\'" } });',
        '  } else if (msg.id === pendingCmdId) {',
        '    const accepted = msg.result && msg.result.decision === "accept";',
        '    if (!accepted) process.exit(9);',
        '    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_warm_1", item: { id: "cmd_1", type: "commandExecution", command: "/bin/bash -lc \'echo fast\'", aggregatedOutput: accepted ? "fast\\n" : "declined", exitCode: accepted ? 0 : 1, status: accepted ? "completed" : "declined" } } });',
        '    send({ jsonrpc: "2.0", method: "item/completed", params: {threadId:"thr_warm_1",item:{id:"cmd_2", type:"commandExecution",command:"steward-os.sh batch-act | head",aggregatedOutput:"Operation not permitted",exitCode:0}} });',
        '    send({ jsonrpc: "2.0", id: 100, method:"item/tool/call",params:{threadId:"thr_warm_1",turnId:"turn_1",callId:"focus1",tool:"steward_focus_window",arguments:{windowId:"mac-42"}} });',
        '  } else if (msg.id === 100) {',
        '    if (!msg.result.success || !JSON.parse(msg.result.contentItems[0].text).verified) process.exit(11);',
        '    const params = {threadId:"thr_warm_1",turnId:"turn_1",callId:"send1",tool:"steward_desktop",arguments:{action:"hand-task",args:["mac-42","Check status","--repo","/demo"]}};',
        '    for (const id of [101,102]) send({jsonrpc:"2.0",id,method:"item/tool/call",params});',
        '  } else if (msg.id === 101 || msg.id === 102) {',
        '    if (!msg.result.success || !JSON.parse(msg.result.contentItems[0].text).delivered) process.exit(13);',
        '    if (msg.id === 101) return;',
        '    send({jsonrpc:"2.0",id:103,method:"item/tool/call",params:{threadId:"thr_warm_1",turnId:"turn_1",callId:"blocked",tool:"steward_desktop",arguments:{action:"hand-task",args:["mac-42","FORBIDDEN_CMD"]}}});',
        '  } else if (msg.id === 103) {',
        '    if (msg.result.success || !msg.result.contentItems[0].text.includes("Blocked forbidden cmd")) process.exit(14);',
        '    const params = {threadId:"thr_warm_1",turnId:"turn_1",callId:"note",tool:"steward_save_memory",arguments:{note:"Verify the composer before sending."}};',
        '    for (const id of [104,105]) send({jsonrpc:"2.0",id,method:"item/tool/call",params});',
        '  } else if (msg.id === 104 || msg.id === 105) {',
        '    if (!msg.result.success || !JSON.parse(msg.result.contentItems[0].text).saved) process.exit(15);',
        '    if (msg.id === 104) return;',
        '    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_warm_1", delta: "All " } });',
        '    send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr_warm_1", delta: "done!" } });',
        '    send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr_warm_1", item: { id: "msg_1", type: "agentMessage", text: "All done!" } } });',
        '    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr_warm_1", turn: { id: "turn_1", status: "completed" } } });',
        '  }',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );

    const client = new CodexAppServerClient();
    const focused: string[] = [];
    const saved: string[] = [];
    const runOsScript = vi.fn(async () => '{"ok":true,"verified":true,"delivered":true}');
    const issues: string[] = [];
    const chunks: string[] = [];
    try {
      const res = await client.runTurn({
        binary: mockCodex,
        prompt: 'Click and check status',
        staticSystemPrompt: 'Static instructions',
        cwd: dir,
        addDirs: [dir],
        isActing: true,
        skipPermissions: true,
        guardScriptPath: mockGuard,
        guardEnv: { ...process.env, STEWARD_OPERATOR_ONLY: '1' },
        focusWindow: async id => { focused.push(id); return { verified: true }; },
        saveMemory: async note => { saved.push(note); },
        desktop: { runner: { runOsScript }, screenshotsDir: dir },
        onOperatorFailure: issue => issues.push(issue),
        skipToolGuard: true,
        idleTimeoutMs: 5000,
        maxRunMs: 10000,
        onStreamJsonChunk: (c) => chunks.push(c),
      });

      expect(focused).toEqual(['mac-42']);
      expect(saved).toEqual(['Verify the composer before sending.']);
      expect(runOsScript).toHaveBeenCalledTimes(1);
      expect(runOsScript).toHaveBeenCalledWith('hand-task', ['mac-42', 'Check status', '--repo', '/demo'],
        expect.any(Number), expect.any(Object));
      expect(issues).toEqual(['permission_or_transport', 'action_failed']);
      expect(res.sessionId).toBe('thr_warm_1');
      expect(res.model).toBe('codex:gpt-6.2-sol');
      const combined = chunks.join('');
      expect(combined).toContain('steward-os.sh hand-task mac-42');
      expect(combined).toContain('"name":"Bash"');
      expect(combined).toContain('All done!');
    } finally {
      await client.stop();
    }
  });
});

describe('Cross-workspace read-reply and 1-call read-chats', () => {
  it('allows read-only read-reply on cross-workspace conversations when expectedRepo is not constrained, while keeping workspaceMismatch metadata', async () => {
    const crossWsUi = {
      windowX: 0,
      windowY: 0,
      windowWidth: 1440,
      windowHeight: 900,
      windowTitle: 'remote-control',
      matchedWindow: true,
      trusted: true,
      elements: [
        { role: 'AXButton', title: 'Conversation: Playtest Gameplay Issue Tracking', x: 720, y: 85, width: 260, height: 28 },
        { role: 'AXStaticText', value: 'This conversation is in a different workspace.', x: 720, y: 120, width: 320, height: 22 },
      ],
    };
    const deps = {
      sleep: async () => undefined,
      inspectUI: async () => crossWsUi,
      readText: async () => ({
        source: 'accessibility',
        text: 'This conversation is in a different workspace.\nOpen sword-game\nFixed boss hitbox and added 3 playtest checks.',
        trusted: true,
        matchedWindow: true,
      }),
    };

    // Unconstrained read-reply (like ide-switch-and-read / user asking to summarize chats) succeeds!
    const okRead = await runIdeAction(
      {
        action: 'read-reply',
        agentKind: 'antigravity',
        pid: 11708,
        app: 'Antigravity IDE',
        windowId: 'mac-466',
        windowProjectPath: '/Users/test/coding/remote-control',
        chatTitle: 'Playtest Gameplay Issue Tracking',
      },
      deps,
    );
    expect(okRead.ok).toBe(true);
    expect(okRead.verified).toBe(true);
    expect(okRead.workspaceMismatch).toBe(true);
    expect(okRead.replyText).toContain('Fixed boss hitbox');

    // Repo-constrained read-reply still refuses when expectedRepo mismatches
    const constrainedRead = await runIdeAction(
      {
        action: 'read-reply',
        agentKind: 'antigravity',
        pid: 11708,
        app: 'Antigravity IDE',
        windowId: 'mac-466',
        expectedRepo: '/Users/test/coding/remote-control',
        chatTitle: 'Playtest Gameplay Issue Tracking',
      },
      deps,
    );
    expect(constrainedRead.ok).toBe(false);
    expect(constrainedRead.reason).toBe('conversation_workspace_mismatch');
  });

  it('summarizes multiple Antigravity chats in one call from local transcripts with zero UI clicks', async () => {
    const brainDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-brain-test-'));
    tempDirs.push(brainDir);

    for (let i = 1; i <= 3; i++) {
      const logDir = path.join(brainDir, `conv-${i}`, '.system_generated', 'logs');
      await fs.mkdir(logDir, { recursive: true });
      const lines = [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: `2026-12-23T05:0${i}:00Z`,
          content: `<USER_REQUEST>\nTask ${i}: improve multi-click speed\n</USER_REQUEST>\nActive Workspaces:\n- /Users/test/coding/project-${i}\n`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: `2026-12-23T05:0${i}:10Z`,
          content: `Completed Task ${i} in 2.4 seconds.`,
        }),
      ];
      await fs.writeFile(path.join(logDir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf8');
    }

    const chats = await readAntigravityLocalChats({ brainDir, limit: 10 });
    expect(chats).toHaveLength(3);
    expect(chats[0]?.title).toContain('improve multi-click speed');
    expect(chats[0]?.latestReply).toContain('Completed Task');
    expect(chats[0]?.workspaceName).toMatch(/^project-\d$/);

    const actionRes = await executeReadChatsAction({
      adapter: { id: 'antigravity', displayName: 'Antigravity' },
      pid: 11708,
      app: 'Antigravity IDE',
      windowId: 'mac-466',
      limit: 10,
      brainDir,
      deps: {},
      runSingleAction: async () => ({ ok: false }),
    });
    expect(actionRes.ok).toBe(true);
    expect(actionRes.source).toBe('local_transcripts');
    expect(actionRes.count).toBe(3);
  });
});

describe('Operator lifecycle and interruption checks', () => {
  const wins = [
    { id: 'mac-9', pid: 43, app: 'Code', title: 'North', onCurrentSpace: false },
    { id: 'mac-8', pid: 43, app: 'Code', title: 'South', onCurrentSpace: false },
  ];
  it('refuses an arbitrary first window when launching a multi-window app', async () => {
    await expect(resolveOpenedApp('Code', async () => JSON.stringify(wins))).rejects.toThrow('Multiple app windows');
    const active = await resolveOpenedApp('Code', async () => JSON.stringify([wins[0], { ...wins[1], focused: true }]));
    expect(active.windowId).toBe('mac-8');
  });

  it.each([{ onCurrentSpace: false }, { frontmostPid: 92 }, { targetWindowId: 'mac-8' }])(
    'rejects a verified flag contradicted by live focus evidence %j', async mismatch => {
      const helper = vi.fn().mockResolvedValueOnce(JSON.stringify([wins[0]]))
        .mockResolvedValueOnce(JSON.stringify({ verified: true, ...mismatch }));
      const result = await executePlaybookLifecycleStep({ switchWindow: 'mac-9' }, { focusState: {} }, helper);
      expect(result.ok).toBe(false);
      expect(helper).toHaveBeenCalledTimes(2);
    },
  );

  it('checks the exact process even if quit reports success', async () => {
    const helper = vi.fn().mockResolvedValue(JSON.stringify({ ok: true, pid: process.pid, closed: true, terminated: true }));
    await expect(quitApp('Demo', String(process.pid), helper)).rejects.toThrow('still running');
    await expect(quitApp('Demo', String(process.pid + 1), helper)).rejects.toThrow('does not match');
  });

  it('discards old marks when retargeting a window across Spaces', async () => {
    const ctx = { savedMarks: { pid: 43, windowId: 'mac-8' }, focusState: {} };
    const helper = vi.fn().mockResolvedValue(JSON.stringify([wins[0]]));
    expect((await executePlaybookLifecycleStep({ switchWindow: 'mac-9', focus: false }, ctx, helper)).ok).toBe(true);
    expect(ctx.savedMarks).toBeUndefined();
    expect(helper).toHaveBeenCalledTimes(1);
  });

  it('prevents an ambiguous grouped action before dispatch', async () => {
    const helper = vi.fn().mockRejectedValue(new Error('unexpected dispatch'));
    const result = await executePlaybookLifecycleStep({ switchWindow: 'mac-9', closeApp: 'Code' }, {}, helper);
    expect(result.ok).toBe(false);
    expect(helper).not.toHaveBeenCalled();
  });

  it('does not dispatch a second click when the host observes no change', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stw-no-replay-'));
    tempDirs.push(home);
    const request = vi.fn().mockResolvedValue({ stdout: '{"ok":true,"clicked":true,"delta":{"uiChanged":false}}' });
    const engine = new LivePerceptionEngine(resolveStewardPaths(home), { request } as any);
    const result = await engine.executeStep({ pid: 43, windowId: 'mac-8', ax: 'Pin' });
    expect(result).toMatchObject({ ok: false, delta: { uiChanged: false } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(['', '{}', 'interrupted', '{"verified":false}'])(
    'keeps completed actions when focus verification fails with %j', async stdout => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stw-focus-check-'));
      tempDirs.push(home);
      const request = vi.fn()
        .mockResolvedValueOnce({ exitCode: 0, stdout: '{"verified":true}' })
        .mockResolvedValueOnce({ exitCode: 0, stdout: '' })
        .mockResolvedValueOnce({ exitCode: 0, stdout });
      const engine = new LivePerceptionEngine(resolveStewardPaths(home), { request } as any);
      const result = await engine.batchAct([{ pid: 43, windowId: 'mac-8', hotkey: 'cmd+f' }, { type: 'demo' }]);
      expect(result).toMatchObject({ ok: false, completedCount: 1, abortedEarly: true });
      expect(request.mock.calls.map(([args]) => args[0])).toEqual(['focus', 'hotkey', 'verify-focus']);
    },
  );

  it('inspects only the specified window and rejects sibling content', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stw-inspect-check-'));
    tempDirs.push(home);
    const request = vi.fn().mockResolvedValue({ exitCode: 0, stdout: JSON.stringify({
      matchedWindow: true, trusted: true, pid: 43, windowId: 'mac-9', elements: [{ title: 'Wrong' }],
    }) });
    const engine = new LivePerceptionEngine(resolveStewardPaths(home), { request } as any);
    const result = await engine.batchAct([{ pid: 43, windowId: 'mac-8', inspect: { all: true } }]);
    expect(result.ok).toBe(false);
    expect(request.mock.calls[0][0]).toEqual(['inspect-ui', '43', 'mac-8', '--all']);
  });

  // Run the production CLI against a private helper and a fake Apple Events
  // process. No native app can be launched or interacted with by these steps.
  async function batch(steps: object[], fixture: string) {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stw-cli-check-'));
    tempDirs.push(home);
    const helper = path.join(home, 'helper');
    const trace = path.join(home, 'calls');
    await fs.writeFile(helper, `#!/bin/sh
echo "$1" >> "$CALLS"
case "$1" in
  safe-click-element)
    if [ "$FIXTURE" = "late" ]; then
      echo '{"ok":true,"clicked":true,"delta":{"uiChanged":false}}'
    else
      echo '{"ok":true,"clicked":true,"label":"Button"}'
    fi ;;
  read-ax)
    case "$FIXTURE" in
      late) echo '{"text":"Pinned"}' ;;
      stale) echo '{"text":"Unrelated","windowId":"mac-7"}' ;;
      *) echo '{"text":""}' ;;
    esac ;;
  inspect-ui) echo '{"matchedWindow":true,"trusted":true,"pid":43,"windowId":"mac-8","elements":[{"value":"Complete"},{"value":"secret","subrole":"AXSecureTextField"}]}' ;;
  list-windows) echo '[{"id":"mac-8","pid":43,"app":"Code","focused":true}]' ;;
  verify-focus) echo '{"verified":false,"reason":"user_changed_window"}' ;;
  *) exit 42 ;;
esac
`, { mode: 0o700 });
    await fs.writeFile(path.join(home, 'osascript'), `#!/bin/sh
echo "$2 $3" >> "$CALLS"
case "$2" in
  open-url) echo "1 52" ;;
  read) echo '{"title":"Demo","url":"https://example.org/","text":"Hello"}' ;;
  close) if [ "$FIXTURE" = "cancel" ]; then echo "cancelled"; else echo "ok"; fi ;;
  *) exit 42 ;;
esac
`, { mode: 0o700 });
    const run = spawnSync(process.execPath, ['scripts/lib/live-actions.mjs', 'batch-act', '43', 'mac-8', JSON.stringify(steps)], {
      encoding: 'utf8', timeout: 5000,
      env: { ...process.env, STEWARD_HOME: home, STEWARD_HELPER_BIN: helper, STEWARD_HELPER_NO_SOCKET: '1',
        PATH: home + ':' + process.env.PATH, CALLS: trace, FIXTURE: fixture },
    });
    const result = JSON.parse(run.stdout);
    expect(run.status).toBe(result.ok ? 0 : 1);
    return { result, calls: (await fs.readFile(trace, 'utf8')).trim().split('\n') };
  }
  it('recovers an empty read without repeating a multi-click sequence', async () => {
    const { result, calls } = await batch([{ sequence: ['A', 'B'], read: true }], 'empty');
    expect(calls).toEqual(['safe-click-element', 'safe-click-element', 'read-ax', 'inspect-ui']);
    expect(result).toMatchObject({ ok: true, readings: [{ text: 'Complete', recovery: { used: 'inspect-ui' } }] });
  });
  it('stops on stale window data without reading a sibling', async () => {
    const { result, calls } = await batch([{ read: true }, { ax: 'Save' }], 'stale');
    expect(result.ok).toBe(false);
    expect(calls).toEqual(['read-ax']);
  });
  it('returns evidence after a delayed action and never repeats or continues', async () => {
    const { result, calls } = await batch([{ ax: 'Pin' }, { ax: 'Next' }], 'late');
    expect(result).toMatchObject({ ok: false, outcomes: [{ text: 'Pinned' }] });
    expect(calls).toEqual(['safe-click-element', 'read-ax']);
  });
  it('stops before typing if another window interrupts the workflow', async () => {
    const { result, calls } = await batch([{ switchWindow: 'mac-8', focus: false }, { type: 'demo' }], 'interrupt');
    expect(result).toMatchObject({ ok: false, completedCount: 1 });
    expect(calls).toEqual(['list-windows', 'verify-focus']);
  });
  it.each(['close', 'cancel'])('keeps the new Chrome tab ID through a read and %s', async fixture => {
    const { result, calls } = await batch([
      { chrome: { op: 'open', url: 'https://example.org/' } },
      { chrome: { op: 'read' } },
      { chrome: { op: 'close' } },
    ], fixture);
    expect(result).toMatchObject({ ok: fixture === 'close', completedCount: fixture === 'close' ? 3 : 2 });
    expect(calls).toEqual(['open-url https://example.org/', 'read 52', 'close 52']);
    expect(result.readings[0].text).toContain('Hello');
  });
});
