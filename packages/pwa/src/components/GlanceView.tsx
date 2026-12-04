import React, { useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Camera,
  Check,
  ChevronRight,
  FolderPlus,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import { api, relativeTime } from '../api';
import type { ConfirmationRequest, WindowEntry } from '../types';

interface Props {
  windows: WindowEntry[];
  confirmations: ConfirmationRequest[];
  onSelectWindow: (win: WindowEntry) => void;
  onRefresh: () => void;
  refreshing: boolean;
  onResolveConfirmation: (id: string, approve: boolean) => void;
}

function statusPill(status: WindowEntry['status']) {
  switch (status) {
    case 'waiting_for_input':
      return {
        dot: 'bg-amber-400 animate-pulse',
        badge: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
        label: 'Waiting',
      };
    case 'error':
      return {
        dot: 'bg-rose-500',
        badge: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
        label: 'Error',
      };
    case 'working':
      return {
        dot: 'bg-emerald-400 animate-pulse',
        badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
        label: 'Working',
      };
    default:
      return {
        dot: 'bg-slate-500',
        badge: 'bg-slate-800 text-slate-400 border-slate-700',
        label: 'Idle',
      };
  }
}

export const GlanceView: React.FC<Props> = ({
  windows,
  confirmations,
  onSelectWindow,
  onRefresh,
  refreshing,
  onResolveConfirmation,
}) => {
  const [showOpenModal, setShowOpenModal] = useState(false);
  const [appName, setAppName] = useState('Antigravity');
  const [folderPath, setFolderPath] = useState('');
  const [openError, setOpenError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [fullShotUrl, setFullShotUrl] = useState<string | null>(null);

  const handleFullScreenshot = async () => {
    const shot = await api.screenshotWindow('fullscreen').catch(() => null);
    if (shot?.url) setFullShotUrl(shot.url);
  };

  const pendingConfirmations = confirmations.filter((c) => c.status === 'pending');

  const handleOpenApp = async (e: React.FormEvent) => {
    e.preventDefault();
    setOpening(true);
    setOpenError(null);
    try {
      await api.openApp(appName, folderPath || undefined);
      setShowOpenModal(false);
      setFolderPath('');
      onRefresh();
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : 'Failed to open app');
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="px-3 py-2.5 space-y-2.5 pb-20">
      {pendingConfirmations.length > 0 && (
        <div className="space-y-2">
          {pendingConfirmations.map((c) => (
            <div
              key={c.id}
              className="rounded-xl bg-amber-950/50 border border-amber-500/40 p-3 space-y-2"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-semibold text-amber-200">{c.title}</div>
                  <div className="text-[11px] text-slate-300 mt-0.5 break-words">{c.commandOrTarget}</div>
                  <div className="text-[11px] text-amber-300/90 mt-1">{c.riskReasons.join(' · ')}</div>
                </div>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => onResolveConfirmation(c.id, true)}
                  className="flex-1 py-1.5 rounded-lg bg-emerald-500 text-slate-950 font-semibold text-xs flex items-center justify-center gap-1"
                >
                  <Check className="w-3.5 h-3.5" /> Approve
                </button>
                <button
                  type="button"
                  onClick={() => onResolveConfirmation(c.id, false)}
                  className="flex-1 py-1.5 rounded-lg bg-slate-800 text-slate-200 font-semibold text-xs flex items-center justify-center gap-1"
                >
                  <X className="w-3.5 h-3.5" /> Deny
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          Glance · {windows.length} {windows.length === 1 ? 'Window' : 'Windows'}
        </h2>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleFullScreenshot()}
            className="p-1.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 text-slate-300"
            aria-label="Full screen screenshot"
            title="Full screen screenshot"
          >
            <Camera className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setShowOpenModal(true)}
            className="px-2.5 py-1 rounded-lg bg-slate-800/90 hover:bg-slate-700 text-slate-200 text-xs font-medium flex items-center gap-1"
          >
            <FolderPlus className="w-3.5 h-3.5 text-emerald-400" />
            Open
          </button>
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            className="p-1.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 text-slate-300"
            aria-label="Refresh windows"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {fullShotUrl && (
        <div className="rounded-xl bg-[#111827] border border-slate-700 p-2 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span>Full Desktop Screenshot</span>
            <button type="button" onClick={() => setFullShotUrl(null)} className="text-slate-400 hover:text-white">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <img src={fullShotUrl} alt="Full desktop" className="w-full rounded-lg border border-slate-800" />
        </div>
      )}

      {/* Compact mobile cards designed so up to 8 windows fit cleanly on one phone screen */}
      {windows.length === 0 ? (
        <div className="rounded-xl bg-[#111827] border border-slate-800 p-6 text-center text-xs text-slate-400">
          No open desktop windows detected yet. Tap Refresh or Open an app.
        </div>
      ) : (
        <div className="space-y-1.5">
          {windows.map((win) => {
            const st = statusPill(win.status);
            return (
              <button
                key={win.id}
                type="button"
                onClick={() => onSelectWindow(win)}
                className={`w-full text-left rounded-xl px-3 py-2 border transition active:scale-[0.99] flex items-center gap-2.5 ${
                  win.needsAttention
                    ? 'bg-amber-950/20 border-amber-500/40'
                    : 'bg-[#111827] border-slate-800/90 hover:border-slate-700'
                }`}
              >
                <div className="h-8 w-8 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-center shrink-0">
                  {win.agentKind === 'terminal' ? (
                    <Terminal className="w-4 h-4 text-sky-400" />
                  ) : (
                    <Bot className={`w-4 h-4 ${win.isAgentApp ? 'text-emerald-400' : 'text-slate-400'}`} />
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs font-semibold text-white truncate">{win.app}</span>
                      <span className="text-[11px] text-slate-500 truncate">· {win.title}</span>
                    </div>
                    <span className="text-[10px] text-slate-500 shrink-0 tabular-nums">
                      {relativeTime(win.lastChangedAt)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 mt-0.5">
                    <p className="text-[11px] text-slate-400 truncate">{win.oneLineStatus}</p>
                    <span
                      className={`shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium border ${st.badge}`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${st.dot}`} />
                      {st.label}
                    </span>
                  </div>
                </div>

                <ChevronRight className="w-4 h-4 text-slate-600 shrink-0" />
              </button>
            );
          })}
        </div>
      )}

      {showOpenModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-3">
          <form
            onSubmit={handleOpenApp}
            className="w-full max-w-sm rounded-2xl bg-[#111827] border border-slate-700 p-4 space-y-3"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">Open App or Project</h3>
              <button type="button" onClick={() => setShowOpenModal(false)} className="text-slate-400">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">App Name</label>
              <input
                type="text"
                value={appName}
                onChange={(e) => setAppName(e.target.value)}
                placeholder="Antigravity, Cursor, Terminal..."
                className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-white"
                required
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Folder (optional)</label>
              <input
                type="text"
                value={folderPath}
                onChange={(e) => setFolderPath(e.target.value)}
                placeholder="~/code/invoicer"
                className="w-full rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-white"
              />
            </div>
            {openError && <p className="text-xs text-rose-400">{openError}</p>}
            <button
              type="submit"
              disabled={opening}
              className="w-full py-2.5 rounded-xl bg-emerald-500 text-slate-950 font-semibold text-sm disabled:opacity-50"
            >
              {opening ? 'Opening…' : 'Open on Host'}
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
