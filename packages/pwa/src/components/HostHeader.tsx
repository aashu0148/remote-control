import React from 'react';
import { Battery, Cpu, MemoryStick, Pause, Play, Plug } from 'lucide-react';
import type { ControlStatus, HostHealth } from '../types';

interface Props {
  health: HostHealth | null;
  control: ControlStatus | null;
  connected: boolean;
  onToggleControl: () => void;
  onReconnect: () => void;
  toggling?: boolean;
}

export const HostHeader: React.FC<Props> = ({
  health,
  control,
  connected,
  onToggleControl,
  onReconnect,
  toggling,
}) => {
  const memUsedPct = health ? Math.round(100 - health.memoryFreePercent) : 0;
  const levelColor =
    health?.guardianLevel === 'protect' || health?.guardianLevel === 'act'
      ? 'text-rose-400'
      : health?.guardianLevel === 'warn'
        ? 'text-amber-400'
        : health?.guardianLevel === 'watch'
          ? 'text-yellow-300'
          : 'text-emerald-400';

  const isActing = control?.state === 'active' && !control?.humanActive;
  const isHumanYield = control?.state === 'active' && control?.humanActive;

  return (
    <header className="safe-top sticky top-0 z-30 bg-[#0b0f17]/95 backdrop-blur border-b border-slate-800/90 px-3 pb-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="relative flex items-center justify-center w-6 h-6 rounded-md bg-emerald-500/10 border border-emerald-500/25 text-emerald-400 shrink-0" title={connected ? 'Connected' : 'Disconnected'}>
            <svg viewBox="0 0 18 18" className="w-4 h-4" fill="none" aria-hidden="true">
              <path d="M4.5 11.8 C7.5 13.8, 10.5 4.2, 13.5 6.2" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1.3" strokeLinecap="round" />
              <path d="M3 5.8 C7.5 2.2, 10.5 15.8, 15 12.2" stroke="currentColor" strokeWidth="2.0" strokeLinecap="round" />
            </svg>
            <span className={`absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full border border-[#0b0f17] ${connected ? 'bg-emerald-400' : 'bg-rose-400 animate-pulse'}`} />
          </div>
          <div className="flex items-center gap-2.5 text-[11px] font-medium text-slate-300 truncate">
            <span className={`flex items-center gap-1 ${levelColor}`}>
              <MemoryStick className="w-3.5 h-3.5" />
              {health ? `${memUsedPct}%` : '—'}
            </span>
            <span className="flex items-center gap-1 text-slate-300">
              <Cpu className="w-3.5 h-3.5 text-slate-400" />
              {health ? `${health.cpuPercent}%` : '—'}
            </span>
            <span className="flex items-center gap-1 text-slate-300">
              {health?.powerSource === 'battery' ? (
                <Battery className="w-3.5 h-3.5 text-amber-400" />
              ) : (
                <Plug className="w-3.5 h-3.5 text-emerald-400" />
              )}
              {health?.batteryPercent !== null && health?.batteryPercent !== undefined
                ? `${health.batteryPercent}%`
                : health?.powerSource === 'ac'
                  ? 'AC'
                  : '—'}
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={onToggleControl}
          disabled={toggling || !control}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition active:scale-95 ${
            isActing
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : isHumanYield
                ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
          }`}
        >
          {control?.state === 'active' ? (
            <>
              <span
                className={`h-2 w-2 rounded-full ${
                  isHumanYield ? 'bg-sky-400' : 'bg-emerald-400 animate-pulse'
                }`}
              />
              <span>{isHumanYield ? 'Hand Back' : 'Active'}</span>
              {isHumanYield ? <Play className="w-3 h-3 opacity-80" /> : <Pause className="w-3 h-3 opacity-80" />}
            </>
          ) : (
            <>
              <span className="h-2 w-2 rounded-full bg-amber-400" />
              <span>Paused</span>
              <Play className="w-3 h-3 opacity-80" />
            </>
          )}
        </button>
      </div>

      {!connected && (
        <button
          type="button"
          onClick={onReconnect}
          className="mt-1.5 w-full px-2 py-1 rounded-lg bg-rose-500/15 border border-rose-500/35 text-[11px] text-rose-200 text-center font-medium"
        >
          Disconnected from host · Auto-reconnecting (Tap to retry now)
        </button>
      )}

      {health?.guardianNote && health.guardianLevel !== 'normal' && (
        <div className="mt-1.5 px-2 py-1 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200 truncate">
          {health.guardianNote}
        </div>
      )}
    </header>
  );
};
