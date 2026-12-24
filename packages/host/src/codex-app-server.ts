import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import type { LiveConfig } from '@steward/shared';
import { codexErrorText, unwrapShell } from './agent-cli.js';
import { desktopTool, runDesktopTool, type HostResult } from './desktop-tool.js';
import type { ScriptRunner } from './scripts-runner.js';
import type { FieldSubmission } from './field-submission.js';
import {
  FAST_MODEL_PREFERENCE,
  pickAvailableModel,
  runToolGuardCheck,
  selectCodexSpeedProfile,
  type CodexCatalogModel,
} from './codex-speed.js';

export * from './codex-speed.js';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

// The model shell is read-only. Route focus through the host's checked
// window operation without exposing arbitrary command execution.
const focusTool = {
  type: 'function', name: 'steward_focus_window',
  description: 'Bring a specific open window to the front across Spaces. Use its exact ID from inventory. Returns verified focus.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['windowId'],
    properties: { windowId: { type: 'string' } } },
};

const memoryTool = {
  type: 'function', name: 'steward_save_memory',
  description: 'Save one factual note to Steward long-term memory only at the user’s explicit request.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['note'],
    properties: { note: { type: 'string', minLength: 1, maxLength: 1600 } } },
};
const operatorTools = [focusTool, desktopTool, memoryTool];

export interface CodexAppServerTurnOptions {
  binary: string;
  prompt: string;
  staticSystemPrompt: string;
  cwd: string;
  addDirs: string[];
  isActing: boolean;
  skipPermissions: boolean;
  resumeThreadId?: string;
  imagePaths?: string[];
  liveConfig?: LiveConfig;
  guardScriptPath: string;
  guardEnv: NodeJS.ProcessEnv;
  skipToolGuard?: boolean;
  idleTimeoutMs: number;
  maxRunMs: number;
  signal?: AbortSignal;
  onStreamJsonChunk: (chunk: string) => void;
  focusWindow?: (windowId: string) => Promise<{ verified: boolean; error?: string }>;
  saveMemory?: (note: string) => Promise<void>;
  desktop?: { runner: Pick<ScriptRunner, 'runOsScript'>; screenshotsDir: string; submission?: FieldSubmission };
  onOperatorFailure?: (reason: string) => void;
  onSteerReady?: (fn: ((steerPrompt: string, displayDetail: string) => boolean) | null) => void;
}

export interface CodexAppServerTurnResult {
  sessionId: string;
  model: string;
  stderr: string;
}

// Keep one JSON-RPC connection so a running turn can be steered or interrupted.
export class CodexAppServerClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private procBinary = '';
  private stdoutBuf = '';
  private stderrRing = '';
  private nextId = 1;
  private initPromise: Promise<boolean> | null = null;
  private ready = false;
  private stopped = false;
  private catalog: CodexCatalogModel[] = [];
  private disabledPluginIds: string[] = [
    'codex-app-tools@openai-bundled',
    'browser@openai-bundled',
    'unified-computer-use@openai-bundled',
    'computer-use@openai-bundled',
    'visualize@openai-bundled',
  ];
  private readonly loadedThreads = new Set<string>();
  private standbyThread: {
    threadId: string;
    cwd: string;
    sandboxMode: string;
    promptKey: string;
  } | null = null;
  private standbyWarmPromise: Promise<void> | null = null;
  private activeTurnCount = 0;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly turnListeners = new Set<(msg: Record<string, unknown>) => void>();

  public getCatalog(): readonly CodexCatalogModel[] {
    return this.catalog;
  }

  public isReady(): boolean {
    return Boolean(this.ready && this.proc && this.proc.exitCode === null && this.proc.signalCode === null);
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.resetProcess('stopped');
  }

  private resetProcess(reason: string): void {
    this.ready = false;
    this.initPromise = null;
    this.loadedThreads.clear();
    this.standbyThread = null;
    this.standbyWarmPromise = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`Codex app-server reset (${reason})`));
    }
    this.pending.clear();
    if (this.proc) {
      const child = this.proc;
      this.proc = null;
      try {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      } catch {
        // ignore
      }
      try {
        if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, 'SIGTERM');
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      child.unref();
    }
  }

  public async ensureReady(binary = 'codex', baseEnv: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    if (this.stopped) return false;
    if (this.isReady() && this.procBinary === binary) return true;
    if (this.initPromise && this.procBinary === binary) return this.initPromise;

    if (this.proc && this.procBinary !== binary) {
      this.resetProcess('binary_changed');
    }
    this.procBinary = binary;
    this.initPromise = this.spawnAndInit(binary, baseEnv).finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async spawnAndInit(binary: string, baseEnv: NodeJS.ProcessEnv): Promise<boolean> {
    try {
      // Strip per-turn variables so the long-lived daemon always reads live config/runtime state
      // while `runToolGuardCheck` still receives the exact per-turn `opts.guardEnv`.
      const daemonEnv: NodeJS.ProcessEnv = { ...baseEnv };
      delete daemonEnv.STEWARD_READ_ONLY_MODE;
      delete daemonEnv.STEWARD_CHANNEL;
      delete daemonEnv.STEWARD_SKIP_TOOL_GUARD;
      delete daemonEnv.STEWARD_ACTION_SPEED;
      delete daemonEnv.STEWARD_VERIFY_UI_DELTA;

      const child = spawn(
        binary,
        [
          'app-server',
          '--disable',
          'apps',
          '--disable',
          'computer_use',
          '--disable',
          'browser_use',
          '-c',
          'mcp_servers={}',
          '-c',
          'plugins={}',
          '-c',
          'project_doc_max_bytes=0',
        ],
        {
          env: daemonEnv,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      this.proc = child;
      this.stdoutBuf = '';
      this.stderrRing = '';

      child.stdin.on('error', () => undefined);
      child.stderr.on('data', (chunk: Buffer) => {
        this.stderrRing = (this.stderrRing + chunk.toString('utf8')).slice(-8000);
      });
      child.stdout.on('data', (chunk: Buffer) => {
        this.handleStdout(chunk.toString('utf8'));
      });
      child.on('exit', () => {
        if (this.proc === child) {
          this.resetProcess('process_exited');
        }
      });
      child.on('error', () => {
        if (this.proc === child) {
          this.resetProcess('spawn_error');
        }
      });

      const initRes = await this.rpc('initialize', {
        clientInfo: { name: 'steward-host', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      }, 2500);
      if (!initRes || typeof initRes !== 'object') {
        this.resetProcess('invalid_initialize_response');
        return false;
      }
      this.sendNotification('initialized', {});

      // Populate model catalog before marking ready (~30 ms) so Turn 1 always routes to fast Sol/Terra
      try {
        const listRes = (await this.rpc('model/list', {}, 3000)) as {
          data?: Array<{
            id?: string;
            model?: string;
            defaultReasoningEffort?: string;
            supportedReasoningEfforts?: Array<{ reasoningEffort?: string; effort?: string } | string>;
          }>;
        };
        if (Array.isArray(listRes?.data)) {
          this.catalog = listRes.data
            .map((m) => {
              const id = m.id || m.model || '';
              const efforts = (m.supportedReasoningEfforts ?? [])
                .map((e) => (typeof e === 'string' ? e : e?.reasoningEffort || e?.effort || ''))
                .filter(Boolean);
              return { id, defaultEffort: m.defaultReasoningEffort, supportedEfforts: efforts };
            })
            .filter((m) => Boolean(m.id));
        }
      } catch {
        // Non-fatal; fallback profile defaults still work
      }
      try {
        const installedPlugins = (await this.rpc('plugin/installed', {}, 1500)) as {
          plugins?: Array<{ id?: string }>;
          data?: Array<{ id?: string }>;
        };
        const ids = [...(installedPlugins?.plugins ?? []), ...(installedPlugins?.data ?? [])]
          .map((p) => p?.id || '')
          .filter(Boolean);
        if (ids.length > 0) {
          this.disabledPluginIds = Array.from(new Set([...this.disabledPluginIds, ...ids]));
        }
      } catch {
        // Non-fatal; default bundled plugin blocklist still applies
      }
      this.ready = true;
      return true;
    } catch {
      this.resetProcess('init_failed');
      return false;
    }
  }

  private handleStdout(text: string): void {
    this.stdoutBuf += text;
    let nl: number;
    while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!line.startsWith('{')) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof msg.id === 'number' && !('method' in msg)) {
        const waiter = this.pending.get(msg.id);
        if (waiter) {
          this.pending.delete(msg.id);
          clearTimeout(waiter.timer);
          if (msg.error) {
            const errObj = msg.error as { message?: string };
            waiter.reject(new Error(errObj?.message || JSON.stringify(msg.error)));
          } else {
            waiter.resolve(msg.result);
          }
        }
        continue;
      }
      for (const listener of this.turnListeners) {
        listener(msg);
      }
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.proc || this.proc.stdin.destroyed || this.proc.stdin.writableEnded) {
      throw new Error('Codex app-server stdin is not writable');
    }
    this.proc.stdin.write(JSON.stringify(payload) + '\n');
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.sendRaw({ jsonrpc: '2.0', method, params });
  }

  private rpc(method: string, params: Record<string, unknown>, timeoutMs = 10_000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  // Allocate an idle thread. A synthetic warmup turn spends inference and can
  // still be running when the first real request claims the thread.
  public async warmStandbyThread(params: {
    binary: string;
    baseEnv: NodeJS.ProcessEnv;
    staticSystemPrompt: string;
    cwd: string;
    isActing: boolean;
    skipPermissions: boolean;
  }): Promise<void> {
    if (this.stopped || this.activeTurnCount > 0) return;
    const ok = await this.ensureReady(params.binary, params.baseEnv);
    if (!ok || this.stopped || this.activeTurnCount > 0) return;

    const sandboxMode = !params.isActing || params.baseEnv.STEWARD_OPERATOR_ONLY === '1'
      ? 'read-only'
      : params.skipPermissions
        ? 'danger-full-access'
        : 'workspace-write';
    const promptKey = params.staticSystemPrompt;
    if (
      this.standbyThread &&
      this.standbyThread.cwd === params.cwd &&
      this.standbyThread.sandboxMode === sandboxMode &&
      this.standbyThread.promptKey === promptKey
    ) {
      return;
    }
    if (this.standbyWarmPromise) return this.standbyWarmPromise;

    this.standbyWarmPromise = (async () => {
      try {
        const fastModel = pickAvailableModel(FAST_MODEL_PREFERENCE, this.catalog)?.id;
        // Skip connection handshake on mock binaries without real models
        if (!fastModel || this.catalog.length <= 1) return;
        const started = (await this.rpc(
          'thread/start',
          {
            model: fastModel,
            cwd: params.cwd,
            approvalPolicy: 'untrusted',
            sandbox: sandboxMode,
            baseInstructions: params.staticSystemPrompt,
            ...(params.baseEnv.STEWARD_OPERATOR_ONLY === '1' ? { dynamicTools: operatorTools } : {}),
            serviceTier: 'fast',
            ephemeral: false,
          },
          6000,
        )) as { thread?: { id?: string } };
        const tid = started?.thread?.id || '';
        if (!tid || this.stopped || this.activeTurnCount > 0) return;
        this.loadedThreads.add(tid);

        if (!this.stopped) {
          this.standbyThread = {
            threadId: tid,
            cwd: params.cwd,
            sandboxMode,
            promptKey,
          };
        }
      } catch {
        // Non-fatal
      }
    })().finally(() => {
      this.standbyWarmPromise = null;
    });

    return this.standbyWarmPromise;
  }

  public async runTurn(opts: CodexAppServerTurnOptions): Promise<CodexAppServerTurnResult> {
    const ok = await this.ensureReady(opts.binary, opts.guardEnv);
    if (!ok) {
      throw new Error('Codex app-server unavailable');
    }

    // Wait briefly if a background standby warmup is mid-flight so we can claim it cleanly
    if (!opts.resumeThreadId && this.standbyWarmPromise) {
      await Promise.race([
        this.standbyWarmPromise,
        new Promise<void>((r) => setTimeout(r, 1200)),
      ]);
    }

    this.activeTurnCount += 1;
    const speed = selectCodexSpeedProfile({
      prompt: opts.prompt,
      liveConfig: opts.liveConfig,
      catalog: this.catalog,
    });
    const useFastTier = (opts.liveConfig?.modelSpeed ?? 'balanced') !== 'deep';
    const modelLabel = speed.model ? `codex:${speed.model}` : 'codex';
    const sandboxMode = !opts.isActing || opts.guardEnv.STEWARD_OPERATOR_ONLY === '1'
      ? 'read-only'
      : opts.skipPermissions
        ? 'danger-full-access'
        : 'workspace-write';
    const promptKey = opts.staticSystemPrompt;

    let threadId = opts.resumeThreadId?.trim() || '';
    try {
      if (threadId) {
        if (!this.loadedThreads.has(threadId)) {
          try {
            await this.rpc(
              'thread/resume',
              {
                threadId,
                cwd: opts.cwd,
                approvalPolicy: 'untrusted',
                sandbox: sandboxMode,
                baseInstructions: opts.staticSystemPrompt,
                excludeTurns: true,
                ...(useFastTier ? { serviceTier: 'fast' } : {}),
                ...(speed.model ? { model: speed.model } : {}),
              },
              6000,
            );
            this.loadedThreads.add(threadId);
          } catch {
            threadId = '';
          }
        }
      }

      if (
        !threadId &&
        this.standbyThread &&
        this.standbyThread.cwd === opts.cwd &&
        this.standbyThread.sandboxMode === sandboxMode &&
        this.standbyThread.promptKey === promptKey
      ) {
        threadId = this.standbyThread.threadId;
        this.standbyThread = null;
      }

      if (!threadId) {
        const started = (await this.rpc(
          'thread/start',
          {
            ...(speed.model ? { model: speed.model } : {}),
            cwd: opts.cwd,
            approvalPolicy: 'untrusted',
            sandbox: sandboxMode,
            baseInstructions: opts.staticSystemPrompt,
            ...(opts.desktop || opts.focusWindow || opts.saveMemory ? { dynamicTools: operatorTools } : {}),
            ...(useFastTier ? { serviceTier: 'fast' } : {}),
            ephemeral: false,
          },
          8000,
        )) as { thread?: { id?: string } };
        threadId = started?.thread?.id || '';
        if (!threadId) {
          throw new Error('Codex app-server thread/start did not return a thread id');
        }
        this.loadedThreads.add(threadId);
      }

    const emitStreamObj = (obj: Record<string, unknown>) => {
      opts.onStreamJsonChunk(JSON.stringify(obj) + '\n');
    };

    emitStreamObj({
      type: 'system',
      subtype: 'init',
      session_id: threadId,
      model: modelLabel,
    });

    const sandboxPolicy = sandboxMode === 'read-only'
      ? { type: 'readOnly', networkAccess: false }
      : opts.skipPermissions
        ? { type: 'dangerFullAccess' }
        : {
            type: 'workspaceWrite',
            writableRoots: Array.from(new Set([opts.cwd, ...opts.addDirs].map((d) => path.resolve(d)))),
            networkAccess: true,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          };

    const inputItems: Array<Record<string, unknown>> = [];
    for (const imgPath of opts.imagePaths ?? []) {
      if (imgPath) {
        inputItems.push({ type: 'localImage', path: imgPath });
      }
    }
    inputItems.push({
      type: 'text',
      text: opts.prompt,
      text_elements: [],
    });

      return await new Promise<CodexAppServerTurnResult>((resolve, reject) => {
      let activeTurnId = '';
      let settled = false;
      const hostActions = new AbortController();
      let streamedText = '';
      let lastCompletedText = '';
      let errorMessage = '';
      const startedToolIds = new Set<string>();

      let idleTimer: NodeJS.Timeout | null = null;
      let maxTimer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        hostActions.abort();
        if (idleTimer) clearTimeout(idleTimer);
        if (maxTimer) clearTimeout(maxTimer);
        this.turnListeners.delete(onServerMessage);
        opts.signal?.removeEventListener('abort', onAbort);
        opts.onSteerReady?.(null);
      };

      const bumpIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          if (activeTurnId) {
            void this.rpc('turn/interrupt', { threadId, turnId: activeTurnId }, 2000).catch(() => undefined);
          }
          cleanup();
          const err = new Error(`Codex app-server idle timeout after ${opts.idleTimeoutMs}ms`) as Error & {
            timedOut?: boolean;
          };
          err.timedOut = true;
          reject(err);
        }, opts.idleTimeoutMs);
      };

      if (opts.maxRunMs > 0) {
        maxTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          if (activeTurnId) {
            void this.rpc('turn/interrupt', { threadId, turnId: activeTurnId }, 2000).catch(() => undefined);
          }
          cleanup();
          const err = new Error(`Codex app-server max run duration (${opts.maxRunMs}ms) exceeded`) as Error & {
            timedOut?: boolean;
          };
          err.timedOut = true;
          reject(err);
        }, opts.maxRunMs);
      }

      const onAbort = () => {
        if (settled) return;
        settled = true;
        if (activeTurnId) {
          void this.rpc('turn/interrupt', { threadId, turnId: activeTurnId }, 2000).catch(() => undefined);
        }
        cleanup();
        const err = new Error('Stopped by user') as Error & { aborted?: boolean };
        err.aborted = true;
        reject(err);
      };

      if (opts.signal?.aborted) {
        onAbort();
        return;
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const translateToolUse = (item: Record<string, unknown>) => {
        const id = String(item.id || '');
        const t = String(item.type || '');
        if (t === 'commandExecution') {
          return {
            type: 'tool_use',
            id,
            name: 'Bash',
            input: { command: unwrapShell(String(item.command || '')) },
          };
        }
        if (t === 'mcpToolCall') {
          return {
            type: 'tool_use',
            id,
            name: `mcp__${String(item.server || 'mcp')}__${String(item.tool || 'tool')}`,
            input: item.arguments ?? {},
          };
        }
        if (t === 'webSearch') {
          return {
            type: 'tool_use',
            id,
            name: 'WebSearch',
            input: { query: String(item.query || '') },
          };
        }
        const changes = Array.isArray(item.changes) ? (item.changes as Array<{ path?: string }>) : [];
        return {
          type: 'tool_use',
          id,
          name: 'Edit',
          input: { file_path: changes.map((c) => c.path || '').join(', '), changes },
        };
      };

      const isToolItem = (t: string) =>
        t === 'commandExecution' || t === 'mcpToolCall' || t === 'fileChange' || t === 'webSearch';

      const handleApprovalRequest = async (reqId: unknown, method: string, params: Record<string, unknown>) => {
        bumpIdle();
        if (opts.skipToolGuard && opts.isActing && opts.guardEnv.STEWARD_OPERATOR_ONLY !== '1') {
          this.sendRaw({ jsonrpc: '2.0', id: reqId, result: { decision: 'accept' } });
          return;
        }
        // File changes always belong to the downstream coding agent, even on an approved turn.
        if (opts.guardEnv.STEWARD_OPERATOR_ONLY === '1' && method === 'item/fileChange/requestApproval') {
          this.sendRaw({ jsonrpc: '2.0', id: reqId, result: { decision: 'decline' } });
          return;
        }
        let guardPayload: Record<string, unknown>;
        if (method === 'item/commandExecution/requestApproval') {
          const rawCmd = String(params.command || '');
          guardPayload = {
            tool_name: 'Bash',
            tool_input: { command: unwrapShell(rawCmd) },
          };
        } else {
          const changes = Array.isArray(params.changes) ? (params.changes as Array<{ path?: string }>) : [];
          const firstPath = changes[0]?.path || String(params.filePath || '');
          guardPayload = {
            tool_name: 'Edit',
            tool_input: { file_path: firstPath },
          };
        }
        const verdict = await runToolGuardCheck(opts.guardScriptPath, guardPayload,
          opts.desktop?.submission ? { ...opts.guardEnv, STEWARD_READ_ONLY_MODE: '1' } : opts.guardEnv);
        bumpIdle();
        this.sendRaw({
          jsonrpc: '2.0',
          id: reqId,
          result: { decision: verdict.allowed ? 'accept' : 'decline' },
        });
      };

      // Serialize host actions and reuse the original receipt if the RPC is retransmitted.
      const calls = new Map<string, Promise<HostResult>>();
      let memorySaved = false;
      let lastCall: Promise<unknown> = Promise.resolve();
      const handleHostTool = async (params: Record<string, unknown>): Promise<HostResult> => {
        const { tool, callId } = params;
        const args = params.arguments as Record<string, unknown>;
        const invalid = { success: false, text: '{"ok":false,"error":"Invalid or inactive host request"}' };
        if (settled || !activeTurnId || params.turnId !== activeTurnId ||
            typeof callId !== 'string' || !callId || !args || typeof args !== 'object' || Array.isArray(args) ||
            typeof tool !== 'string' || !operatorTools.some(t => t.name === tool)) return invalid;
        const existing = calls.get(callId);
        if (existing) return existing;
        const call = lastCall.then(async (): Promise<HostResult> => {
          if (settled || opts.signal?.aborted) return invalid;
          const report = (name: string, input: Record<string, unknown>) =>
            emitStreamObj({ type: 'assistant', session_id: threadId, message: { role: 'assistant', model: modelLabel,
              content: [{ type: 'tool_use', id: callId, name, input }] } });
          if (tool === desktopTool.name && opts.desktop) {
            let reported = false;
            const result = await runDesktopTool(args, {
              ...opts.desktop, guardEnv: opts.guardEnv, guardScriptPath: opts.guardScriptPath,
              isActing: opts.isActing, signal: hostActions.signal,
              onCommand: command => {
                // Preserve the script trace consumed by chat binding, recipes and activity history.
                reported = true;
                report('Bash', { command, hostTool: tool });
              },
            });
            if (!reported) report(tool, args);
            return result;
          }
          if (tool === memoryTool.name) {
            report(tool, {});
            if (!opts.isActing || !opts.saveMemory || memorySaved ||
                typeof args.note !== 'string' || !args.note.trim() || args.note.length > 1600 ||
                Object.keys(args).length !== 1) return invalid;
            await opts.saveMemory(args.note.trim());
            memorySaved = true;
            return { success: true, text: '{"saved":true}' };
          }
          report(tool, args);
          if (tool === focusTool.name && opts.focusWindow && opts.isActing &&
              typeof args.windowId === 'string' && args.windowId && Object.keys(args).length === 1) {
            const result = await opts.focusWindow(args.windowId);
            return { success: result.verified, text: JSON.stringify(result) };
          }
          return invalid;
        }).catch(() => ({ success: false, text: '{"ok":false,"error":"Host action failed. Verify before retrying."}' }));
        calls.set(callId, call);
        lastCall = call;
        const result = await call;
        if (!result.success && tool !== memoryTool.name) opts.onOperatorFailure?.(
          /operation not permitted|permission denied|helper_socket_/i.test(result.text) ? 'permission_or_transport' : 'action_failed');
        emitStreamObj({ type: 'user', session_id: threadId, message: { role: 'user',
          content: [{ type: 'tool_result', tool_use_id: callId, content: result.text, is_error: !result.success }] } });
        return result;
      };

      const onServerMessage = (msg: Record<string, unknown>) => {
        const method = typeof msg.method === 'string' ? msg.method : '';
        const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;

        // Server-to-client RPCs carry BOTH `id` and `method` — always reply so turns can never deadlock!
        if ('id' in msg && method) {
          if (method === 'item/tool/call') {
            if (params.threadId !== threadId) return;
            bumpIdle();
            void handleHostTool(params).then(result => {
              if (settled) return;
              bumpIdle();
              this.sendRaw({ jsonrpc: '2.0', id: msg.id, result: {
                success: result.success, contentItems: [{ type: 'inputText', text: result.text }],
              } });
            }).catch(() => undefined);
            return;
          }
          if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
            if (params.threadId && params.threadId !== threadId) return;
            void handleApprovalRequest(msg.id, method, params).catch(() => {
              try {
                this.sendRaw({ jsonrpc: '2.0', id: msg.id, result: { decision: 'decline' } });
              } catch {
                // ignore
              }
            });
            return;
          }
          try {
            this.sendRaw({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: `Unsupported interactive client request in headless Steward turn: ${method}` },
            });
          } catch {
            // ignore
          }
          return;
        }

        if (params.threadId && params.threadId !== threadId) return;
        bumpIdle();

        if (method === 'turn/started') {
          const turnObj = (params.turn && typeof params.turn === 'object' ? params.turn : {}) as { id?: string };
          if (turnObj.id) {
            activeTurnId = turnObj.id;
            opts.onSteerReady?.((steerPrompt: string) => {
              if (settled || !activeTurnId) return false;
              if (opts.desktop?.submission) opts.desktop.submission.cancelled = true;
              void this.rpc(
                'turn/steer',
                {
                  threadId,
                  expectedTurnId: activeTurnId,
                  input: [{ type: 'text', text: steerPrompt, text_elements: [] }],
                },
                5000,
              ).catch(() => undefined);
              return true;
            });
          }
          return;
        }

        if (method === 'item/agentMessage/delta') {
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (delta) {
            streamedText += delta;
            emitStreamObj({
              type: 'stream_event',
              session_id: threadId,
              event: {
                type: 'content_block_delta',
                delta: { type: 'text_delta', text: delta },
              },
            });
          }
          return;
        }

        if (method === 'item/started') {
          const item = (params.item && typeof params.item === 'object' ? params.item : {}) as Record<string, unknown>;
          const itemType = String(item.type || '');
          const itemId = String(item.id || '');
          if (itemType === 'agentMessage') {
            streamedText = '';
          } else if (itemId && isToolItem(itemType)) {
            startedToolIds.add(itemId);
            emitStreamObj({
              type: 'assistant',
              session_id: threadId,
              message: { role: 'assistant', model: modelLabel, content: [translateToolUse(item)] },
            });
          }
          return;
        }

        if (method === 'item/completed') {
          const item = (params.item && typeof params.item === 'object' ? params.item : {}) as Record<string, unknown>;
          const itemType = String(item.type || '');
          const itemId = String(item.id || '');
          if (itemType === 'agentMessage' && typeof item.text === 'string') {
            lastCompletedText = item.text;
            streamedText = item.text;
            emitStreamObj({
              type: 'assistant',
              session_id: threadId,
              message: { role: 'assistant', model: modelLabel, content: [{ type: 'text', text: item.text }] },
            });
            return;
          }
          if (itemId && isToolItem(itemType)) {
            if (!startedToolIds.delete(itemId)) {
              emitStreamObj({
                type: 'assistant',
                session_id: threadId,
                message: { role: 'assistant', model: modelLabel, content: [translateToolUse(item)] },
              });
            }
            const output =
              itemType === 'commandExecution'
                ? String(item.aggregatedOutput ?? '')
                : itemType === 'fileChange'
                  ? ((item.changes as Array<{ kind?: string; path?: string }> | undefined) ?? [])
                      .map((c) => `${c.kind ?? 'update'} ${c.path ?? ''}`)
                      .join('\n')
                  : '';
            const exitCode = typeof item.exitCode === 'number' ? item.exitCode : 0;
            const operator = itemType === 'commandExecution' && /steward-os\.sh/.test(String(item.command));
            // A trailing head or other pipe can mask the actual command's exit status.
            const denied = operator && /operation not permitted|permission denied|helper_socket_/i.test(output);
            const failed = operator && /(?:^|\n)\s*\{\s*"ok"\s*:\s*false/.test(output);
            const isError = item.status === 'failed' || item.status === 'declined' || denied || failed ||
              (itemType === 'commandExecution' && exitCode !== 0);
            if (operator && isError) opts.onOperatorFailure?.(denied ? 'permission_or_transport' : 'action_failed');
            emitStreamObj({
              type: 'user',
              session_id: threadId,
              message: {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: itemId, content: output, is_error: isError }],
              },
            });
          }
          return;
        }

        if (method === 'error') {
          const errObj = (params.error && typeof params.error === 'object' ? params.error : {}) as { message?: string };
          if (errObj.message) {
            errorMessage = codexErrorText(errObj.message);
          }
          return;
        }

        if (method === 'turn/completed') {
          if (settled) return;
          settled = true;
          cleanup();
          const turnObj = (params.turn && typeof params.turn === 'object' ? params.turn : {}) as {
            status?: string;
            error?: { message?: string };
          };
          if (turnObj.status === 'failed' || (errorMessage && !lastCompletedText && !streamedText)) {
            const msgText = codexErrorText(turnObj.error?.message || errorMessage || 'Codex turn failed');
            emitStreamObj({
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              result: msgText,
              session_id: threadId,
            });
            reject(new Error(msgText));
            return;
          }
          const finalText = lastCompletedText || streamedText;
          emitStreamObj({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: finalText,
            session_id: threadId,
          });
          resolve({
            sessionId: threadId,
            model: modelLabel,
            stderr: this.stderrRing,
          });
        }
      };

      this.turnListeners.add(onServerMessage);
      bumpIdle();

      this.rpc(
        'turn/start',
        {
          threadId,
          cwd: opts.cwd,
          disabledPluginIds: this.disabledPluginIds,
          ...(speed.model ? { model: speed.model } : {}),
          effort: speed.effort,
          ...(useFastTier ? { serviceTier: 'fast' } : {}),
          approvalPolicy: 'untrusted',
          sandboxPolicy,
          input: inputItems,
        },
        10_000,
      )
        .then((res) => {
          const turnObj = (res && typeof res === 'object' ? (res as { turn?: { id?: string } }).turn : undefined);
          if (turnObj?.id && !activeTurnId) {
            activeTurnId = turnObj.id;
          }
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });
    } finally {
      this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
      if (!this.stopped && !this.standbyThread) {
        const replenishTimer = setTimeout(() => {
          void this.warmStandbyThread({
            binary: opts.binary,
            baseEnv: opts.guardEnv,
            staticSystemPrompt: opts.staticSystemPrompt,
            cwd: opts.cwd,
            isActing: opts.isActing,
            skipPermissions: opts.skipPermissions,
          }).catch(() => undefined);
        }, 60);
        replenishTimer.unref?.();
      }
    }
  }
}
