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

export function isDefaultClaudeBinaryName(claudeBinary: string): boolean {
  const base = path.basename(claudeBinary.trim()).toLowerCase();
  return base === 'claude' || base === 'claude.exe' || base === 'claude.cmd';
}

function withStandardMacPaths(envPath: string): string {
  if (process.platform !== 'darwin') return envPath;
  const parts = envPath.split(path.delimiter).filter(Boolean);
  for (const extra of ['/opt/homebrew/bin', '/usr/local/bin']) {
    if (!parts.includes(extra)) parts.push(extra);
  }
  return parts.join(path.delimiter);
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
  const trimmedBin = claudeBinary.trim() || 'claude';
  if (path.basename(trimmedBin).toLowerCase().startsWith('codex')) {
    return { kind: 'codex', binary: trimmedBin };
  }
  const claude = { kind: 'claude' as const, binary: trimmedBin };
  const codex = { kind: 'codex' as const, binary: 'codex' };
  const forced = env.STEWARD_AGENT?.trim().toLowerCase();
  if (forced === 'claude') return claude;
  if (forced === 'codex') return codex;
  const envPath = env.PATH ?? '';
  const claudeFound = trimmedBin.includes('/') ? isExecutable(trimmedBin) : Boolean(find(trimmedBin, envPath));
  if (claudeFound) return claude;
  if (find('codex', envPath)) return codex;
  return claude;
}

/**
 * Resolves the `codex` binary to fail over to at runtime when `claude` is installed
 * on disk but fails due to org policy, auth expiry, billing, or quota limits.
 * Returns `null` when `STEWARD_AGENT=claude` is explicitly forced or when `claudeBinary`
 * is a custom non-Claude test script (unless `STEWARD_ALLOW_CODEX_FALLBACK=1`).
 */
export function resolveCodexFallbackBinary(
  claudeBinary: string,
  env: NodeJS.ProcessEnv = process.env,
  find: (name: string, envPath: string) => string | null = findOnPath,
): string | null {
  const forced = env.STEWARD_AGENT?.trim().toLowerCase();
  if (forced === 'claude') return null;
  if (!isDefaultClaudeBinaryName(claudeBinary) && env.STEWARD_ALLOW_CODEX_FALLBACK !== '1') {
    return null;
  }
  const explicitCodex = env.STEWARD_CODEX_BIN?.trim();
  if (explicitCodex) {
    if (explicitCodex.includes('/')) {
      return isExecutable(explicitCodex) ? explicitCodex : null;
    }
    return find(explicitCodex, withStandardMacPaths(env.PATH ?? ''));
  }
  const rawPath = env.PATH ?? '';
  if (find('codex', rawPath)) return 'codex';
  return find('codex', withStandardMacPaths(rawPath));
}

/**
 * Resolves the `claude` binary for an explicit switch back to Claude.
 * Returns `null` when `STEWARD_AGENT=codex` is explicitly forced or when `claudeBinary`
 * is a custom non-Claude/non-Codex test script (unless `STEWARD_ALLOW_CODEX_FALLBACK=1`).
 */
export function resolveClaudeFallbackBinary(
  claudeBinary: string,
  env: NodeJS.ProcessEnv = process.env,
  find: (name: string, envPath: string) => string | null = findOnPath,
): string | null {
  const forced = env.STEWARD_AGENT?.trim().toLowerCase();
  if (forced === 'codex') return null;
  const trimmed = claudeBinary.trim() || 'claude';
  const base = path.basename(trimmed).toLowerCase();
  const isNamedCodex = base.startsWith('codex');
  if (!isDefaultClaudeBinaryName(trimmed) && !isNamedCodex && env.STEWARD_ALLOW_CODEX_FALLBACK !== '1') {
    return null;
  }
  const candidate = isNamedCodex ? (env.STEWARD_CLAUDE_BIN?.trim() || 'claude') : trimmed;
  if (candidate.includes('/')) {
    return isExecutable(candidate) ? candidate : null;
  }
  const rawPath = env.PATH ?? '';
  if (find(candidate, rawPath)) return candidate;
  return find(candidate, withStandardMacPaths(rawPath));
}

const AGENT_CLI_UNAVAILABLE_RE =
  /(?:organization has disabled|disabled claude|subscription access for claude|not logged in|please run \/login|claude auth login|codex login|unauthenticated|unauthorized|authentication[ _-]error|invalid api key|invalid x-api-key|oauth token|credit balance is too low|insufficient[ _-](?:credits|quota)|billing|hit your limit|usage limit|rate[ _-]limit|quota exceeded|model is not supported|spawn .* enoent|command not found)/i;

/**
 * Detects CLI failures (Claude or Codex) where the active agent CLI cannot serve turns
 * (org-disabled subscription, logged-out auth, depleted credits/quota, missing binary)
 * and Steward should fail over to the alternate CLI.
 */
export function isAgentCliRuntimeUnavailableError(params: {
  stderr?: string;
  partialText?: string;
  message?: string;
  toolUseCount?: number;
}): boolean {
  const combined = `${params.message ?? ''}\n${params.partialText ?? ''}\n${params.stderr ?? ''}`;
  if (!combined.trim()) return false;
  if ((params.toolUseCount ?? 0) > 0) return false;
  return AGENT_CLI_UNAVAILABLE_RE.test(combined);
}

export const isClaudeRuntimeUnavailableError = isAgentCliRuntimeUnavailableError;

/**
 * Parses deliberate user chat instructions asking Steward itself to switch between
 * Claude and Codex (e.g. "/claude", "switch to claude", "try claude", "switch to codex",
 * or "switch to claude and summarize my tabs"), while ignoring desktop window commands
 * like "switch to Claude window" or "use Codex app on ~/code/foo".
 */
export function parseExplicitAgentSwitchRequest(
  rawText: string,
): { target: AgentCliKind; remainder: string } | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const slashMatch = trimmed.match(/^\/(claude|codex)(?:\s+([\s\S]*))?$/i);
  if (slashMatch) {
    return {
      target: slashMatch[1].toLowerCase() as AgentCliKind,
      remainder: (slashMatch[2] ?? '').trim(),
    };
  }

  const naturalMatch =
    trimmed.match(
      /^(?:please\s+|hey\s+steward[\s,]+)?(?:switch|change|move|flip|go)\s+(?:back\s+)?(?:over\s+)?to\s+(claude(?:\s+code)?|codex(?:\s+cli)?)(?:\s+(?:cli|agent|model|brain|now|please))?(?:[.!?\s]*$|[\s,.:;-]+(?:and\s+|then\s+)?([\s\S]+))$/i,
    ) ??
    trimmed.match(
      /^(?:please\s+|hey\s+steward[\s,]+)?(?:use|try)\s+(claude(?:\s+code)?|codex(?:\s+cli)?)(?:\s+(?:cli|agent|model|brain|instead|again|now))?(?:[.!?\s]*$|[\s,.:;-]+(?:and\s+|to\s+)?([\s\S]+))$/i,
    );

  if (!naturalMatch) return null;

  const remainder = (naturalMatch[2] ?? '').trim();
  // Do NOT hijack desktop window/app targeting like "switch to Claude window" or "use Codex on ~/repo"
  if (/^(?:(?:window|app|tab|desktop|ide)\b|(?:on|in)\s+[~/])/i.test(remainder)) {
    return null;
  }

  const targetWord = naturalMatch[1].toLowerCase();
  const target: AgentCliKind = targetWord.startsWith('codex') ? 'codex' : 'claude';
  return { target, remainder };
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
  /** Optional local image file paths for Turn-0 vision (`-i`). */
  imagePaths?: string[];
  /** Optional Codex model override (e.g. gpt-6.2-sol / gpt-6.1-terra / gpt-6.3-astra). */
  model?: string;
  /** Optional Codex reasoning effort override (`none` | `low` | `medium` | `high`). */
  reasoningEffort?: string;
}

/**
 * `codex exec` arguments mirroring Steward's Claude flags. The prompt is read from stdin.
 */
export function buildCodexArgs(o: CodexArgsInput): string[] {
  const resume = Boolean(o.resumeSessionId);
  // --ignore-user-config keeps the user's Codex MCP servers (which run outside the sandbox)
  // out of Steward turns, like --strict-mcp-config does for Claude.
  const args = ['exec', ...(resume ? ['resume'] : []), '--json', '--skip-git-repo-check', '--ignore-user-config'];
  args.push('-c', `developer_instructions=${JSON.stringify(o.systemPrompt)}`);
  if (o.model) {
    args.push('-m', o.model);
  }
  if (o.reasoningEffort) {
    args.push('-c', `model_reasoning_effort=${JSON.stringify(o.reasoningEffort)}`);
  }
  if (!o.isActing) {
    // Non-interactive `codex exec` rejects commands if approval_policy asks a human;
    // read-only safety is enforced by `--sandbox read-only` + `steward-tool-guard.mjs`.
    args.push('-c', 'approval_policy="never"');
  }
  if (o.guardCommand) {
    args.push(
      '--enable',
      'hooks',
      '--dangerously-bypass-hook-trust',
      '-c',
      `hooks.PreToolUse=[{matcher="Bash|Write|Edit|MultiEdit|NotebookEdit",hooks=[{type="command",command=${JSON.stringify(o.guardCommand)}}]}]`,
    );
  }
  if (o.imagePaths && o.imagePaths.length > 0) {
    for (const img of o.imagePaths) {
      if (img) args.push('-i', img);
    }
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
