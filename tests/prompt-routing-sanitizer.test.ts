import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stripRoutingPreamble, type StripRoutingPreambleOptions } from '@steward/shared';
import {
  AuditAndJournalStore,
  ControlManager,
  WindowInventory,
  cleanRelayMessage,
  initializeStewardHome,
  parseHandTaskIntent,
  resolveStewardPaths,
  RelayEngine,
  ScriptRunner,
} from '@steward/host';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const IDE_ADAPTERS_URL = pathToFileURL(path.join(REPO_ROOT, 'scripts/macos/ide-adapters.mjs')).href;
const MJS_SANITIZER_URL = IDE_ADAPTERS_URL;

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('stripRoutingPreamble safety net (TS + MJS parity)', () => {
  it('strips leading repo/task/chat/agent routing lines observed in real logs and user prompts', async () => {
    const { stripRoutingPreamble: stripMjs } = await import(MJS_SANITIZER_URL);

    const rcWindow: StripRoutingPreambleOptions = {
      targetProjectPath: '/Users/aashu/coding/my-attempts/remote-control',
      targetProjectName: 'remote-control',
      targetWindowTitle: 'Antigravity — remote-control',
    };

    const cases: Array<{
      name: string;
      input: string;
      opts?: StripRoutingPreambleOptions;
      expected: string;
    }> = [
      {
        name: 'exact reported bug (trace #38): New task in the remote-control repo (/path).',
        input:
          'New task in the remote-control repo (/Users/aashu/coding/my-attempts/remote-control). The two attached phone screenshots show the Steward mobile window detail screen.',
        opts: rcWindow,
        expected: 'The two attached phone screenshots show the Steward mobile window detail screen.',
      },
      {
        name: 'exact reported bug (trace #39): preserves follow-up context sentence and Bug body',
        input:
          'New task in the remote-control repo (/Users/aashu/coding/my-attempts/remote-control). This is an app-wide bug, so please be extra thorough.\n\nBug: tasks stay at 0%.',
        opts: rcWindow,
        expected: 'This is an app-wide bug, so please be extra thorough.\n\nBug: tasks stay at 0%.',
      },
      {
        name: 'real log (/tmp/steward-recheck-msg.txt): New fix for Steward (remote-control repo).',
        input:
          'New fix for Steward (remote-control repo). Problem: Steward nudges me about pending items I already handled.',
        opts: rcWindow,
        expected: 'Problem: Steward nudges me about pending items I already handled.',
      },
      {
        name: 'real log (/tmp/steward-bug-control.txt): strips redundant (this repo, /abs/path) tag without losing subject',
        input:
          'Bug in Steward (this repo, /Users/aashu/coding/my-attempts/remote-control): the Mac still auto-takes control away from the phone.',
        opts: rcWindow,
        expected: 'Bug in Steward: the Mac still auto-takes control away from the phone.',
      },
      {
        name: 'real log (/tmp/steward-chat-ux.txt): strips redundant (remote-control repo) tag while keeping UI scope',
        input:
          'New task for the Steward mobile chat UI (remote-control repo). These are UI + basic chat UX features.',
        opts: rcWindow,
        expected: 'New task for the Steward mobile chat UI. These are UI + basic chat UX features.',
      },
      {
        name: 'real log (trace #15): strips meta-attribution via Steward',
        input:
          'New job from the owner (via Steward, who now runs the game end to end today). Your job now: build the best game possible.',
        expected: 'Your job now: build the best game possible.',
      },
      {
        name: 'real log (trace #9): Ask the remote-control repo to ...',
        input: 'Ask the remote-control repo to improve toasts to have a close icon.',
        opts: rcWindow,
        expected: 'improve toasts to have a close icon.',
      },
      {
        name: 'Ask Antigravity to ...',
        input: 'Ask Antigravity to fix the failing login test',
        expected: 'fix the failing login test',
      },
      {
        name: 'Send this to Codex:',
        input: 'Send this to Codex: run the auth tests and fix failures.',
        expected: 'run the auth tests and fix failures.',
      },
      {
        name: 'Pass these items to VS Code full-stack with newline',
        input: 'Pass these items to VS Code full-stack:\n1. Fix nav\n2. Fix modal',
        expected: '1. Fix nav\n2. Fix modal',
      },
      {
        name: 'Start a new chat in Antigravity and ask it to ...',
        input: 'Start a new chat in Antigravity and ask it to refactor the sidebar',
        expected: 'refactor the sidebar',
      },
      {
        name: 'In a new chat, ...',
        input: 'In a new chat, fix the voice recording pill',
        expected: 'fix the voice recording pill',
      },
      {
        name: 'New chat in Antigravity: ...',
        input: 'New chat in Antigravity: check why the build is failing',
        expected: 'check why the build is failing',
      },
      {
        name: 'Start a new task in remote-control repo — ...',
        input: 'Start a new task in the remote-control repo — fix WebSocket reconnect',
        expected: 'fix WebSocket reconnect',
      },
      {
        name: 'chained routing prefixes (Send this to + New task in repo)',
        input:
          'Send this to Antigravity:\nNew task in the remote-control repo (/Users/aashu/coding/my-attempts/remote-control).\n\nBug: tasks stay at 0%.',
        opts: rcWindow,
        expected: 'Bug: tasks stay at 0%.',
      },
      {
        name: 'leading "In the X repo," stripped ONLY when target window is already in X',
        input: 'In the remote-control repo, fix the timeout handling in agent.ts',
        opts: rcWindow,
        expected: 'fix the timeout handling in agent.ts',
      },
      {
        name: 'leading "In this repo (/path):" always stripped',
        input: 'In this repo (/Users/aashu/coding/my-attempts/remote-control): run vitest',
        expected: 'run vitest',
      },
    ];

    for (const c of cases) {
      const tsRes = stripRoutingPreamble(c.input, c.opts);
      const mjsRes = stripMjs(c.input, c.opts);
      expect(tsRes.text, `[TS] ${c.name}`).toBe(c.expected);
      expect(mjsRes.text, `[MJS] ${c.name}`).toBe(c.expected);
      expect(tsRes.stripped.length, `[TS stripped] ${c.name}`).toBeGreaterThan(0);
    }
  });

  it('never strips real task content, cross-repo instructions, negations, or non-agent targets', async () => {
    const { stripRoutingPreamble: stripMjs } = await import(MJS_SANITIZER_URL);

    const swordGameWindow: StripRoutingPreambleOptions = {
      targetProjectPath: '/Users/aashu/coding/sword-game',
      targetProjectName: 'sword-game',
      targetWindowTitle: 'Code — sword-game',
    };

    const untouched: Array<{ name: string; input: string; opts?: StripRoutingPreambleOptions }> = [
      {
        name: 'bug report mentioning Steward and routing words in prose',
        input:
          'Bug: when the user asks Steward to hand work to a coding agent, Steward copies the user routing words.',
      },
      {
        name: 'real log (trace #3): New bug in Steward with substantive scope parenthetical',
        input:
          "New bug in Steward (separate from the light mode work): while I'm using Steward from my phone, humanActive flips true.",
      },
      {
        name: 'real log (trace #18): New feature for Steward',
        input: 'New feature for Steward: keep the Mac awake while Steward is in control.',
      },
      {
        name: 'real log (trace #11): multi-repo sub-folder qualifier',
        input: "In apply-frontend, first make sure you're on the feat/ai-columns branch, then fix the header.",
      },
      {
        name: 'cross-repo reference when target window is in a DIFFERENT repo',
        input: 'In the remote-control repo, check how relay.ts handles timeouts and mirror that here.',
        opts: swordGameWindow,
      },
      {
        name: 'non-agent target "Ask the user"',
        input: 'Ask the user before deleting any files in production.',
      },
      {
        name: 'non-agent target "Tell the user"',
        input: 'Tell the user when the build finishes.',
      },
      {
        name: 'negation "Tell Antigravity not to commit" must never flip polarity',
        input: 'Tell Antigravity not to commit the changes yet',
      },
      {
        name: 'non-agent target "Send this to the backend API:"',
        input: 'Send this to the backend API: { "status": "ok" }',
      },
      {
        name: 'non-agent target "Pass this to the handler function:"',
        input: 'Pass this to the handler function: req.body',
      },
      {
        name: 'real task starting with "Start a new chat flow"',
        input: 'Start a new chat flow in the PWA and add tests',
      },
      {
        name: 'real task starting with "Start a new task in the queue"',
        input: 'Start a new task in the queue and log its ID',
      },
      {
        name: 'real task starting with "New task card..."',
        input: 'New task card shows 0% progress after completion',
      },
      {
        name: 'real task starting with "New chat button..."',
        input: "New chat button doesn't respond on iOS Safari",
      },
      {
        name: 'real task starting with "Create a new task..."',
        input: 'Create a new task model in src/tasks.ts',
      },
      {
        name: 'routing-only string with no remaining task content must not become empty',
        input: 'New task in the remote-control repo.',
      },
      {
        name: 'short follow-up command',
        input: 'Continue',
      },
    ];

    for (const c of untouched) {
      const tsRes = stripRoutingPreamble(c.input, c.opts);
      const mjsRes = stripMjs(c.input, c.opts);
      expect(tsRes.text, `[TS untouched] ${c.name}`).toBe(c.input);
      expect(mjsRes.text, `[MJS untouched] ${c.name}`).toBe(c.input);
    }
  });
});

describe('Send-path integration: relay, ide-action, and parseHandTaskIntent', () => {
  it('cleanRelayMessage strips leading routing lines and screenshot suffix together', () => {
    const res = cleanRelayMessage(
      'New task in the remote-control repo (/Users/aashu/coding/my-attempts/remote-control). Fix the failing auth test, and send me a screenshot',
      { targetProjectPath: '/Users/aashu/coding/my-attempts/remote-control' },
    );
    expect(res.cleanMessage).toBe('Fix the failing auth test');
    expect(res.wantsScreenshot).toBe(true);
  });

  it('parseHandTaskIntent strips chained leading routing lines from extracted message', () => {
    const parsed = parseHandTaskIntent(
      'send to Antigravity:\nNew task in the remote-control repo (/Users/aashu/coding/my-attempts/remote-control). Fix the voice pill',
    );
    expect(parsed).toEqual({
      targetQuery: 'Antigravity',
      message: 'Fix the voice pill',
      newChat: false,
      panelHint: undefined,
    });
  });

  it('RelayEngine.relayToWindow and runIdeQuickAction(send-message) strip routing preambles before invoking OS scripts', async () => {
    const homeDir = await makeTempDir('steward-sanitize-relay-');
    const paths = resolveStewardPaths(homeDir, REPO_ROOT);
    await initializeStewardHome(paths);

    const store = new AuditAndJournalStore(paths);
    const control = new ControlManager({ startupState: 'active' });
    const runner = new ScriptRunner(paths);
    const inventory = new WindowInventory(runner, store);

    let lastRelayedMessage = '';
    let lastIdeActionExtra: Record<string, unknown> = {};

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'list-windows') {
        return JSON.stringify([
          {
            id: 'mac-6150',
            app: 'Antigravity',
            bundleId: 'com.google.antigravity',
            pid: 51068,
            title: 'Antigravity — remote-control',
            projectPath: '/Users/aashu/coding/my-attempts/remote-control',
            x: 0,
            y: 0,
            width: 1200,
            height: 800,
            focused: true,
            onCurrentSpace: true,
          },
        ]);
      }
      if (action === 'read-window') {
        return JSON.stringify({
          source: 'accessibility',
          text: lastRelayedMessage ? `ready\nUser: ${lastRelayedMessage}` : 'ready',
          dialogs: [],
        });
      }
      if (action === 'relay-message') {
        lastRelayedMessage = args[2] ?? '';
        return JSON.stringify({ sent: true });
      }
      if (action === 'ide-action' && args[0] === 'send-message') {
        lastIdeActionExtra = JSON.parse(args[6] || '{}');
        return JSON.stringify({
          ok: true,
          verified: true,
          delivered: true,
          action: 'send-message',
          adapter: 'antigravity',
          windowId: 'mac-6150',
          app: 'Antigravity',
          detail: 'Delivered',
        });
      }
      return '{}';
    });

    await inventory.refresh(false);
    const relay = new RelayEngine(paths, runner, inventory, control, store);

    const relayRes = await relay.relayToWindow(
      'mac-6150',
      'New task in the remote-control repo (/Users/aashu/coding/my-attempts/remote-control). Bug: tasks stay at 0%.',
      { liveViewActive: true, actor: 'agent' },
    );
    expect(relayRes.delivered).toBe(true);
    expect(lastRelayedMessage).toBe('Bug: tasks stay at 0%.');

    const ideRes = await relay.runIdeQuickAction('mac-6150', {
      action: 'send-message',
      message: 'Send this to Antigravity: Fix the task progress sync',
      captureScreenshot: false,
      actor: 'agent',
    });
    expect(ideRes.ok).toBe(true);
    expect(lastIdeActionExtra.message).toBe('Fix the task progress sync');
  });

  it('ide-adapters.mjs send-message strips leading routing preambles before typing into the composer', async () => {
    const { runIdeAction } = await import(IDE_ADAPTERS_URL);

    const typedMessages: string[] = [];
    let chatText = 'Agent ready.';

    const res = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 51068,
        app: 'Antigravity',
        windowId: 'mac-6150',
        message:
          'New task in the remote-control repo (/Users/aashu/coding/my-attempts/remote-control). Fix the routing leak.',
      },
      {
        sleep: async () => {},
        focusWindow: async () => ({
          focused: true,
          verified: true,
          targetPid: 51068,
          targetWindowId: 'mac-6150',
          onCurrentSpace: true,
        }),
        verifyFocus: async () => ({
          focused: true,
          verified: true,
          targetPid: 51068,
          targetWindowId: 'mac-6150',
          onCurrentSpace: true,
        }),
        inspectUI: async () => ({
          windowTitle: 'Antigravity — remote-control',
          windowFrame: { x: 0, y: 0, width: 1200, height: 800 },
          elements: [
            {
              role: 'AXTextArea',
              title: 'Ask anything',
              description: 'Ask anything',
              x: 700,
              y: 720,
              width: 400,
              height: 44,
              value: '',
            },
          ],
        }),
        readText: async () => ({ text: chatText }),
        mouseClick: async () => ({ clicked: true }),
        typeText: async (text: string) => {
          typedMessages.push(text);
          chatText = `Agent ready.\nUser: ${text}\nThinking...`;
          return { typed: true };
        },
        hotkey: async () => ({ pressed: true }),
      },
    );

    expect(res.ok).toBe(true);
    expect(res.verified).toBe(true);
    expect(typedMessages).toEqual(['Fix the routing leak.']);
  });

  it('documents routing-word separation rules and bad vs good examples in skill and agent prompts', async () => {
    const skillMd = await fs.readFile(path.join(REPO_ROOT, 'skills/drive-coding-agent/SKILL.md'), 'utf8');
    expect(skillMd).toContain('Prompt Hygiene');
    expect(skillMd).toContain('New task in the remote-control repo');
    expect(skillMd).toContain('Send this to Codex:');
    expect(skillMd).toContain('Bad:');
    expect(skillMd).toContain('Good:');

    const agentTs = await fs.readFile(path.join(REPO_ROOT, 'packages/host/src/agent.ts'), 'utf8');
    expect(agentTs).toContain('OUTGOING AGENT PROMPTS — TASK ONLY');
    expect(agentTs).toContain('OUTGOING \\`relayInstruction.message\\` HYGIENE');
    expect(agentTs).toContain('Bad vs Good examples');
  });
});
