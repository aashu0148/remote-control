import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Camera,
  CheckCircle2,
  Eye,
  RefreshCw,
  Send,
  XCircle,
} from 'lucide-react';
import { api } from '../api';
import type { ChatMessage, StructuredOutput, WindowEntry } from '../types';
import { MarkdownView } from './MarkdownView';

interface Props {
  windowEntry: WindowEntry;
  messages: ChatMessage[];
  onBack: () => void;
  onOpenLiveView: (win: WindowEntry) => void;
  onClosed: () => void;
}

export const WindowDetail: React.FC<Props> = ({
  windowEntry,
  messages,
  onBack,
  onOpenLiveView,
  onClosed,
}) => {
  const [output, setOutput] = useState<StructuredOutput | null>(null);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [screenshotUrl, setScreenshotUrl] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const lastLoadAtRef = useRef<number>(0);

  const loadOutput = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastLoadAtRef.current < 1500) return;
    lastLoadAtRef.current = now;
    setLoading(true);
    setActionError(null);
    try {
      const res = await api.windowOutput(windowEntry.id);
      setOutput(res);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not read output');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadOutput(true);
  }, [windowEntry.id]);

  useEffect(() => {
    void loadOutput(false);
  }, [windowEntry.lastChangedAt, messages.length]);

  const handleRelay = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || sending) return;
    setSending(true);
    setActionError(null);
    try {
      await api.relayToWindow(windowEntry.id, draft.trim(), false);
      setDraft('');
      await loadOutput();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Relay failed');
    } finally {
      setSending(false);
    }
  };

  const handleScreenshot = async () => {
    setActionError(null);
    try {
      const shot = await api.screenshotWindow(windowEntry.id);
      setScreenshotUrl(shot.url);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Screenshot failed');
    }
  };

  const handleClose = async () => {
    if (!window.confirm(`Close ${windowEntry.app}?`)) return;
    try {
      await api.closeWindow(windowEntry.id);
      onClosed();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Close failed');
    }
  };

  return (
    <div className="flex flex-col h-[calc(100vh-52px)]">
      {/* Sub-header with View, Screenshot, Close buttons (M3) */}
      <div className="px-3 py-2 bg-[#0e1420] border-b border-slate-800 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="flex items-center gap-1.5 text-xs font-medium text-slate-300 hover:text-white min-w-0"
        >
          <ArrowLeft className="w-4 h-4 shrink-0" />
          <span className="truncate font-semibold text-white">{windowEntry.app}</span>
        </button>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => onOpenLiveView(windowEntry)}
            className="px-2.5 py-1.5 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs font-semibold flex items-center gap-1"
          >
            <Eye className="w-3.5 h-3.5" /> View
          </button>
          <button
            type="button"
            onClick={handleScreenshot}
            className="px-2 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs flex items-center gap-1"
            title="Screenshot"
          >
            <Camera className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void loadOutput(true)}
            className="px-2 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs"
            title="Refresh output"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={handleClose}
            className="px-2 py-1.5 rounded-lg bg-rose-500/15 border border-rose-500/30 text-rose-300 text-xs"
            title="Close app"
          >
            <XCircle className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Main scrollable structured output + relay timeline */}
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3">
        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
          <span className="truncate">{windowEntry.title}</span>
          <div className="flex items-center gap-1.5 shrink-0">
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                (output?.status ?? windowEntry.status) === 'waiting_for_input'
                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                  : (output?.status ?? windowEntry.status) === 'error'
                    ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                    : (output?.status ?? windowEntry.status) === 'working'
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                      : 'bg-slate-800 border-slate-700 text-slate-300'
              }`}
            >
              {(output?.status ?? windowEntry.status).replace(/_/g, ' ')}
            </span>
            {output && (
              <span className="px-1.5 py-0.5 rounded bg-slate-800/90 text-slate-300 uppercase tracking-wider text-[10px]">
                {output.source}
              </span>
            )}
          </div>
        </div>

        {actionError && (
          <div className="rounded-xl bg-rose-950/50 border border-rose-500/40 px-3 py-2 text-xs text-rose-200">
            {actionError}
          </div>
        )}

        {output?.waitingPrompt && (
          <div className="rounded-xl bg-amber-950/40 border border-amber-500/40 px-3 py-2 text-xs text-amber-200">
            <strong>Waiting for input:</strong> {output.waitingPrompt}
          </div>
        )}

        {output?.errorSummary && (
          <div className="rounded-xl bg-rose-950/40 border border-rose-500/40 px-3 py-2 text-xs text-rose-200">
            <strong>Error detected:</strong> {output.errorSummary}
          </div>
        )}

        <div className="rounded-2xl bg-[#111827] border border-slate-800 p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-2">
            Latest Output
          </div>
          {loading && !output ? (
            <p className="text-xs text-slate-400">Reading structured output…</p>
          ) : (
            <MarkdownView content={output?.markdown ?? '_No text captured yet._'} />
          )}
        </div>

        {screenshotUrl && (
          <div className="rounded-2xl bg-[#111827] border border-slate-800 p-2.5 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>Latest Screenshot</span>
              <button type="button" onClick={() => setScreenshotUrl(null)} className="text-slate-500">
                Hide
              </button>
            </div>
            <img src={screenshotUrl} alt="Window screenshot" className="w-full rounded-lg border border-slate-800" />
          </div>
        )}

        {messages.length > 0 && (
          <div className="space-y-2">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              Relay History
            </div>
            {messages.map((m) => (
              <div
                key={m.id}
                className={`rounded-xl px-3 py-2 text-xs ${
                  m.role === 'user'
                    ? 'bg-emerald-500/15 border border-emerald-500/30 text-emerald-100 ml-6'
                    : 'bg-slate-900 border border-slate-800 text-slate-200 mr-4'
                }`}
              >
                <div className="flex items-center gap-1.5">
                  {m.deliveryConfirmed && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
                  <MarkdownView content={m.markdown} />
                </div>
                {m.screenshotUrl && (
                  <img
                    src={m.screenshotUrl}
                    alt="Window screenshot"
                    className="mt-2 rounded border border-slate-700 w-full"
                  />
                )}
                {m.screenshots && (m.screenshots.beforeUrl || m.screenshots.afterUrl) && (
                  <div className="grid grid-cols-2 gap-1.5 mt-2">
                    {m.screenshots.beforeUrl && (
                      <div>
                        <div className="text-[10px] text-slate-400 mb-0.5">Before</div>
                        <img
                          src={m.screenshots.beforeUrl}
                          alt="Before action"
                          className="rounded border border-slate-700 w-full"
                        />
                      </div>
                    )}
                    {m.screenshots.afterUrl && (
                      <div>
                        <div className="text-[10px] text-slate-400 mb-0.5">After</div>
                        <img
                          src={m.screenshots.afterUrl}
                          alt="After action"
                          className="rounded border border-slate-700 w-full"
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Sticky per-window relay bar (J5, M3) */}
      <form
        onSubmit={handleRelay}
        className="safe-bottom px-3 py-2 bg-[#0e1420] border-t border-slate-800 flex items-center gap-2"
      >
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={`Tell ${windowEntry.app}…`}
          className="flex-1 rounded-xl bg-slate-950 border border-slate-700 px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
        />
        <button
          type="submit"
          disabled={sending || !draft.trim()}
          className="p-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-slate-950"
          aria-label="Send to window"
        >
          <Send className="w-4 h-4" />
        </button>
      </form>
    </div>
  );
};
