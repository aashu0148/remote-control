import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  FileText,
  Globe,
  Loader2,
  MessageSquareText,
  Search,
  Square,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { ChatMessage, ChatRunState, ChatTraceItem } from '../types';
import { BottomSheet } from './BottomSheet';
import { MarkdownView } from './MarkdownView';

export function formatDurationMs(ms?: number): string {
  if (ms === undefined || ms === null || Number.isNaN(ms)) return '';
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(totalSec < 10 ? 1 : 0)}s`;
  const m = Math.floor(totalSec / 60);
  const s = Math.round(totalSec % 60);
  return `${m}m ${s}s`;
}

function itemDurationMs(item: ChatTraceItem): number | undefined {
  if (!item.startedAt || !item.finishedAt) return undefined;
  const diff = new Date(item.finishedAt).getTime() - new Date(item.startedAt).getTime();
  return diff >= 0 ? diff : undefined;
}

function shortModelName(model?: string): string {
  if (!model) return '';
  return model.replace(/^claude-/, '').replace(/-\d{8}$/, '');
}

function ToolIcon({ toolName, className }: { toolName?: string; className?: string }) {
  switch (toolName) {
    case 'Bash':
      return <Terminal className={className} />;
    case 'Read':
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
      return <FileText className={className} />;
    case 'Grep':
    case 'Glob':
      return <Search className={className} />;
    case 'WebSearch':
    case 'WebFetch':
      return <Globe className={className} />;
    case 'Agent':
    case 'Task':
      return <Cpu className={className} />;
    default:
      return <Wrench className={className} />;
  }
}

function TraceRow({
  item,
  onInspect,
}: {
  item: ChatTraceItem;
  onInspect: (item: ChatTraceItem) => void;
}) {
  const dur = itemDurationMs(item);
  const isRunning = item.status === 'running';
  const isErr = item.status === 'error';

  const thinkingTail =
    item.kind === 'thinking' && item.detail
      ? isRunning && item.detail.length > 180
        ? `…${item.detail.slice(-180).trimStart()}`
        : item.detail.slice(0, 180)
      : '';

  return (
    <button
      type="button"
      onClick={() => onInspect(item)}
      className="w-full min-h-[46px] px-3.5 py-2.5 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b] flex items-start gap-2.5 transition"
    >
      <div className="w-6 h-6 rounded-lg bg-[#f5f6f8] dark:bg-[#181c26] text-slate-500 dark:text-[#9ba3b4] flex items-center justify-center shrink-0 mt-0.5">
        {item.kind === 'thinking' ? (
          <Brain className={`w-3.5 h-3.5 ${isRunning ? 'animate-pulse text-emerald-500' : ''}`} />
        ) : item.kind === 'tool' ? (
          <ToolIcon toolName={item.toolName} className="w-3.5 h-3.5" />
        ) : item.kind === 'text' ? (
          <MessageSquareText className="w-3.5 h-3.5" />
        ) : item.kind === 'error' ? (
          <AlertTriangle className="w-3.5 h-3.5 text-rose-500" />
        ) : (
          <Activity className="w-3.5 h-3.5" />
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span
            className={`text-[13.5px] font-medium leading-snug truncate ${
              isErr ? 'text-rose-700 dark:text-rose-300' : 'text-slate-900 dark:text-[#f4f6fa]'
            }`}
          >
            {item.title}
          </span>

          <div className="flex items-center gap-1.5 shrink-0">
            {dur !== undefined && (
              <span className="text-[12px] text-slate-400 dark:text-[#687182] tabular-nums">
                {formatDurationMs(dur)}
              </span>
            )}
            {isRunning ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-500" />
            ) : isErr ? (
              <XCircle className="w-3.5 h-3.5 text-rose-500" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            )}
          </div>
        </div>

        {item.kind === 'thinking' && thinkingTail && (
          <p className="mt-1 text-[12px] text-slate-500 dark:text-[#9ba3b4] leading-snug line-clamp-2 break-words">
            {thinkingTail}
          </p>
        )}

        {item.kind === 'tool' && item.detail && (
          <div className="mt-0.5 font-mono text-[11.5px] text-slate-500 dark:text-[#9ba3b4] truncate">
            {item.detail}
          </div>
        )}

        {item.kind === 'tool' && item.output && (
          <div
            className={`mt-1 font-mono text-[11.5px] leading-snug line-clamp-1 break-words ${
              isErr ? 'text-rose-700 dark:text-rose-300' : 'text-slate-500 dark:text-[#687182]'
            }`}
          >
            {item.output}
          </div>
        )}

        {item.kind !== 'thinking' && item.kind !== 'tool' && item.detail && (
          <p className="mt-0.5 text-[12px] text-slate-500 dark:text-[#9ba3b4] leading-snug line-clamp-2 break-words">
            {item.detail}
          </p>
        )}
      </div>

      <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0 mt-1" />
    </button>
  );
}

interface LiveActivityCardProps {
  detailsOnly?: boolean;
  run: ChatRunState;
  onStop?: () => void;
  stopping?: boolean;
  onInspectItem: (item: ChatTraceItem) => void;
}

export const LiveActivityCard: React.FC<LiveActivityCardProps> = ({
  run,
  detailsOnly = false,
  onStop,
  stopping,
  onInspectItem,
}) => {
  // Collapsed by default so the streaming answer stays visible without a wall of tool rows
  const [expanded, setExpanded] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, Math.floor((Date.now() - new Date(run.startedAt).getTime()) / 1000)),
  );
  const [quietSec, setQuietSec] = useState(0);
  const feedRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const update = () => {
      const nowMs = Date.now();
      const startMs = new Date(run.startedAt).getTime();
      setElapsedSec(Math.max(0, Math.floor((nowMs - startMs) / 1000)));
      const lastActMs = run.lastActivityAt ? new Date(run.lastActivityAt).getTime() : startMs;
      setQuietSec(Math.max(0, Math.floor((nowMs - lastActMs) / 1000)));
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [run.startedAt, run.lastActivityAt]);

  useEffect(() => {
    if (expanded && feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [run.trace.length, run.trace[run.trace.length - 1]?.detail?.length, expanded]);

  const elapsedText =
    elapsedSec < 60 ? `${elapsedSec}s` : `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s`;
  const toolCount = run.trace.filter((t) => t.kind === 'tool').length;
  const metaSummary =
    toolCount > 0 ? `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'} · ${elapsedText}` : elapsedText;
  const isQuietLong = quietSec >= 35;
  if (detailsOnly && !run.trace.length && !run.streamingMarkdown.trim() && !isQuietLong) return null;

  return (
    <div className="space-y-2.5">
      {(!detailsOnly || run.trace.length > 0) && (
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="min-h-[44px] max-w-full px-3.5 py-2 rounded-full bg-white border border-emerald-500/30 active:bg-slate-50 dark:bg-[#12151c] dark:border-emerald-500/30 dark:active:bg-[#181c26] flex items-center gap-2 text-left transition min-w-0"
          >
            <span className="w-2 h-2 rounded-full bg-emerald-500 live-pulse-dot shrink-0" />
            <span className="text-[13px] font-medium text-slate-900 dark:text-[#f4f6fa] truncate">
              {detailsOnly ? 'Activity' : run.statusText || 'Steward is working…'}
            </span>
            <span className="text-[12px] text-slate-400 dark:text-[#687182] tabular-nums shrink-0">
              {metaSummary}
            </span>
            {expanded ? (
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            )}
          </button>

          {onStop && (
            <button
              type="button"
              onClick={onStop}
              disabled={stopping}
              aria-label="Stop Steward"
              className="min-h-[44px] px-3.5 rounded-full bg-rose-50 active:bg-rose-100 text-rose-700 dark:bg-rose-500/12 dark:active:bg-rose-500/20 dark:text-rose-300 text-[13px] font-semibold flex items-center gap-1.5 shrink-0 disabled:opacity-50 transition active:scale-95"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>{stopping ? 'Stopping' : 'Stop'}</span>
            </button>
          )}
        </div>
      )}

      {isQuietLong && (
        <div className="px-1 text-[12px] text-slate-500 dark:text-[#9ba3b4]">
          Still working on the current step…
        </div>
      )}

      {/* Expandable Live Steps Drawer */}
      {expanded && run.trace.length > 0 && (
        <div
          ref={feedRef}
          className="rounded-2xl bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] max-h-[240px] scroll-y-touch overflow-hidden"
        >
          {run.trace.map((item) => (
            <TraceRow key={item.id} item={item} onInspect={onInspectItem} />
          ))}
        </div>
      )}

      {/* Immediate Open Streaming Reply directly on canvas */}
      {run.streamingMarkdown.trim().length > 0 && (
        <div className="px-0.5 pt-1">
          <MarkdownView content={run.streamingMarkdown} />
        </div>
      )}
    </div>
  );
};

interface MessageTraceDrawerProps {
  trace?: ChatTraceItem[];
  steps?: string[];
  durationMs?: number;
  model?: string;
  onInspectItem: (item: ChatTraceItem) => void;
}

export function resolveMessageTraceItems(trace?: ChatTraceItem[], steps?: string[]): ChatTraceItem[] {
  if (trace && trace.length > 0) return trace;
  return (steps ?? [])
    .filter((s) => s !== 'invoke-claude-cli')
    .map((s, idx) => ({
      id: `step_${idx}`,
      kind: s.startsWith('script:') || s.includes(':') ? ('tool' as const) : ('status' as const),
      title: s,
      status: 'done' as const,
      startedAt: new Date(0).toISOString(),
    }));
}

export function findTraceItemInChannel(
  messages: ChatMessage[],
  activeRun: ChatRunState | null,
  traceId: string,
  traceMsgId?: string,
): ChatTraceItem | null {
  if (activeRun && (!traceMsgId || traceMsgId === 'live')) {
    const inRun = activeRun.trace.find((t) => t.id === traceId);
    if (inRun) return inRun;
  }
  if (traceMsgId && traceMsgId !== 'live') {
    const msg = messages.find((m) => m.id === traceMsgId);
    if (msg) {
      const items = resolveMessageTraceItems(msg.trace, msg.steps);
      return items.find((t) => t.id === traceId) ?? null;
    }
    return null;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const items = resolveMessageTraceItems(messages[i].trace, messages[i].steps);
    const found = items.find((t) => t.id === traceId);
    if (found) return found;
  }
  return null;
}

export const MessageTraceDrawer: React.FC<MessageTraceDrawerProps> = ({
  trace,
  steps,
  durationMs,
  model,
  onInspectItem,
}) => {
  const [expanded, setExpanded] = useState(false);

  const items: ChatTraceItem[] = resolveMessageTraceItems(trace, steps);

  if (items.length === 0) return null;

  const toolCount = items.filter((t) => t.kind === 'tool').length;
  const thinkCount = items.filter((t) => t.kind === 'thinking').length;
  const errCount = items.filter((t) => t.status === 'error' || t.kind === 'error').length;

  const summaryParts: string[] = [];
  if (thinkCount > 0) summaryParts.push(thinkCount === 1 ? 'Thought' : `${thinkCount} thoughts`);
  if (toolCount > 0) summaryParts.push(toolCount === 1 ? '1 tool' : `${toolCount} tools`);
  if (summaryParts.length === 0) summaryParts.push(items.length === 1 ? '1 step' : `${items.length} steps`);
  if (durationMs !== undefined) summaryParts.push(formatDurationMs(durationMs));

  return (
    <div className="mb-2 space-y-2">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-xl pr-2 text-left active:bg-slate-900/5 dark:active:bg-white/5"
      >
        {errCount > 0 ? (
          <AlertTriangle className="w-3.5 h-3.5 text-rose-500 shrink-0" />
        ) : (
          <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
        )}
        <span className="text-[12.5px] font-medium text-slate-600 dark:text-[#9ba3b4] truncate tabular-nums">
          {summaryParts.join(' · ')}
        </span>
        {model && (
          <span className="max-w-1/2 truncate text-xs text-slate-500 dark:text-slate-400">
            · {shortModelName(model)}
          </span>
        )}
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
        )}
      </button>

      {expanded && (
        <div className="rounded-2xl bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
          {items.map((item) => (
            <TraceRow key={item.id} item={item} onInspect={onInspectItem} />
          ))}
        </div>
      )}
    </div>
  );
};

interface TraceDetailSheetProps {
  item: ChatTraceItem | null;
  onClose: () => void;
}

export const TraceDetailSheet: React.FC<TraceDetailSheetProps> = ({ item, onClose }) => {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [item?.id]);

  const dur = item ? itemDurationMs(item) : undefined;
  const copyPayload = item ? [item.title, item.detail, item.output].filter(Boolean).join('\n\n') : '';

  const handleCopy = () => {
    if (!copyPayload) return;
    navigator.clipboard
      ?.writeText(copyPayload)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => undefined);
  };

  const subtitleParts: string[] = [];
  if (item) {
    subtitleParts.push(item.kind === 'thinking' ? 'Thinking' : item.toolName || item.kind);
    subtitleParts.push(item.status === 'running' ? 'Running' : item.status === 'error' ? 'Failed' : 'Completed');
    if (dur !== undefined) subtitleParts.push(formatDurationMs(dur));
  }

  return (
    <BottomSheet
      open={Boolean(item)}
      onClose={onClose}
      title={item?.title ?? 'Activity Detail'}
      subtitle={subtitleParts.join(' · ')}
    >
      {item && (
        <div className="space-y-4">
          {item.detail && (
            <div>
              <div className="text-[12.5px] font-semibold text-slate-500 dark:text-[#9ba3b4] mb-1.5">
                {item.kind === 'thinking'
                  ? 'Reasoning'
                  : item.kind === 'tool'
                    ? 'Input / Command'
                    : 'Details'}
              </div>
              <pre
                className={`p-3.5 rounded-2xl bg-[#f5f6f8] border border-slate-200/80 text-slate-900 dark:bg-[#090b0f] dark:border-white/[0.08] dark:text-slate-200 text-[13px] leading-relaxed whitespace-pre-wrap break-words max-h-[42dvh] scroll-y-touch ${
                  item.kind === 'thinking' ? 'font-sans' : 'font-mono'
                }`}
              >
                {item.detail}
              </pre>
            </div>
          )}

          {item.output && (
            <div>
              <div className="text-[12.5px] font-semibold text-slate-500 dark:text-[#9ba3b4] mb-1.5">
                {item.status === 'error' ? 'Error Output' : 'Tool Output'}
              </div>
              <pre
                className={`p-3.5 rounded-2xl border font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words max-h-[38dvh] scroll-y-touch ${
                  item.status === 'error'
                    ? 'bg-rose-50 border-rose-200 text-rose-900 dark:bg-rose-500/12 dark:border-rose-500/30 dark:text-rose-200'
                    : 'bg-[#f5f6f8] border-slate-200/80 text-slate-800 dark:bg-[#090b0f] dark:border-white/[0.08] dark:text-slate-300'
                }`}
              >
                {item.output}
              </pre>
            </div>
          )}

          {!item.detail && !item.output && (
            <p className="text-[14px] text-slate-500 dark:text-[#9ba3b4]">No extra details captured for this step.</p>
          )}

          {copyPayload && (
            <button
              type="button"
              onClick={handleCopy}
              className="w-full h-12 rounded-2xl bg-[#f5f6f8] active:bg-slate-200 text-slate-900 dark:bg-[#181c26] dark:active:bg-[#222836] dark:text-[#f4f6fa] font-semibold text-[14.5px] flex items-center justify-center gap-2 transition"
            >
              {copied ? (
                <>
                  <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span className="text-emerald-700 dark:text-emerald-400">Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4" />
                  <span>Copy Details</span>
                </>
              )}
            </button>
          )}
        </div>
      )}
    </BottomSheet>
  );
};
