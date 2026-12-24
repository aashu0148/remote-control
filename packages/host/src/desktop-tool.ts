import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { runToolGuardCheck } from './codex-speed.js';
import type { OsScriptAction, ScriptRunner } from './scripts-runner.js';
import type { FieldSubmission } from './field-submission.js';

// Only named dispatcher actions, never a shell command, executable path or environment.
const actions = [
  'list-windows', 'window-context', 'read-window', 'switch-window', 'inspect-ui',
  'hand-task', 'ide-action', 'relay-message', 'paste-media', 'open-app', 'close-app',
  'chrome', 'batch-act', 'perceive', 'act-mark', 'menu-click', 'annotate',
  'mouse-click', 'mouse-move', 'right-click', 'mouse-drag', 'mouse-scroll',
  'click-button', 'click-element', 'type-text', 'hotkey', 'screen-bounds',
  'idle-time', 'host-health', 'screenshot', 'ocr', 'recipe',
] as const satisfies readonly OsScriptAction[];

export const desktopTool = {
  type: 'function', name: 'steward_desktop',
  description: 'Run a Steward desktop action on the host. Use instead of shell for all steward-os.sh actions. Pass literal argv strings, no pipes or shell quoting. hand-task [windowId, message, "--repo", folder] accepts --chat, --panel or --new-chat. batch-act takes one JSON array string. For forms use submit-field [windowId, fieldLabel, exactFinalText] only. screenshot takes a window ID or fullscreen and returns a host path.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['action', 'args'],
    properties: { action: { type: 'string', enum: [...actions, 'submit-field'] }, args: { type: 'array', items: { type: 'string' } } } },
};

export interface HostResult {
  success: boolean;
  text: string;
}

function failure(error: string): HostResult {
  return { success: false, text: JSON.stringify({ ok: false, error }) };
}

// The guard and chat binding tracker inspect the same display string. Dispatch uses argv.
function guardArg(arg: string): string {
  return /^[a-zA-Z0-9_./:-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'";
}

export async function runDesktopTool(input: Record<string, unknown>, options: {
  submission?: FieldSubmission;
  runner: Pick<ScriptRunner, 'runOsScript'>;
  guardScriptPath: string;
  guardEnv: NodeJS.ProcessEnv;
  screenshotsDir: string;
  isActing: boolean;
  signal: AbortSignal;
  onCommand?: (command: string) => void;
}): Promise<HostResult> {
  const action = actions.find(a => a === input.action);
  const args = input.args;
  if (Object.keys(input).length !== 2 || !Array.isArray(args) || args.length > 128 ||
      args.some(a => typeof a !== 'string' || a.includes('\0')) || args.join('').length > 100_000) {
    return failure('Invalid desktop action or arguments');
  }
  if (input.action === 'submit-field') {
    if (!options.submission || !options.isActing || options.signal.aborted) return failure('No active submission request.');
    options.onCommand?.('steward-os.sh submit-field ' + guardArg(args[0] ?? ''));
    return options.submission.run(args, (action, args) =>
      runDesktopTool({ action, args }, { ...options, submission: undefined, onCommand: undefined }));
  }
  if (!action) return failure('Invalid desktop action or arguments');
  if (options.submission && !['list-windows', 'inspect-ui', 'read-window', 'window-context', 'screenshot'].includes(action)) {
    return failure('Use submit-field [windowId, fieldLabel, exactFinalText]. Do not use raw input or batch actions for form submission.');
  }
  if (action === 'hand-task' && args.some(a => /^--(?:allow|force)-project-mismatch$/.test(a))) {
    return failure('Choose a window matching the requested project');
  }
  if (action === 'recipe' && !['list', 'show', 'run'].includes(args[0] ?? 'list')) {
    return failure('Use recipe list, show or run');
  }
  if (action === 'chrome' && args[0] === 'js') return failure('Use Chrome read or click instead of a script file');
  if (action === 'menu-click' && args.includes('--search') && args[2] !== '--search') {
    return failure('Use menu-click with pid, query, then --search');
  }
  if (action === 'screenshot' && (args.length !== 1 || !/^(fullscreen|mac-\d+|x11-0x[\da-f]+)$/i.test(args[0]))) {
    return failure('Supply one window ID or fullscreen');
  }
  const argv = action === 'screenshot'
    ? [path.join(options.screenshotsDir, randomUUID() + '.jpg'), ...args] : args;
  const command = ['steward-os.sh', action, ...argv].map(guardArg).join(' ');
  options.onCommand?.(command);
  const guard = await runToolGuardCheck(options.guardScriptPath, { tool_name: 'Bash', tool_input: { command } }, {
    ...options.guardEnv, STEWARD_OPERATOR_ONLY: '1',
    ...(!options.isActing ? { STEWARD_READ_ONLY_MODE: '1' } : {}),
  });
  if (!guard.allowed) return failure(guard.stderr || 'Desktop action declined');
  if (options.signal.aborted) return failure('Desktop request stopped');

  let output: string;
  let success = true;
  try {
    output = await options.runner.runOsScript(action, argv, 60_000, {
      signal: options.signal, channel: options.guardEnv.STEWARD_CHANNEL,
      localUrl: options.guardEnv.STEWARD_LOCAL_URL, readOnly: !options.isActing,
    });
  } catch (e) {
    // Nonzero exits often carry a structured refusal (wrong project, ambiguous target, etc.).
    const err = e as { stdout?: string; stderr?: string; message?: string };
    output = err.stdout?.trim() || err.stderr?.trim() || err.message || 'Desktop action failed';
    if (!err.stdout?.trim()) return failure(output.slice(0, 1024));
    success = false;
  }
  try {
    const result = JSON.parse(output);
    if (action === 'batch-act' && (result?.ok !== true || result.abortedEarly ||
        result.completedCount !== result.totalSteps || result.outcomes?.some((s: {ok?: boolean}) => s.ok !== true))) {
      success = false;
    }
    if (result?.ok === false || result?.refused === true || result?.verified === false ||
        result?.delivered === false || result?.clicked === false || result?.pasted === false ||
        (action === 'hand-task' && !(result?.delivered && result?.verified && result?.ok))) success = false;
  } catch {
    if (action === 'batch-act') return failure('Batch result unknown. Inspect the target before retrying.');
    if (action === 'hand-task') return failure('Handoff result unknown. Verify the chat before retrying.');
  }
  const text = output.length > 24_000 ? output.slice(0, 24_000) + '\n[truncated]' : output;
  return { success, text: text || JSON.stringify({ ok: success }) };
}
