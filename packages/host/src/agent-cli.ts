import fs from 'node:fs';
import path from 'node:path';

/**
 * Lets Steward run its turns on the OpenAI Codex CLI when the Claude CLI is not installed.
 *
 * Codex's `exec --json` events are translated into Claude `stream-json` lines, so the
 * existing stream trackers, trace collector and resume handling keep working unchanged.
 */

export type AgentCliKind = 'claude' | 'codex';

/** Full path of an executable found on PATH, or null. */
export function findOnPath(name: string, envPath: string = process.env.PATH ?? ''): string | null {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, name);
    if (isExecutable(full)) return full;
  }
  return null;
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * STEWARD_AGENT (`claude` | `codex`) forces a CLI. Otherwise the configured Claude binary
 * when it exists, else `codex` when it exists, else the Claude binary (so the usual
 * "not found" error still shows).
 */
export function pickAgentCli(
  claudeBinary: string,
  env: NodeJS.ProcessEnv = process.env,
  find: (name: string, envPath: string) => string | null = findOnPath,
): { kind: AgentCliKind; binary: string } {
  const claude = { kind: 'claude' as const, binary: claudeBinary };
  const codex = { kind: 'codex' as const, binary: 'codex' };
  const forced = env.STEWARD_AGENT?.trim().toLowerCase();
  if (forced === 'claude') return claude;
  if (forced === 'codex') return codex;
  const envPath = env.PATH ?? '';
  const claudeFound = claudeBinary.includes('/') ? isExecutable(claudeBinary) : Boolean(find(claudeBinary, envPath));
  if (claudeFound) return claude;
  if (find('codex', envPath)) return codex;
  return claude;
}

export interface CodexArgsInput {
  systemPrompt: string;
  /** Acting mode (not paused). */
  isActing: boolean;
  skipPermissions: boolean;
  resumeSessionId?: string;
  cwd: string;
  /** Extra writable dirs; only meaningful in the workspace-write sandbox. */
  addDirs: string[];
  /** Shell command run as a PreToolUse hook on every Bash call (the Steward tool guard). */
  guardCommand?: string;
}

/**
 * `codex exec` arguments mirroring Steward's Claude flags. The prompt is read from stdin.
 * Claude-only settings (model name, provider, base URL, extraArgs) are not passed: Codex
 * uses its own default model.
 */
export function buildCodexArgs(o: CodexArgsInput): string[] {
  const resume = Boolean(o.resumeSessionId);
  // --ignore-user-config keeps the user's Codex MCP servers (which run outside the sandbox)
  // out of Steward turns, like --strict-mcp-config does for Claude.
  const args = ['exec', ...(resume ? ['resume'] : []), '--json', '--skip-git-repo-check', '--ignore-user-config'];
  args.push('-c', `developer_instructions=${JSON.stringify(o.systemPrompt)}`);
  if (o.guardCommand) {
    args.push(
      '--enable',
      'hooks',
      '--dangerously-bypass-hook-trust',
      '-c',
      `hooks.PreToolUse=[{matcher="Bash",hooks=[{type="command",command=${JSON.stringify(o.guardCommand)}}]}]`,
    );
  }
  const sandbox = o.isActing ? 'workspace-write' : 'read-only';
  if (o.isActing && o.skipPermissions) {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (resume) {
    // `exec resume` has no --sandbox flag.
    args.push('-c', `sandbox_mode="${sandbox}"`);
  } else {
    args.push('--sandbox', sandbox);
  }
  if (resume) {
    args.push(o.resumeSessionId!);
  } else {
    args.push('--cd', o.cwd);
    if (sandbox === 'workspace-write' && !o.skipPermissions) {
      for (const dir of o.addDirs) args.push('--add-dir', dir);
    }
  }
  args.push('-');
  return args;
}

/** Codex reports shell calls as `/bin/bash -lc '<cmd>'`; returns the inner command. */
export function unwrapShell(cmd: string): string {
  const m = cmd.match(/^\/bin\/(?:ba|z)?sh -lc '([\s\S]*)'$/);
  return m ? m[1].replace(/'\\''/g, "'") : cmd;
}

/** Codex wraps API errors as a JSON string; returns the readable message inside. */
export function codexErrorText(msg: string): string {
  try {
    const parsed = JSON.parse(msg) as { error?: { message?: unknown } };
    if (typeof parsed?.error?.message === 'string') return parsed.error.message;
  } catch {
    // plain text
  }
  return msg;
}

type CodexItem = {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  status?: string;
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: { content?: Array<{ type?: string; text?: string }> };
  error?: { message?: string };
  query?: string;
  changes?: Array<{ path?: string; kind?: string }>;
};

type CodexEvent = {
  type?: string;
  thread_id?: string;
  item?: CodexItem;
  usage?: unknown;
  error?: { message?: string };
  message?: string;
};

const TOOL_ITEM_TYPES = new Set(['command_execution', 'mcp_tool_call', 'web_search', 'file_change']);

/** Turns a Codex JSONL stream into Claude stream-json lines. */
export class CodexStreamTranslator {
  private buf = '';
  private sessionId?: string;
  private lastText = '';
  private errorText = '';
  private readonly startedTools = new Set<string>();

  /** Feed raw Codex stdout; returns the Claude stream-json text for the complete lines. */
  push(chunk: string): string {
    this.buf += chunk;
    let out = '';
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      out += this.translateLine(this.buf.slice(0, i));
      this.buf = this.buf.slice(i + 1);
    }
    return out;
  }

  /** Translates any trailing line without a newline. */
  flush(): string {
    const rest = this.buf;
    this.buf = '';
    return rest.trim() ? this.translateLine(rest) : '';
  }

  /** The last turn or stream error Codex reported, readable. Empty when none. */
  getError(): string {
    return this.errorText;
  }

  private translateLine(line: string): string {
    if (!line.trim()) return '';
    let ev: CodexEvent;
    try {
      ev = JSON.parse(line) as CodexEvent;
    } catch {
      return '';
    }
    return this.translate(ev)
      .map((o) => JSON.stringify(o) + '\n')
      .join('');
  }

  private translate(ev: CodexEvent): object[] {
    const session = this.sessionId ? { session_id: this.sessionId } : {};
    const item = ev.item ?? {};
    switch (ev.type) {
      case 'thread.started':
        if (ev.thread_id) this.sessionId = ev.thread_id;
        return [{ type: 'system', subtype: 'init', session_id: this.sessionId, model: 'codex' }];
      case 'turn.started':
        this.lastText = '';
        this.errorText = '';
        return [];
      case 'item.started':
        if (!item.id || !TOOL_ITEM_TYPES.has(item.type ?? '')) return [];
        this.startedTools.add(item.id);
        return [this.assistant(this.toolUse(item))];
      case 'item.completed':
        return this.completed(item);
      case 'turn.completed':
        return [{ type: 'result', subtype: 'success', is_error: false, result: this.lastText, ...session, usage: ev.usage }];
      case 'turn.failed':
        this.errorText = codexErrorText(ev.error?.message ?? 'Codex turn failed');
        return [{ type: 'result', subtype: 'error_during_execution', is_error: true, result: this.errorText, ...session }];
      case 'error':
        if (ev.message) this.errorText = codexErrorText(ev.message);
        return [];
      default:
        return [];
    }
  }

  private completed(item: CodexItem): object[] {
    if (item.type === 'agent_message' && typeof item.text === 'string') {
      this.lastText = item.text;
      return [this.assistant({ type: 'text', text: item.text })];
    }
    if (item.type === 'reasoning' && item.text?.trim()) {
      return [this.assistant({ type: 'thinking', thinking: item.text })];
    }
    if (!item.id || !TOOL_ITEM_TYPES.has(item.type ?? '')) return [];
    const out: object[] = [];
    if (!this.startedTools.delete(item.id)) out.push(this.assistant(this.toolUse(item)));
    out.push({
      type: 'user',
      ...(this.sessionId ? { session_id: this.sessionId } : {}),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: item.id, content: this.toolOutput(item), is_error: this.toolFailed(item) }],
      },
    });
    return out;
  }

  private assistant(block: object): object {
    return {
      type: 'assistant',
      ...(this.sessionId ? { session_id: this.sessionId } : {}),
      message: { role: 'assistant', model: 'codex', content: [block] },
    };
  }

  private toolUse(item: CodexItem): object {
    const id = item.id;
    switch (item.type) {
      case 'command_execution':
        return { type: 'tool_use', id, name: 'Bash', input: { command: unwrapShell(item.command ?? '') } };
      case 'mcp_tool_call':
        return { type: 'tool_use', id, name: `mcp__${item.server ?? 'mcp'}__${item.tool ?? 'tool'}`, input: item.arguments ?? {} };
      case 'web_search':
        return { type: 'tool_use', id, name: 'WebSearch', input: { query: item.query ?? '' } };
      default:
        return {
          type: 'tool_use',
          id,
          name: 'Edit',
          input: { file_path: (item.changes ?? []).map((c) => c.path).join(', '), changes: item.changes ?? [] },
        };
    }
  }

  private toolOutput(item: CodexItem): string {
    switch (item.type) {
      case 'command_execution':
        return item.aggregated_output ?? '';
      case 'mcp_tool_call':
        return item.error?.message ?? (item.result?.content ?? []).map((c) => c.text ?? '').join('\n');
      case 'file_change':
        return (item.changes ?? []).map((c) => `${c.kind ?? 'update'} ${c.path ?? ''}`).join('\n');
      default:
        return '';
    }
  }

  private toolFailed(item: CodexItem): boolean {
    if (item.status === 'failed') return true;
    if (item.type === 'command_execution') return typeof item.exit_code === 'number' && item.exit_code !== 0;
    return item.type === 'mcp_tool_call' && Boolean(item.error);
  }
}
