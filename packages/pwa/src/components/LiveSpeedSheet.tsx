import React from 'react';
import {
  Brain,
  Check,
  Eye,
  Mic,
  MousePointerClick,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import type { ActionSpeedMode, LiveConfig, ModelSpeedMode } from '../types';
import { BottomSheet } from './BottomSheet';
import { unlockHandsFreeAudioGesture } from './HandsFreeVoiceDock';

interface LiveSpeedSheetProps {
  open: boolean;
  onClose: () => void;
  liveConfig: LiveConfig;
  onUpdateLiveConfig: (patch: Partial<LiveConfig>) => void;
  onResetSession?: () => void;
  onCompactSession?: () => void;
  busy?: boolean;
}

const MODEL_SPEED_OPTIONS: Array<{
  id: ModelSpeedMode;
  label: string;
  hint: string;
}> = [
  { id: 'fast', label: 'Fast', hint: 'Instant UI actions' },
  { id: 'balanced', label: 'Balanced', hint: 'Auto-routes depth' },
  { id: 'deep', label: 'Deep', hint: 'Full Opus reasoning' },
];

const ACTION_SPEED_OPTIONS: Array<{
  id: ActionSpeedMode;
  label: string;
  hint: string;
}> = [
  { id: 'fast', label: 'Fast', hint: 'Snappy clicks' },
  { id: 'balanced', label: 'Smooth', hint: 'Natural pace' },
  { id: 'deliberate', label: 'Watchable', hint: 'Easy to follow' },
];

export function formatLiveSpeedBadge(cfg: LiveConfig): string {
  const modelTag = cfg.modelSpeed === 'fast' ? 'Fast' : cfg.modelSpeed === 'deep' ? 'Deep' : 'Auto';
  const actionTag =
    cfg.actionSpeed === 'fast' ? 'Fast' : cfg.actionSpeed === 'deliberate' ? 'Slow' : 'Smooth';
  return `${modelTag} · ${actionTag}`;
}

export const LiveSpeedSheet: React.FC<LiveSpeedSheetProps> = React.memo(({
  open,
  onClose,
  liveConfig,
  onUpdateLiveConfig,
  onResetSession,
  onCompactSession,
  busy = false,
}) => {
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Co-Pilot Speed & Live Controls"
      subtitle="Decouple thinking depth from cursor & typing speed"
    >
      <div className="space-y-5">
        {/* Thinking Speed */}
        <div className="space-y-2">
          <div className="flex items-center gap-2 px-0.5">
            <Brain className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="text-[13.5px] font-semibold text-slate-900 dark:text-[#f4f6fa]">
              Model Speed
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {MODEL_SPEED_OPTIONS.map((opt) => {
              const active = liveConfig.modelSpeed === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={busy}
                  onClick={() => onUpdateLiveConfig({ modelSpeed: opt.id })}
                  className={`min-h-[64px] px-2.5 py-2.5 rounded-2xl border flex flex-col justify-between text-left transition active:scale-95 disabled:opacity-50 ${
                    active
                      ? 'bg-emerald-50 border-emerald-400 text-slate-950 dark:bg-emerald-500/15 dark:border-emerald-500/45 dark:text-white'
                      : 'bg-slate-50 border-slate-200 text-slate-800 active:bg-slate-100 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-200 dark:active:bg-[#1e2532]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[14px] font-semibold">{opt.label}</span>
                    {active && <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />}
                  </div>
                  <span className="text-[12px] text-slate-600 dark:text-slate-400 leading-tight">
                    {opt.hint}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Cursor & Typing Pace */}
        <div className="space-y-2">
          <div className="flex items-center gap-2 px-0.5">
            <MousePointerClick className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
            <span className="text-[13.5px] font-semibold text-slate-900 dark:text-[#f4f6fa]">
              Action Speed
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {ACTION_SPEED_OPTIONS.map((opt) => {
              const active = liveConfig.actionSpeed === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={busy}
                  onClick={() => onUpdateLiveConfig({ actionSpeed: opt.id })}
                  className={`min-h-[64px] px-2.5 py-2.5 rounded-2xl border flex flex-col justify-between text-left transition active:scale-95 disabled:opacity-50 ${
                    active
                      ? 'bg-emerald-50 border-emerald-400 text-slate-950 dark:bg-emerald-500/15 dark:border-emerald-500/45 dark:text-white'
                      : 'bg-slate-50 border-slate-200 text-slate-800 active:bg-slate-100 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-200 dark:active:bg-[#1e2532]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[14px] font-semibold">{opt.label}</span>
                    {active && <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />}
                  </div>
                  <span className="text-[12px] text-slate-600 dark:text-slate-400 leading-tight">
                    {opt.hint}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Live Co-Pilot Toggles */}
        <div className="rounded-2xl bg-slate-50 border border-slate-200/90 dark:bg-[#161b24] dark:border-white/[0.08] divide-y divide-slate-200/70 dark:divide-white/[0.06] overflow-hidden">
          <button
            type="button"
            disabled={busy}
            role="switch"
            aria-checked={liveConfig.annotationsEnabled}
            onClick={() =>
              onUpdateLiveConfig({ annotationsEnabled: !liveConfig.annotationsEnabled })
            }
            className="w-full min-h-[56px] px-4 py-3 flex items-center justify-between gap-3 text-left active:bg-slate-100 dark:active:bg-[#1e2532] transition disabled:opacity-50"
          >
            <div className="flex items-start gap-3 min-w-0">
              <Eye className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="text-[14px] font-semibold text-slate-950 dark:text-white">
                  On-Screen Callouts
                </div>
                <div className="text-[12px] text-slate-600 dark:text-slate-400 leading-snug">
                  Show visual highlights &amp; click pulses on Mac and Live View
                </div>
              </div>
            </div>
            <span
              className={`w-11 h-6 rounded-full p-0.5 flex items-center shrink-0 transition-colors ${
                liveConfig.annotationsEnabled
                  ? 'bg-emerald-500 justify-end'
                  : 'bg-slate-300 dark:bg-white/15 justify-start'
              }`}
            >
              <span className="w-5 h-5 rounded-full bg-white shadow-sm" />
            </span>
          </button>

          <button
            type="button"
            disabled={busy}
            role="switch"
            aria-checked={liveConfig.handsFreeVoice}
            onClick={() => {
              const next = !liveConfig.handsFreeVoice;
              if (next) unlockHandsFreeAudioGesture();
              onUpdateLiveConfig({ handsFreeVoice: next });
            }}
            className="w-full min-h-[56px] px-4 py-3 flex items-center justify-between gap-3 text-left active:bg-slate-100 dark:active:bg-[#1e2532] transition disabled:opacity-50"
          >
            <div className="flex items-start gap-3 min-w-0">
              <Mic className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="text-[14px] font-semibold text-slate-950 dark:text-white">
                  Hands-Free Live Voice
                </div>
                <div className="text-[12px] text-slate-600 dark:text-slate-400 leading-snug">
                  Mic-only mode · continuously listens and follows your voice
                </div>
              </div>
            </div>
            <span
              className={`w-11 h-6 rounded-full p-0.5 flex items-center shrink-0 transition-colors ${
                liveConfig.handsFreeVoice
                  ? 'bg-emerald-500 justify-end'
                  : 'bg-slate-300 dark:bg-white/15 justify-start'
              }`}
            >
              <span className="w-5 h-5 rounded-full bg-white shadow-sm" />
            </span>
          </button>

          <button
            type="button"
            disabled={busy}
            role="switch"
            aria-checked={liveConfig.verifyUiDelta}
            onClick={() => onUpdateLiveConfig({ verifyUiDelta: !liveConfig.verifyUiDelta })}
            className="w-full min-h-[56px] px-4 py-3 flex items-center justify-between gap-3 text-left active:bg-slate-100 dark:active:bg-[#1e2532] transition disabled:opacity-50"
          >
            <div className="flex items-start gap-3 min-w-0">
              <ShieldCheck className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="text-[14px] font-semibold text-slate-950 dark:text-white">
                  Self-Healing UI Clicks
                </div>
                <div className="text-[12px] text-slate-600 dark:text-slate-400 leading-snug">
                  Verify UI changed after clicks and auto-fallback if ignored
                </div>
              </div>
            </div>
            <span
              className={`w-11 h-6 rounded-full p-0.5 flex items-center shrink-0 transition-colors ${
                liveConfig.verifyUiDelta
                  ? 'bg-emerald-500 justify-end'
                  : 'bg-slate-300 dark:bg-white/15 justify-start'
              }`}
            >
              <span className="w-5 h-5 rounded-full bg-white shadow-sm" />
            </span>
          </button>
        </div>

        {/* Persistent Session Controls */}
        {(onCompactSession || onResetSession) && (
          <div className="space-y-2 pt-1 border-t border-slate-200/70 dark:border-white/[0.06]">
            <div className="flex items-center gap-1.5 px-0.5 text-[13px] font-semibold text-slate-600 dark:text-[#9ba3b4]">
              <Zap className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>Warm Session Continuity</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {onCompactSession && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    onCompactSession();
                    onClose();
                  }}
                  className="min-h-[48px] px-3 py-2.5 rounded-2xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-[#161b24] dark:border dark:border-white/[0.08] dark:active:bg-[#1e2532] dark:text-slate-200 text-[13.5px] font-semibold flex items-center justify-center gap-1.5 active:scale-95 transition disabled:opacity-50"
                >
                  <Sparkles className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>Compact</span>
                </button>
              )}
              {onResetSession && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    onResetSession();
                    onClose();
                  }}
                  className="min-h-[48px] px-3 py-2.5 rounded-2xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-[#161b24] dark:border dark:border-white/[0.08] dark:active:bg-[#1e2532] dark:text-slate-200 text-[13.5px] font-semibold flex items-center justify-center gap-1.5 active:scale-95 transition disabled:opacity-50"
                >
                  <RotateCcw className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
                  <span>New Session</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </BottomSheet>
  );
});
LiveSpeedSheet.displayName = 'LiveSpeedSheet';
