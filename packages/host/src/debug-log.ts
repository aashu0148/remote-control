import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ControlState, WindowEntry } from '@steward/shared';
import type { StewardPaths } from './config.js';

export interface TraceToolEvent {
  timestamp: string;
  kind: 'thinking' | 'tool_use' | 'tool_result' | 'assistant_text' | 'system';
  name?: string;
  inputSummary?: string;
  outputSummary?: string;
  isError?: boolean;
}

export interface RequestTraceRecord {
  traceId: string;
  timestamp: string;
  channel: string;
  request: string;
  controlState: ControlState;
  effectiveActing: boolean;
  windowsCount: number;
  windowsSnapshot: Array<{
    id: string;
    app: string;
    title: string;
    onCurrentSpace?: boolean;
    projectPath?: string;
    gitBranch?: string;
  }>;
  memoryMatchesCount: number;
  claudeModel?: string;
  attempt?: number;
  toolEvents: TraceToolEvent[];
  stderr?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs: number;
  outcome: 'ok' | 'error' | 'blocked' | 'timeout';
  error?: string;
  responsePreview?: string;
}

/**
 * Incremental parser for Claude CLI `--output-format stream-json --verbose` stdout chunks.
 * Captures every tool call and tool result in real time so that even if a request times out
 * or crashes mid-flight, the exact command that stalled is preserved in `traces.jsonl`.
 */
export class StreamJsonTraceCollector {
  private buf = '';
  public readonly events: TraceToolEvent[] = [];

  public push(chunk: string): void {
    this.buf += chunk;
    const lines = this.buf.split('\n');
    this.buf = lines.pop() ?? '';
    for (const line of lines) {
      this.consumeLine(line);
    }
  }

  public flush(): void {
    if (this.buf.trim()) {
      this.consumeLine(this.buf);
      this.buf = '';
    }
  }

  private consumeLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const obj = JSON.parse(trimmed) as {
        type?: string;
        message?: {
          content?: Array<{
            type?: string;
            text?: string;
            thinking?: string;
            name?: string;
            input?: Record<string, unknown>;
            content?: unknown;
            is_error?: boolean;
          }>;
        };
      };
      const ts = new Date().toISOString();
      if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
        for (const block of obj.message.content) {
          if (block.type === 'thinking' && block.thinking) {
            this.events.push({
              timestamp: ts,
              kind: 'thinking',
              outputSummary: block.thinking.slice(0, 800),
            });
          } else if (block.type === 'tool_use' && block.name) {
            const rawInput =
              typeof block.input?.command === 'string'
                ? block.input.command
                : JSON.stringify(block.input ?? {});
            this.events.push({
              timestamp: ts,
              kind: 'tool_use',
              name: block.name,
              inputSummary: rawInput.slice(0, 600),
            });
          } else if (block.type === 'text' && block.text) {
            this.events.push({
              timestamp: ts,
              kind: 'assistant_text',
              outputSummary: block.text.slice(0, 400),
            });
          }
        }
      } else if (obj.type === 'user' && Array.isArray(obj.message?.content)) {
        for (const block of obj.message.content) {
          if (block.type === 'tool_result') {
            const rawOut =
              typeof block.content === 'string'
                ? block.content
                : JSON.stringify(block.content ?? '');
            this.events.push({
              timestamp: ts,
              kind: 'tool_result',
              outputSummary: rawOut.slice(0, 500),
              isError: Boolean(block.is_error),
            });
          }
        }
      }
      // Cap in-memory event array per request
      if (this.events.length > 80) {
        this.events.splice(0, this.events.length - 80);
      }
    } catch {
      // Ignore non-JSON lines
    }
  }
}

const MAX_TRACES_FILE_BYTES = 5 * 1024 * 1024;
const KEEP_RECENT_TRACES = 180;

/**
 * Persists structured request & system debugging traces in `$STEWARD_HOME/logs/traces.jsonl`
 * so any timeout, missed window, or tool failure can be pinpointed immediately.
 */
export class DebugTraceLogger {
  private readonly paths: StewardPaths;

  constructor(paths: StewardPaths) {
    this.paths = paths;
  }

  public newTraceId(): string {
    return `trc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  }

  public summarizeWindows(windows: WindowEntry[]): RequestTraceRecord['windowsSnapshot'] {
    return windows.slice(0, 25).map((w) => ({
      id: w.id,
      app: w.app,
      title: w.title.slice(0, 100),
      onCurrentSpace: w.onCurrentSpace,
      projectPath: w.projectPath,
      gitBranch: w.gitBranch,
    }));
  }

  public async record(trace: RequestTraceRecord): Promise<void> {
    try {
      await fs.mkdir(this.paths.logsDir, { recursive: true });
      const sanitized: RequestTraceRecord = {
        ...trace,
        stderr: trace.stderr ? trace.stderr.slice(-12_000) : undefined,
        responsePreview: trace.responsePreview ? trace.responsePreview.slice(0, 800) : undefined,
      };
      await fs.appendFile(this.paths.tracesLogPath, JSON.stringify(sanitized) + '\n', 'utf8');
      await this.rotateIfNeeded();
    } catch {
      // Never crash request flow on debug log I/O failure
    }
  }

  public async readRecent(limit = 30): Promise<RequestTraceRecord[]> {
    try {
      const raw = await fs.readFile(this.paths.tracesLogPath, 'utf8');
      const lines = raw.trim().split('\n').filter(Boolean);
      const parsed: RequestTraceRecord[] = [];
      for (const line of lines.slice(-Math.max(1, Math.min(200, limit)))) {
        try {
          parsed.push(JSON.parse(line) as RequestTraceRecord);
        } catch {
          // skip malformed line
        }
      }
      return parsed.reverse();
    } catch {
      return [];
    }
  }

  private async rotateIfNeeded(): Promise<void> {
    try {
      const st = await fs.stat(this.paths.tracesLogPath);
      if (st.size <= MAX_TRACES_FILE_BYTES) return;
      const raw = await fs.readFile(this.paths.tracesLogPath, 'utf8');
      const lines = raw.trim().split('\n').filter(Boolean);
      const trimmed = lines.slice(-KEEP_RECENT_TRACES).join('\n') + '\n';
      const tmp = path.join(this.paths.logsDir, `traces.tmp.${Date.now()}`);
      await fs.writeFile(tmp, trimmed, 'utf8');
      await fs.rename(tmp, this.paths.tracesLogPath);
    } catch {
      // ignore rotation errors
    }
  }
}

export interface TraceSpeedStats {
  count: number;
  okCount: number;
  meanDurationMs: number;
  medianDurationMs: number;
  p90DurationMs: number;
  meanToolCalls: number;
  medianToolCalls: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (p === 0.5) {
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

export function summarizeTraceSpeed(
  traces: Array<Pick<RequestTraceRecord, 'durationMs' | 'outcome' | 'toolEvents'>>,
  options: { onlyOk?: boolean } = {},
): TraceSpeedStats {
  const filtered = options.onlyOk ? traces.filter((t) => t.outcome === 'ok') : traces;
  const okCount = traces.filter((t) => t.outcome === 'ok').length;
  if (filtered.length === 0) {
    return {
      count: 0,
      okCount,
      meanDurationMs: 0,
      medianDurationMs: 0,
      p90DurationMs: 0,
      meanToolCalls: 0,
      medianToolCalls: 0,
    };
  }
  const durations = filtered
    .map((t) => t.durationMs)
    .filter((d) => Number.isFinite(d) && d >= 0)
    .sort((a, b) => a - b);
  const toolCounts = filtered
    .map((t) => (t.toolEvents ?? []).filter((e) => e.kind === 'tool_use').length)
    .sort((a, b) => a - b);

  const mean = (arr: number[]) => (arr.length ? arr.reduce((sum, n) => sum + n, 0) / arr.length : 0);

  return {
    count: filtered.length,
    okCount,
    meanDurationMs: Math.round(mean(durations)),
    medianDurationMs: Math.round(percentile(durations, 0.5)),
    p90DurationMs: Math.round(percentile(durations, 0.9)),
    meanToolCalls: Number(mean(toolCounts).toFixed(2)),
    medianToolCalls: Number(percentile(toolCounts, 0.5).toFixed(2)),
  };
}
