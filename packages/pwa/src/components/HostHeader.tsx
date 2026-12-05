import React from 'react';
import { AlertTriangle, Battery, MemoryStick, Pause, Play, Plug, WifiOff } from 'lucide-react';
import type { ControlStatus, HostHealth } from '../types';
import { ThemeToggleButton } from './ThemeControl';

interface Props {
  health: HostHealth | null;
  control: ControlStatus | null;
  connected: boolean;
  onToggleControl: () => void;
  onReconnect: () => void;
  onOpenHealth: () => void;
  toggling?: boolean;
}

export const HostHeader: React.FC<Props> = ({
  health,
  control,
  connected,
  onToggleControl,
  onReconnect,
  onOpenHealth,
  toggling,
}) => {
  const memUsedPct = health ? Math.round(100 - health.memoryFreePercent) : null;
  const levelColor =
    health?.guardianLevel === 'protect' || health?.guardianLevel === 'act'
      ? 'text-rose-600 dark:text-rose-400'
      : health?.guardianLevel === 'warn'
        ? 'text-amber-600 dark:text-amber-400'
        : health?.guardianLevel === 'watch'
          ? 'text-amber-600 dark:text-yellow-300'
          : 'text-emerald-700 dark:text-emerald-400';

  const isActing = control?.state === 'active' && !control?.humanActive;
  const isHumanYield = control?.state === 'active' && control?.humanActive;

  return (
    <header className="safe-top shrink-0 z-30 bg-white/92 backdrop-blur-xl border-b border-slate-200/90 dark:bg-[#06080c]/92 dark:border-white/[0.07] px-4 pb-2.5">
      <div className="flex items-center justify-between gap-2 min-h-[44px]">
        {/* Brand + tappable host telemetry */}
        <button
          type="button"
          onClick={onOpenHealth}
          className="flex items-center gap-2.5 min-w-0 min-h-[44px] -ml-1.5 pl-1.5 pr-2.5 rounded-xl active:bg-slate-100 dark:active:bg-white/[0.06] transition text-left"
          aria-label="View host health and memory"
        >
          <div className="relative flex items-center justify-center w-9 h-9 rounded-xl bg-emerald-50 border border-emerald-300/80 text-emerald-700 dark:bg-emerald-500/12 dark:border-emerald-500/25 dark:text-emerald-400 shrink-0">
            <svg viewBox="0 0 18 18" className="w-5 h-5" fill="none" aria-hidden="true">
              <path
                d="M4.5 11.8 C7.5 13.8, 10.5 4.2, 13.5 6.2"
                stroke="currentColor"
                strokeOpacity="0.55"
                strokeWidth="1.3"
                strokeLinecap="round"
              />
              <path
                d="M3 5.8 C7.5 2.2, 10.5 15.8, 15 12.2"
                stroke="currentColor"
                strokeWidth="2.0"
                strokeLinecap="round"
              />
            </svg>
            <span
              className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-white dark:border-[#06080c] ${
                connected ? 'bg-emerald-500 dark:bg-emerald-400' : 'bg-rose-500 animate-pulse'
              }`}
            />
          </div>

          <div className="min-w-0">
            <div className="text-[14px] font-semibold text-slate-950 dark:text-white leading-tight truncate">
              {health?.hostname ? health.hostname.replace(/\.local$/i, '') : 'Steward'}
            </div>
            <div className="flex items-center gap-2.5 text-[12px] text-slate-600 dark:text-slate-400 leading-tight mt-0.5 tabular-nums">
              <span className={`inline-flex items-center gap-1 font-medium ${levelColor}`}>
                <MemoryStick className="w-3.5 h-3.5" />
                {memUsedPct !== null ? `${memUsedPct}%` : '—'}
              </span>
              <span className="inline-flex items-center gap-1">
                {health?.powerSource === 'battery' ? (
                  <Battery className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                ) : (
                  <Plug className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                )}
                {health?.batteryPercent !== null && health?.batteryPercent !== undefined
                  ? `${health.batteryPercent}%`
                  : health?.powerSource === 'ac'
                    ? 'AC'
                    : '—'}
              </span>
            </div>
          </div>
        </button>

        <div className="flex items-center gap-2 shrink-0">
          <ThemeToggleButton />

          {/* Tactile 44px Control Toggle */}
          <button
            type="button"
            onClick={onToggleControl}
            disabled={toggling || !control}
            aria-label={isActing ? 'Pause Steward' : 'Resume Steward'}
            className={`h-11 px-3.5 rounded-full text-[13px] font-semibold border flex items-center gap-2 shrink-0 transition active:scale-95 disabled:opacity-50 ${
              isActing
                ? 'bg-emerald-50 border-emerald-400/80 text-emerald-800 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-emerald-300'
                : isHumanYield
                  ? 'bg-sky-50 border-sky-400/80 text-sky-800 dark:bg-sky-500/15 dark:border-sky-500/40 dark:text-sky-300'
                  : 'bg-amber-50 border-amber-400/80 text-amber-900 dark:bg-amber-500/15 dark:border-amber-500/40 dark:text-amber-300'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                isActing
                  ? 'bg-emerald-500 dark:bg-emerald-400 animate-pulse'
                  : isHumanYield
                    ? 'bg-sky-500 dark:bg-sky-400'
                    : 'bg-amber-500 dark:bg-amber-400'
              }`}
            />
            <span>{isActing ? 'Active' : isHumanYield ? 'Take Back' : 'Paused'}</span>
            {isActing ? (
              <Pause className="w-3.5 h-3.5 opacity-85" />
            ) : (
              <Play className="w-3.5 h-3.5 opacity-85" />
            )}
          </button>
        </div>
      </div>

      {!connected && (
        <button
          type="button"
          onClick={onReconnect}
          className="mt-2 w-full min-h-[44px] px-3 py-2 rounded-xl bg-rose-50 border border-rose-300 text-[13px] text-rose-800 active:bg-rose-100 dark:bg-rose-500/15 dark:border-rose-500/35 dark:text-rose-200 dark:active:bg-rose-500/25 font-medium flex items-center justify-center gap-2"
        >
          <WifiOff className="w-4 h-4 shrink-0" />
          <span>Reconnecting… Tap to retry</span>
        </button>
      )}

      {health?.guardianNote && health.guardianLevel !== 'normal' && (
        <button
          type="button"
          onClick={onOpenHealth}
          className="mt-2 w-full min-h-[44px] px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-300 text-[12px] text-amber-900 active:bg-amber-100 dark:bg-amber-500/12 dark:border-amber-500/35 dark:text-amber-200 dark:active:bg-amber-500/20 flex items-center gap-2 text-left"
        >
          <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
          <span className="truncate">{health.guardianNote}</span>
        </button>
      )}
    </header>
  );
};
