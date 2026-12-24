import { describe, expect, it, vi } from 'vitest';
import { submissionFor } from '../packages/host/src/field-submission.js';
import { runDesktopTool } from '../packages/host/src/desktop-tool.js';
import type { OsScriptAction } from '../packages/host/src/scripts-runner.js';

const replace = 'In Planner, submit exactly “Item 7” in the Name field of the local form. You may replace test text.';
const append = 'In Planner, continue the Name field by adding “ 7” then submit the local form.';
const args = ['mac-19', 'Name', 'Item 7'];

function setup(values: string[], request = replace) {
  const submission = submissionFor(request, false)!;
  const dispatch = vi.fn(async (action: OsScriptAction, argv: string[]) => {
    let output: unknown = { ok: true };
    if (action === 'list-windows') output = [{ id: 'mac-19', pid: 95, app: 'Planner', focused: true }];
    if (action === 'inspect-ui') {
      expect(argv).toEqual(['95', 'mac-19', '--all']);
      output = { trusted: true, matchedWindow: true, elements: [
        { role: 'AXTextField', title: 'Name', focused: true, value: values.shift() },
        { role: 'AXButton', title: 'Submit' },
      ] };
    }
    if (action === 'click-element') output = { clicked: true };
    return { success: true, text: JSON.stringify(output) };
  });
  return { dispatch, run: () => submission.run(args, dispatch), actions: () => dispatch.mock.calls.map(c => c[0]) };
}

describe('checked field submission', () => {
  it.each([
    [replace, 'test 19', 'cmd+a', 'Item 7'],
    [append, 'Item', 'cmd+right', ' 7'],
  ])('verifies the source and exact final value for %s', async (request, initial, key, text) => {
    const s = setup([initial, initial, 'Item 7'], request);
    expect((await s.run()).success).toBe(true);
    expect(s.actions()).toEqual(['list-windows', 'inspect-ui', 'hotkey', 'inspect-ui', 'type-text', 'inspect-ui', 'click-element']);
    expect(s.dispatch).toHaveBeenCalledWith('hotkey', [key, '--pid', '95', '--window', 'mac-19']);
    expect(s.dispatch).toHaveBeenCalledWith('type-text', [text, '--pid', '95', '--window', 'mac-19']);
    expect((await s.run()).success).toBe(false);
    expect(s.actions().filter(a => a === 'click-element')).toHaveLength(1);
  });

  it.each([
    [replace, 'test results pending sign-off'],
    [replace.replace('You may replace test text.', ''), 'test 19'],
    [append, 'Other item'],
    [replace.replace('local form', 'online form'), 'test 19'],
    [replace.replace('Planner', 'Calendar'), 'test 19'],
    [replace.replace('Item 7', 'Item 8'), 'test 19'],
    [replace.replace('submit', 'do not submit'), 'test 19'],
    [replace, 'x'.repeat(200)],
  ])('keeps unrelated or unapproved content intact', async (request, draft) => {
    const s = setup([draft], request);
    expect((await s.run()).success).toBe(false);
    expect(s.actions().every(a => ['list-windows', 'inspect-ui'].includes(a))).toBe(true);
  });

  it('stops when the draft changes after selection', async () => {
    const s = setup(['test', 'private draft']);
    expect((await s.run()).success).toBe(false);
    expect(s.actions()).not.toContain('type-text');
  });

  it.each(['Item 7 ', 'item 7', 'Item 7\n', 'testItem 7'])('blocks a mismatched readback %j', async value => {
    const s = setup(['test', 'test', value]);
    expect((await s.run()).success).toBe(false);
    expect(s.actions()).not.toContain('click-element');
  });

  it('blocks raw mutations, paused turns and cancelled submissions before dispatch', async () => {
    const submission = submissionFor(replace, false)!;
    const runOsScript = vi.fn();
    const options = { submission, runner: { runOsScript }, guardScriptPath: '', screenshotsDir: '',
      guardEnv: {}, isActing: true, signal: new AbortController().signal };
    for (const action of ['batch-act', 'type-text', 'hotkey', 'click-element', 'recipe', 'chrome']) {
      expect((await runDesktopTool({ action, args: [] }, options)).success).toBe(false);
    }
    const input = { action: 'submit-field', args };
    expect((await runDesktopTool(input, { ...options, isActing: false })).success).toBe(false);
    submission.cancelled = true;
    expect((await runDesktopTool(input, options)).success).toBe(false);
    expect(runOsScript).not.toHaveBeenCalled();
  });
});
