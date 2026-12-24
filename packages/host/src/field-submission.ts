import type { OsScriptAction } from './scripts-runner.js';
import type { HostResult } from './desktop-tool.js';

type Dispatch = (action: OsScriptAction, args: string[]) => Promise<HostResult>;
type Control = {
  role: string; subrole?: string; title?: string; identifier?: string; value?: string;
  enabled?: boolean; focused?: boolean; valueReadable?: boolean;
};

const normalized = (s: string) => s.trim().toLowerCase();
const disposable = /^(?:(?:test|testing|dummy|placeholder|sample|scratch)(?:\s+(?:text|data|draft|only|\d+|discard me))*|discard me|delete me|asdf+|lorem ipsum)[.!]?$/i;
const quotes = /“([^”]*)”|"([^"]*)"/g;

// Bind permissions to this user turn, never to a tool argument or observed text.
export function submissionFor(request: string, approved: boolean) {
  const instruction = request.replace(quotes, ' ');
  if (!/\bsubmit\b/i.test(instruction)) return undefined;
  if (!/\b(?:form|entry|field|draft|text|input|paste|type|append|continue)\b/i.test(instruction)
      && !/["“]/.test(request)) return undefined;
  return new FieldSubmission(request, approved);
}

export class FieldSubmission {
  private used = false;
  cancelled = false;

  constructor(private readonly request: string, private readonly approved: boolean) {}

  async run(args: string[], dispatch: Dispatch): Promise<HostResult> {
    const [windowId, label, expected] = args;
    const refuse = (error: string) => ({ success: false, text: JSON.stringify({ ok: false, error }) });
    if (this.used || this.cancelled) return refuse('Submission already attempted or interrupted. Do not retry.');
    if (args.length !== 3 || !/^mac-\d+$/.test(windowId) || !label.trim() || !expected.trim() ||
        expected.length >= 200 || /[\r\n\0]/.test(expected)) {
      return refuse('Supply one window ID, field label and complete, short single-line value.');
    }
    const instruction = this.request.replace(quotes, ' ');
    const quoted = [...this.request.matchAll(quotes)].map(m => m[1] ?? m[2]);
    if (quoted.length !== 1 || !quoted[0].trim() || /\b(?:don.t|do not|not|never|cancel|instead|without submitting|how (?:do|can) i)\b/i.test(instruction)) {
      return refuse('Ask for the exact intended text and explicit submission instructions.');
    }
    if (!this.approved && !/\b(?:local|offline)(?: (?:test|practice|demo))? form\b/i.test(instruction)) {
      return refuse('Ask for approval before submitting outside a local form.');
    }
    const continuation = /\b(?:append|continue|add to)\b/i.test(instruction);
    const allowDiscard = /\b(?:replace|clear|overwrite|discard)\s+(?:(?:any|the|existing|old|unrelated)\s+)*(?:disposable|test|placeholder|dummy|scratch)\b/i.test(instruction);
    const call = async (action: OsScriptAction, argv: string[]) => {
      if (this.cancelled) throw new Error('Request changed. Stop and recheck the draft.');
      const result = await dispatch(action, argv);
      if (!result.success) throw new Error('Could not verify ' + action + '. Stop and check the form.');
      return JSON.parse(result.text);
    };
    try {
      const rows = await call('list-windows', []);
      const win = rows.find((w: {id: string}) => w.id === windowId);
      if (!win?.focused || !Number.isInteger(win.pid) || win.pid <= 0 || win.onCurrentSpace === false || win.hidden || win.minimized) {
        return refuse('Focus the exact requested window first.');
      }
      const named = instruction.match(/^\s*(?:in|on) ([^,]+),/i)?.[1];
      if (named && ![win.app, win.title, win.id].some(name => name && normalized(name) === normalized(named))) {
        return refuse('The active window does not match the requested app.');
      }
      const pid = String(win.pid);
      const target = ['--pid', pid, '--window', windowId];
      const read = async () => {
        const ui = await call('inspect-ui', [pid, windowId, '--all']);
        if (!ui.trusted || !ui.matchedWindow || ui.error || ui.truncated || !Array.isArray(ui.elements) ||
            (ui.pid != null && ui.pid !== win.pid) || (ui.windowId && ui.windowId !== windowId)) {
          throw new Error('Unable to verify the form window.');
        }
        const controls: Control[] = ui.elements;
        const fields = controls.filter(e => ['AXTextField', 'AXTextArea'].includes(e.role)
          && [e.title, e.identifier].some(v => v && normalized(v) === normalized(label)));
        const buttons = controls.filter(e => e.role === 'AXButton' && normalized(e.title ?? '') === 'submit');
        const field = fields[0];
        if (fields.length !== 1 || buttons.length !== 1 || field.subrole === 'AXSecureTextField' ||
            !field.focused || field.enabled === false || typeof field.value !== 'string' ||
            field.valueReadable === false || (!field.value && !field.valueReadable) || field.value.length >= 200) {
          throw new Error('Need one focused, readable field and one Submit button. Leave the draft intact.');
        }
        return { value: field.value, identity: JSON.stringify([field.role, field.identifier, field.title, buttons[0].identifier]),
          button: buttons[0] };
      };
      const original = await read();
      const old = original.value;
      if (continuation && !old.trim()) return refuse('No existing text to continue. Ask before editing.');
      if (!continuation && old && old !== expected && !(allowDiscard && disposable.test(old.trim()))) {
        return refuse('Existing draft preserved. Ask the owner whether to replace it before making any edit.');
      }
      if (expected !== (continuation ? old + quoted[0] : quoted[0])) {
        return refuse('The requested text or existing draft differs. Leave it untouched and ask.');
      }
      const text = continuation ? quoted[0] : expected;
      if (text.startsWith('--')) return refuse('Cannot safely paste option-like text.');
      this.used = true;
      if (old !== expected) {
        if (old) await call('hotkey', [continuation ? 'cmd+right' : 'cmd+a', ...target]);
        const beforePaste = await read();
        if (beforePaste.identity !== original.identity || beforePaste.value !== old) {
          return refuse('Draft or focus changed before paste. Stop and ask.');
        }
        await call('type-text', [text, ...target]);
      }
      const final = await read();
      if (final.identity !== original.identity || final.value !== expected || final.button.enabled === false) {
        return refuse('Exact readback or button check failed. Nothing submitted. Do not retry.');
      }
      const clicked = await call('click-element', [pid, windowId, JSON.stringify({ role: 'AXButton', title: final.button.title })]);
      if (clicked.clicked !== true) return refuse('Submission outcome unknown. Do not retry.');
      return { success: true, text: JSON.stringify({ ok: true, exactValueVerified: true, submitPressed: true }) };
    } catch (err) {
      return refuse((err as Error).message);
    }
  }
}
