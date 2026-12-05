import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Brain,
  Camera,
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
  Sparkles,
  Square,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { ChatRunState, ChatTraceItem } from '../types';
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

function PhaseIcon({ phase, className }: { phase: ChatRunState['phase']; className?: string }) {
  switch (phase) {
    case 'thinking':
      return <Brain className={className} />;
    case 'tool':
      return <Terminal className={className} />;
    case 'responding':
      return <Sparkles className={className} />;
    case 'capturing':
      return <Camera className={className} />;
    case 'error':
      return <AlertTriangle className={className} />;
    default:
      return <Loader2 className={`${className ?? ''} animate-spin`} />;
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
      ? isRunning && item.detail.length > 220
        ? `…${item.detail.slice(-220).trimStart()}`
        : item.detail.slice(0, 220)
      : '';

  return (
    <button
      type="button"
      onClick={() => onInspect(item)}
      className={`w-full min-h-[44px] px-3 py-2.5 rounded-xl border text-left transition active:scale-[0.99] flex items-start gap-2.5 ${
        item.kind === 'thinking'
          ? 'bg-violet-50 border-violet-200 active:bg-violet-100/80 dark:bg-violet-500/[0.08] dark:border-violet-500/25 dark:active:bg-violet-500/15'
          : isErr
            ? 'bg-rose-50 border-rose-200 active:bg-rose-100/80 dark:bg-rose-500/[0.09] dark:border-rose-500/30 dark:active:bg-rose-500/15'
            : item.kind === 'tool'
              ? 'bg-white border-slate-200/90 active:bg-slate-100 dark:bg-[#161b24]/90 dark:border-white/[0.08] dark:active:bg-[#1e2532]'
              : 'bg-slate-50 border-slate-200/80 active:bg-slate-100 dark:bg-white/[0.03] dark:border-white/[0.06] dark:active:bg-white/[0.07]'
      }`}
    >
      {/* Leading Kind Icon */}
      <div
        className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${
          item.kind === 'thinking'
            ? 'bg-violet-100 text-violet-700 dark:bg-violet-500/15 dark:text-violet-300'
            : isErr
              ? 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300'
              : item.kind === 'tool'
                ? 'bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300'
                : item.kind === 'text'
                  ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-300'
                  : 'bg-slate-200/70 text-slate-600 dark:bg-white/[0.06] dark:text-slate-400'
        }`}
      >
        {item.kind === 'thinking' ? (
          <Brain className={`w-3.5 h-3.5 ${isRunning ? 'animate-pulse' : ''}`} />
        ) : item.kind === 'tool' ? (
          <ToolIcon toolName={item.toolName} className="w-3.5 h-3.5" />
        ) : item.kind === 'text' ? (
          <MessageSquareText className="w-3.5 h-3.5" />
        ) : item.kind === 'error' ? (
          <AlertTriangle className="w-3.5 h-3.5" />
        ) : (
          <Activity className="w-3.5 h-3.5" />
        )}
      </div>

      {/* Main Content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span
            className={`text-[13px] font-semibold leading-snug truncate ${
              item.kind === 'thinking'
                ? 'text-violet-900 dark:text-violet-200'
                : isErr
                  ? 'text-rose-800 dark:text-rose-200'
                  : 'text-slate-900 dark:text-slate-100'
            }`}
          >
            {item.title}
          </span>

          <div className="flex items-center gap-1.5 shrink-0">
            {dur !== undefined && (
              <span className="text-[12px] text-slate-500 dark:text-slate-400 tabular-nums">{formatDurationMs(dur)}</span>
            )}
            {isRunning ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600 dark:text-emerald-400" />
            ) : isErr ? (
              <XCircle className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400/80" />
            )}
          </div>
        </div>

        {item.kind === 'thinking' && thinkingTail && (
          <p className="mt-1 text-[12px] text-violet-900/80 dark:text-violet-200/80 leading-relaxed whitespace-pre-wrap break-words line-clamp-3">
            {thinkingTail}
            {isRunning && <span className="inline-block w-1.5 h-3 ml-1 bg-violet-500 dark:bg-violet-400 animate-pulse align-middle rounded-sm" />}
          </p>
        )}

        {item.kind === 'tool' && item.detail && (
          <div className="mt-1 font-mono text-[12px] text-slate-700 dark:text-slate-300/90 leading-snug truncate">
            {item.detail}
          </div>
        )}

        {item.kind === 'tool' && item.output && (
          <div
            className={`mt-1.5 px-2 py-1 rounded-lg font-mono text-[12px] leading-snug line-clamp-2 break-words ${
              isErr
                ? 'bg-rose-100/80 text-rose-900 border border-rose-300 dark:bg-rose-950/60 dark:text-rose-200 dark:border-rose-500/25'
                : 'bg-slate-100 text-slate-700 border border-slate-200 dark:bg-[#090c12] dark:text-slate-400 dark:border-white/[0.06]'
            }`}
          >
            {item.output}
          </div>
        )}

        {item.kind !== 'thinking' && item.kind !== 'tool' && item.detail && (
          <p className="mt-1 text-[12px] text-slate-600 dark:text-slate-400 leading-snug line-clamp-2 break-words">
            {item.detail}
          </p>
        )}
      </div>

      <ChevronRight className="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0 mt-1" />
    </button>
  );
}

interface LiveActivityCardProps {
  run: ChatRunState;
  onStop?: () => void;
  stopping?: boolean;
  onInspectItem: (item: ChatTraceItem) => void;
}

export const LiveActivityCard: React.FC<LiveActivityCardProps> = ({
  run,
  onStop,
  stopping,
  onInspectItem,
}) => {
  const [expanded, setExpanded] = useState(true);
  const [elapsedSec, setElapsedSec] = useState(() =>
    Math.max(0, Math.floor((Date.now() - new Date(run.startedAt).getTime()) / 1000)),
  );
  const feedRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const update = () => {
      const startMs = new Date(run.startedAt).getTime();
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [run.startedAt]);

  useEffect(() => {
    if (expanded && feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [run.trace.length, run.trace[run.trace.length - 1]?.detail?.length, expanded]);

  const toolCount = run.trace.filter((t) => t.kind === 'tool').length;
  const thinkCount = run.trace.filter((t) => t.kind === 'thinking').length;
  const metaParts: string[] = [];
  if (run.model) metaParts.push(shortModelName(run.model));
  if (thinkCount > 0) metaParts.push(thinkCount === 1 ? '1 thought' : `${thinkCount} thoughts`);
  if (toolCount > 0) metaParts.push(toolCount === 1 ? '1 tool' : `${toolCount} tools`);
  metaParts.push(elapsedSec < 60 ? `${elapsedSec}s` : `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s`);

  const accentBg =
    run.phase === 'thinking'
      ? 'bg-violet-100 border-violet-300 text-violet-700 dark:bg-violet-500/15 dark:border-violet-500/35 dark:text-violet-300'
      : run.phase === 'tool'
        ? 'bg-sky-100 border-sky-300 text-sky-700 dark:bg-sky-500/15 dark:border-sky-500/35 dark:text-sky-300'
        : 'bg-emerald-100 border-emerald-300 text-emerald-700 dark:bg-emerald-500/15 dark:border-emerald-500/35 dark:text-emerald-300';

  return (
    <div className="flex flex-col items-start">
      <div className="w-full max-w-[96%] rounded-2xl rounded-bl-md bg-white border border-slate-200/90 shadow-md dark:bg-[#0f131a] dark:border-white/[0.1] dark:shadow-lg overflow-hidden">
        {/* Header Bar */}
        <div className="flex items-center gap-2 px-3 py-2 bg-slate-50 border-b border-slate-200/80 dark:bg-[#121824] dark:border-white/[0.07]">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="flex-1 min-w-0 min-h-[44px] flex items-center gap-2.5 text-left active:opacity-80"
          >
            <div className={`w-9 h-9 rounded-xl border flex items-center justify-center shrink-0 ${accentBg}`}>
              <PhaseIcon phase={run.phase} className={`w-4 h-4 ${run.phase === 'thinking' ? 'animate-pulse' : ''}`} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-semibold text-slate-950 dark:text-white leading-snug line-clamp-1">
                {run.statusText || 'Claude is working…'}
              </div>
              <div className="text-[12px] text-slate-600 dark:text-slate-400 tabular-nums truncate mt-0.5">
                {metaParts.join(' · ')}
              </div>
            </div>
            {expanded ? (
              <ChevronDown className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
            ) : (
              <ChevronRight className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
            )}
          </button>

          {onStop && (
            <button
              type="button"
              onClick={onStop}
              disabled={stopping}
              aria-label="Stop Claude"
              className="h-11 px-3 rounded-xl bg-rose-50 border border-rose-300 active:bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:border-rose-500/35 dark:active:bg-rose-500/25 dark:text-rose-200 active:scale-95 text-[13px] font-semibold flex items-center gap-1.5 shrink-0 disabled:opacity-50"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>{stopping ? 'Stopping' : 'Stop'}</span>
            </button>
          )}
        </div>

        {/* Live Trace Timeline */}
        {expanded && run.trace.length > 0 && (
          <div
            ref={feedRef}
            className="px-3 py-2.5 space-y-2 max-h-[260px] scroll-y-touch bg-slate-50/70 dark:bg-[#0b0f16]/60"
          >
            {run.trace.map((item) => (
              <TraceRow key={item.id} item={item} onInspect={onInspectItem} />
            ))}
          </div>
        )}

        {/* Live Streaming Response Preview */}
        {run.streamingMarkdown.trim().length > 0 && (
          <div className="px-4 py-3 border-t border-slate-200/80 bg-white dark:border-white/[0.08] dark:bg-[#0f131a]">
            <MarkdownView content={run.streamingMarkdown} />
            <div className="mt-1.5 flex items-center gap-1.5 text-[12px] text-emerald-700 dark:text-emerald-400/90">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 animate-pulse" />
              <span>Streaming reply…</span>
            </div>
          </div>
        )}
      </div>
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

export const MessageTraceDrawer: React.FC<MessageTraceDrawerProps> = ({
  trace,
  steps,
  durationMs,
  model,
  onInspectItem,
}) => {
  const [expanded, setExpanded] = useState(false);

  const items: ChatTraceItem[] =
    trace && trace.length > 0
      ? trace
      : (steps ?? [])
          .filter((s) => s !== 'invoke-claude-cli')
          .map((s, idx) => ({
            id: `step_${idx}`,
            kind: s.startsWith('script:') || s.includes(':') ? ('tool' as const) : ('status' as const),
            title: s,
            status: 'done' as const,
            startedAt: new Date().toISOString(),
          }));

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
    <div className="mb-3 rounded-xl bg-slate-50 border border-slate-200/90 dark:bg-[#0a0d13] dark:border-white/[0.08] overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full min-h-[44px] px-3 py-2 flex items-center justify-between gap-2 text-left active:bg-slate-100 dark:active:bg-white/[0.04] transition"
      >
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex items-center -space-x-1 shrink-0">
            {thinkCount > 0 && (
              <span className="w-6 h-6 rounded-lg bg-violet-100 border border-violet-300 text-violet-700 dark:bg-violet-500/15 dark:border-violet-500/30 dark:text-violet-300 flex items-center justify-center">
                <Brain className="w-3.5 h-3.5" />
              </span>
            )}
            {toolCount > 0 && (
              <span className="w-6 h-6 rounded-lg bg-sky-100 border border-sky-300 text-sky-700 dark:bg-sky-500/15 dark:border-sky-500/30 dark:text-sky-300 flex items-center justify-center">
                <Terminal className="w-3.5 h-3.5" />
              </span>
            )}
            {thinkCount === 0 && toolCount === 0 && (
              <span className="w-6 h-6 rounded-lg bg-emerald-100 border border-emerald-300 text-emerald-700 dark:bg-emerald-500/12 dark:border-emerald-500/25 dark:text-emerald-300 flex items-center justify-center">
                <Activity className="w-3.5 h-3.5" />
              </span>
            )}
          </div>
          <span className="text-[13px] font-medium text-slate-700 dark:text-slate-300 truncate tabular-nums">
            {summaryParts.join(' · ')}
          </span>
          {errCount > 0 && (
            <span className="px-1.5 py-0.5 rounded-md bg-rose-100 border border-rose-300 text-rose-800 dark:bg-rose-500/15 dark:border-rose-500/30 dark:text-rose-300 text-[11px] font-semibold shrink-0">
              {errCount} err
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {model && (
            <span className="px-2 py-0.5 rounded-md bg-slate-200/80 text-slate-700 dark:bg-white/[0.05] dark:text-slate-400 text-[11px] font-medium">
              {shortModelName(model)}
            </span>
          )}
          {expanded ? (
            <ChevronDown className="w-4 h-4 text-slate-500 dark:text-slate-400" />
          ) : (
            <ChevronRight className="w-4 h-4 text-slate-500 dark:text-slate-400" />
          )}
        </div>
      </button>

      {expanded && (
        <div className="px-2.5 pb-2.5 pt-1 space-y-2 border-t border-slate-200/80 dark:border-white/[0.06]">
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
  const copyPayload = item
    ? [item.title, item.detail, item.output].filter(Boolean).join('\n\n')
    : '';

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
    subtitleParts.push(item.kind === 'thinking' ? 'Claude Thinking' : item.toolName || item.kind);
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
              <div className="text-[12px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-1.5">
                {item.kind === 'thinking'
                  ? 'Reasoning'
                  : item.kind === 'tool'
                    ? 'Input / Command'
                    : 'Details'}
              </div>
              <pre
                className={`p-3.5 rounded-2xl border text-[13px] leading-relaxed whitespace-pre-wrap break-words max-h-[42dvh] scroll-y-touch ${
                  item.kind === 'thinking'
                    ? 'bg-violet-50 border-violet-200 text-violet-950 dark:bg-violet-950/25 dark:border-violet-500/25 dark:text-violet-100 font-sans'
                    : 'bg-slate-100 border-slate-200 text-slate-900 dark:bg-[#06080c] dark:border-white/[0.09] dark:text-slate-200 font-mono'
                }`}
              >
                {item.detail}
              </pre>
            </div>
          )}

          {item.output && (
            <div>
              <div className="text-[12px] font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-1.5">
                {item.status === 'error' ? 'Error Output' : 'Tool Output'}
              </div>
              <pre
                className={`p-3.5 rounded-2xl border font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words max-h-[38dvh] scroll-y-touch ${
                  item.status === 'error'
                    ? 'bg-rose-50 border-rose-300 text-rose-900 dark:bg-rose-950/35 dark:border-rose-500/35 dark:text-rose-100'
                    : 'bg-slate-100 border-slate-200 text-slate-800 dark:bg-[#06080c] dark:border-white/[0.09] dark:text-slate-300'
                }`}
              >
                {item.output}
              </pre>
            </div>
          )}

          {!item.detail && !item.output && (
            <p className="text-[14px] text-slate-600 dark:text-slate-400">No extra details captured for this step.</p>
          )}

          {copyPayload && (
            <button
              type="button"
              onClick={handleCopy}
              className="w-full h-12 rounded-2xl bg-slate-100 border border-slate-200/90 active:bg-slate-200 text-slate-900 dark:bg-[#161b24] dark:border-white/[0.1] dark:active:bg-[#1e2532] dark:text-slate-100 font-semibold text-[15px] flex items-center justify-center gap-2 transition"
            >
              {copied ? (
                <>
                  <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span className="text-emerald-700 dark:text-emerald-300">Copied to Clipboard</span>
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
