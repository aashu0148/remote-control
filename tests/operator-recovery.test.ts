import { describe, expect, it, vi } from 'vitest';
import { resolveStewardPaths } from '../packages/host/src/config.js';
import { HelperDaemonClient } from '../packages/host/src/helper-daemon.js';
import { hydratePreTurnFastContext } from '../packages/host/src/fast-operator-context.js';
import { executeReadChatsAction } from '../scripts/lib/ide-chat-summaries.mjs';
import type { WindowEntry } from '@steward/shared';

describe('helper transport failure after dispatch', () => {
  it.each(['type', 'click-element', 'hotkey', 'click', 'menu-click', 'unknown'])(
    'never uses the CLI to repeat %s after a lost reply', async action => {
      const client = new HelperDaemonClient(resolveStewardPaths('/missing-home', '/missing-repo'));
      vi.spyOn(client, 'ensureStarted').mockResolvedValue(true);
      vi.spyOn(client as any, 'sendOverSocket').mockRejectedValue(new Error('lost reply'));
      vi.spyOn(client as any, 'resetDeadDaemon').mockImplementation(() => {});
      expect(await client.request([action])).toMatchObject({
        viaDaemon: true, exitCode: 1, stderr: expect.stringContaining('Verify the target'),
      });
    });
});

describe('pre-turn reads respect app and window identity', () => {
  function window(app: string, id: string, agentKind = 'other') {
    return { app, agentKind, pid: 88, id, isAgentApp: agentKind !== 'other' } as WindowEntry;
  }
  const music = window('Music', 'mac-9');
  const editor = window('Code', 'mac-1', 'vscode');
  const chats = async (app: string, liveWindows: WindowEntry[]) => {
    const runOsScript = vi.fn().mockResolvedValue(JSON.stringify({ok:true, chats:['Local data']}));
    const context = await hydratePreTurnFastContext({
      prompt: 'Summarize my last 3 chats in ' + app, liveWindows, runner: {runOsScript} as any,
    });
    return { context, runOsScript };
  };
  it('targets the correct IDE and never clicks its sidebar during prefetch', async () => {
    const {context, runOsScript} = await chats('VS Code', [music, editor]);
    expect(runOsScript.mock.calls[0][1].slice(0, 5)).toEqual(['read-chats', 'vscode', '88', 'Code', 'mac-1']);
    expect(JSON.parse(runOsScript.mock.calls[0][1][6])).toMatchObject({limit:3, readOnlyMode:true});
    expect(context).toContain('Local data');
  });
  it('never reads a random sibling editor', async () => {
    const {runOsScript} = await chats('VS Code', [editor, window('Code', 'mac-2', 'vscode')]);
    expect(runOsScript).not.toHaveBeenCalled();
  });
  it('never reads an unrelated archive for a different application', async () => {
    expect((await chats('ChatGPT', [music, editor])).runOsScript).not.toHaveBeenCalled();
  });
  it('can use an explicit local archive without borrowing the first PID', async () => {
    const {runOsScript} = await chats('Antigravity', [music]);
    const args = runOsScript.mock.calls[0][1];
    expect(args.slice(1,5)).toEqual(['antigravity', '0', 'Antigravity', '']);
    expect(JSON.parse(args[6]).localOnly).toBe(true);
    const runSingleAction = vi.fn();
    const result = await executeReadChatsAction({
      adapter: {id:'antigravity'}, brainDir:'/missing-fixture', localOnly:true, runSingleAction,
    });
    expect(result.ok).toBe(false);
    expect(runSingleAction).not.toHaveBeenCalled();
  });
});

import { operatorCommandAllowed } from '../scripts/steward-tool-guard.mjs';

describe('delegation also applies inside OS tools', () => {
  it.each([
    'type-text "git commit -am test"',
    'act-mark 3 --type "npm run build"',
    'batch-act \'[{"type":"git push","enter":true}]\'',
    'batch-act \'[{"chrome":{"op":"js","code":"document.title"}}]\'',
    'hand-task demo review --allow-project-mismatch',
    'ide-action send-message vscode 55 Code mac-1 x \'{"allowProjectMismatch":true}\'',
  ])('rejects %s', sub => {
    expect(operatorCommandAllowed('steward-os.sh ' + sub)).toBe(false);
  });
  it('allows the same instructions in a handoff', () => {
    expect(operatorCommandAllowed('steward-os.sh hand-task mac-1 "git commit -am test" --repo /demo')).toBe(true);
  });
});
