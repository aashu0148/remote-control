import React, { useState } from 'react';
import { Activity, AlertTriangle, ChevronDown, ChevronRight, Moon, Pause, Play, Sun, WifiOff, X } from 'lucide-react';
import {
  formatLatencyCompact,
  getDisplayableTunnelLatency,
  getLatencyBottleneckLabel,
  getLatencyToneClass,
} from '../latency';
import { useAppRoute, useRouter } from '../router';
import type { ControlStatus, GuardianLevel, HostHealth, KeepAwakeStatus, TunnelLatency } from '../types';
import { BottomSheet } from './BottomSheet';

const GUARDIAN_DISMISS_KEY = 'steward_guardian_dismissed_v1';
const GUARDIAN_SNOOZE_MS = 2 * 60 * 60_000; // 2 hours unless memory pressure escalates

const GUARDIAN_SEVERITY: Record<GuardianLevel, number> = {
  normal: 0,
  watch: 1,
  warn: 2,
  act: 3,
  protect: 4,
};

interface DismissedGuardianState {
  level: GuardianLevel;
  untilMs: number;
}

function readDismissedGuardian(): DismissedGuardianState | null {
  try {
    const raw = localStorage.getItem(GUARDIAN_DISMISS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DismissedGuardianState>;
    if (!parsed.level || typeof parsed.untilMs !== 'number') return null;
    if (Date.now() >= parsed.untilMs) return null;
    return { level: parsed.level, untilMs: parsed.untilMs };
  } catch {
    return null;
  }
}

export interface LiveActivitySummary {
  title: string;
  subtitle: string;
  actionLabel: string;
  onPress: () => void;
}

interface Props {
  health: HostHealth | null;
  control: ControlStatus | null;
  keepAwake?: KeepAwakeStatus | null;
  tunnelLatency?: TunnelLatency | null;
  connected: boolean;
  onToggleControl: () => void;
  onReconnect: () => void;
  onOpenHost: () => void;
  toggling?: boolean;
  liveActivity?: LiveActivitySummary | null;
}

export const HostHeader: React.FC<Props> = React.memo(({
  health,
  control,
  keepAwake,
  tunnelLatency,
  connected,
  onToggleControl,
  onReconnect,
  onOpenHost,
  toggling,
  liveActivity,
}) => {
  const router = useRouter();
  const route = useAppRoute();
  const showVitalsSheet = route.sheet?.kind === 'vitals';
  const [dismissedSafetyKey, setDismissedSafetyKey] = useState<string | null>(null);
  const [dismissedGuardian, setDismissedGuardian] = useState<DismissedGuardianState | null>(() =>
    readDismissedGuardian(),
  );

  const memUsedPct = health ? Math.min(100, Math.max(0, Math.round(100 - health.memoryFreePercent))) : null;
  const hostLabel = health?.hostname ? health.hostname.replace(/\.local$/i, '') : 'Steward';
  const visibleLatency = getDisplayableTunnelLatency(tunnelLatency, connected);
  const latencyBottleneckLabel = visibleLatency ? getLatencyBottleneckLabel(visibleLatency) : null;
  const isLatencyBad = Boolean(visibleLatency && visibleLatency.status !== 'good');
  const latencyToneClass = visibleLatency ? getLatencyToneClass(visibleLatency.status) : '';

  const isActing = control?.state === 'active';

  // Only escalate to a top header banner on genuine pressure (warn/act/protect);
  // low-severity `watch` (e.g. normal macOS ~27% free RAM) stays quiet inside Host & Quick Vitals.
  const currentLevel: GuardianLevel = health?.guardianLevel ?? 'normal';
  const currentSeverity = GUARDIAN_SEVERITY[currentLevel] ?? 0;
  const isDismissedForCurrentLevel = Boolean(
    dismissedGuardian &&
      Date.now() < dismissedGuardian.untilMs &&
      currentSeverity <= (GUARDIAN_SEVERITY[dismissedGuardian.level] ?? 0),
  );
  const showGuardianBanner = Boolean(
    health?.guardianNote && currentSeverity >= GUARDIAN_SEVERITY.warn && !isDismissedForCurrentLevel,
  );

  const handleDismissGuardian = () => {
    const next: DismissedGuardianState = {
      level: currentLevel,
      untilMs: Date.now() + GUARDIAN_SNOOZE_MS,
    };
    setDismissedGuardian(next);
    try {
      localStorage.setItem(GUARDIAN_DISMISS_KEY, JSON.stringify(next));
    } catch {
      // ignore storage failures
    }
  };

  const powerLabel =
    health?.batteryPercent !== null && health?.batteryPercent !== undefined
      ? health.powerSource === 'ac'
        ? `Plugged in · ${health.batteryPercent}%`
        : `${health.batteryPercent}%`
      : health?.powerSource === 'ac'
        ? 'Plugged in'
        : '—';

  const guardianStatusLabel =
    health?.guardianLevel === 'protect'
      ? 'Critical'
      : health?.guardianLevel === 'act'
        ? 'High Load'
        : health?.guardianLevel === 'warn' || health?.guardianLevel === 'watch'
          ? 'Elevated'
          : 'Healthy';

  const guardianBadgeClass =
    health?.guardianLevel === 'protect' || health?.guardianLevel === 'act'
      ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
      : health?.guardianLevel === 'warn' || health?.guardianLevel === 'watch'
        ? 'bg-amber-500/14 text-amber-800 dark:text-amber-300'
        : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300';

  const showKeepAwakeSafetyBanner = Boolean(
    keepAwake?.mode === 'safety_released' &&
      keepAwake.safetyMessage &&
      dismissedSafetyKey !== `${keepAwake.safetyReason ?? ''}:${keepAwake.lastChangedAt}`,
  );

  const keepAwakeShortLabel = !keepAwake
    ? '—'
    : keepAwake.mode === 'full'
      ? 'Awake · Lid closed OK'
      : keepAwake.mode === 'idle_only'
        ? 'Awake · Lid open only'
        : keepAwake.mode === 'safety_released'
          ? 'Released (Safety)'
          : keepAwake.enabled
            ? (keepAwake.when ?? 'tunnel') === 'tunnel' && !keepAwake.tunnelActive
              ? 'Standby · Tunnel off'
              : 'Standby (normal sleep)'
            : 'Off';

  return (
    <>
      <header
        className={`safe-top shrink-0 z-30 bg-[#f5f6f8]/92 dark:bg-[#090b0f]/92 backdrop-blur-xl px-4 pb-2.5 ${
          liveActivity || !connected || showGuardianBanner || showKeepAwakeSafetyBanner
            ? 'border-b border-slate-200/60 dark:border-white/[0.06]'
            : ''
        }`}
      >
        <div className="flex items-center justify-between gap-2 min-h-[46px]">
          {/* Whisper-quiet Hostname + Connection Dot -> Opens Quick Vitals Sheet */}
          <button
            type="button"
            onClick={() => router.openSheet({ kind: 'vitals' })}
            className="flex items-center gap-2 min-w-0 min-h-[44px] -ml-1.5 px-2 rounded-xl active:bg-slate-200/70 dark:active:bg-white/[0.06] transition text-left"
            aria-label="View Mac health and connection"
          >
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                !connected
                  ? 'bg-rose-500 animate-pulse'
                  : currentLevel === 'protect' || currentLevel === 'act'
                    ? 'bg-rose-500'
                    : currentLevel === 'warn'
                      ? 'bg-amber-500'
                      : 'bg-emerald-500 live-pulse-dot'
              }`}
            />
            <span className="text-[15px] font-semibold tracking-tight text-slate-950 dark:text-[#f4f6fa] truncate">
              {hostLabel}
            </span>
            {visibleLatency && (
              <span
                data-testid="mobile-ping-indicator"
                className={`text-[12px] tabular-nums shrink-0 leading-none ${latencyToneClass}`}
              >
                {formatLatencyCompact(visibleLatency)}
              </span>
            )}
            <ChevronDown className="w-3.5 h-3.5 text-slate-400 dark:text-slate-500 shrink-0" />
          </button>

          {/* Single Clean Control Pill */}
          <button
            type="button"
            onClick={onToggleControl}
            disabled={toggling || !control}
            aria-label={isActing ? 'Pause Steward' : 'Resume Steward'}
            className={`min-h-[44px] px-3.5 rounded-full text-[13px] font-semibold border flex items-center gap-2 shrink-0 transition active:scale-95 disabled:opacity-50 ${
              isActing
                ? 'bg-white border-slate-200/80 text-slate-900 active:bg-slate-100 dark:bg-[#12151c] dark:border-white/[0.08] dark:text-[#f4f6fa] dark:active:bg-[#181c26]'
                : 'bg-amber-50 border-amber-300/90 text-amber-900 active:bg-amber-100 dark:bg-amber-500/12 dark:border-amber-500/30 dark:text-amber-300'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                isActing ? 'bg-emerald-500' : 'bg-amber-500'
              }`}
            />
            <span>{isActing ? 'Active' : 'Paused'}</span>
            {isActing ? (
              <Pause className="w-3.5 h-3.5 text-slate-400 dark:text-slate-400" />
            ) : (
              <Play className="w-3.5 h-3.5 opacity-85" />
            )}
          </button>
        </div>

        {/* Offline Reconnect Banner (only when disconnected) */}
        {!connected && (
          <button
            type="button"
            onClick={onReconnect}
            className="mt-2 w-full min-h-[44px] px-3.5 py-2 rounded-2xl bg-rose-50 border border-rose-200 text-[13px] text-rose-800 active:bg-rose-100 dark:bg-rose-500/12 dark:border-rose-500/30 dark:text-rose-200 font-medium flex items-center justify-center gap-2 transition"
          >
            <WifiOff className="w-4 h-4 shrink-0" />
            <span>Reconnecting… Tap to retry</span>
          </button>
        )}

        {/* Dismissible Memory Guardian Alert (only on genuine pressure: warn/act/protect) */}
        {showGuardianBanner && health?.guardianNote && (
          <div className="mt-2 w-full min-h-[44px] pl-3.5 pr-1 py-1 rounded-2xl bg-amber-50 border border-amber-200 text-[13px] text-amber-900 dark:bg-amber-500/12 dark:border-amber-500/30 dark:text-amber-200 flex items-center gap-1.5">
            <button
              type="button"
              onClick={onOpenHost}
              className="flex-1 min-w-0 min-h-[40px] flex items-center gap-2 text-left active:opacity-75"
            >
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span className="truncate flex-1">{health.guardianNote}</span>
            </button>
            <button
              type="button"
              onClick={handleDismissGuardian}
              aria-label="Dismiss memory warning"
              className="w-11 h-11 rounded-xl flex items-center justify-center text-amber-700/80 active:bg-amber-200/60 dark:text-amber-300/80 dark:active:bg-amber-500/20 shrink-0 transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Keep-Awake Safety Release Alert */}
        {showKeepAwakeSafetyBanner && keepAwake?.safetyMessage && (
          <div className="mt-2 w-full min-h-[44px] pl-3.5 pr-1 py-1 rounded-2xl bg-amber-50 border border-amber-200 text-[13px] text-amber-900 dark:bg-amber-500/12 dark:border-amber-500/30 dark:text-amber-200 flex items-center gap-1.5">
            <button
              type="button"
              onClick={onOpenHost}
              className="flex-1 min-w-0 min-h-[40px] flex items-center gap-2 text-left active:opacity-75"
            >
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span className="truncate flex-1">{keepAwake.safetyMessage}</span>
            </button>
            <button
              type="button"
              onClick={() =>
                setDismissedSafetyKey(`${keepAwake.safetyReason ?? ''}:${keepAwake.lastChangedAt}`)
              }
              aria-label="Dismiss keep-awake alert"
              className="w-11 h-11 rounded-xl flex items-center justify-center text-amber-700/80 active:bg-amber-200/60 dark:text-amber-300/80 dark:active:bg-amber-500/20 shrink-0 transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Cross-Tab Live Activity Strip (instant visibility when Steward is working) */}
        {liveActivity && (
          <button
            type="button"
            onClick={liveActivity.onPress}
            className="mt-2 w-full min-h-[48px] px-3.5 py-2 rounded-2xl bg-white border border-emerald-500/30 active:bg-slate-50 dark:bg-[#12151c] dark:border-emerald-500/30 dark:active:bg-[#181c26] flex items-center justify-between gap-3 text-left transition active:scale-[0.985]"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-2 h-2 rounded-full bg-emerald-500 live-pulse-dot shrink-0" />
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate leading-snug">
                  {liveActivity.title}
                </div>
                <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4] truncate tabular-nums leading-snug">
                  {liveActivity.subtitle}
                </div>
              </div>
            </div>
            <span className="text-[12px] font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-0.5 shrink-0">
              <span>{liveActivity.actionLabel}</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </span>
          </button>
        )}
      </header>

      {/* Quick Host Vitals Bottom Sheet */}
      <BottomSheet
        open={showVitalsSheet}
        onClose={() => router.closeSheet()}
        title={hostLabel}
        subtitle={
          connected
            ? `${isActing ? 'Steward active' : 'Paused (read-only)'} · ${powerLabel}`
            : 'Offline · trying to reconnect'
        }
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] text-slate-600 dark:text-[#9ba3b4]">
              {health
                ? `${Math.round(((health.memoryTotalMb - health.memoryFreeMb) / 1024) * 10) / 10} GB of ${Math.round(health.memoryTotalMb / 1024)} GB memory`
                : 'Waiting for Mac telemetry…'}
            </span>
            <span className={`px-2.5 py-1 rounded-full text-[12px] font-semibold ${guardianBadgeClass}`}>
              {guardianStatusLabel}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] p-3 text-center">
              <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4]">Memory</div>
              <div className="text-[16px] font-bold text-slate-950 dark:text-white tabular-nums mt-0.5">
                {memUsedPct !== null ? `${memUsedPct}%` : '—'}
              </div>
            </div>
            <div className="rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] p-3 text-center">
              <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4]">Processor</div>
              <div className="text-[16px] font-bold text-slate-950 dark:text-white tabular-nums mt-0.5">
                {health ? `${health.cpuPercent}%` : '—'}
              </div>
            </div>
            <div className="rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] p-3 text-center">
              <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4]">Battery</div>
              <div className="text-[16px] font-bold text-slate-950 dark:text-white tabular-nums mt-0.5">
                {health?.batteryPercent !== null && health?.batteryPercent !== undefined
                  ? `${health.batteryPercent}%`
                  : health?.powerSource === 'ac'
                    ? 'Plugged'
                    : '—'}
              </div>
            </div>
          </div>

          {visibleLatency && (
            <div
              data-testid="vitals-ping-breakdown"
              className="rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] px-3.5 py-2.5 flex items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2 min-w-0">
                <Activity
                  className={`w-4 h-4 shrink-0 ${
                    isLatencyBad ? latencyToneClass : 'text-slate-400 dark:text-slate-500'
                  }`}
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[13px] font-medium text-slate-700 dark:text-slate-200 truncate">
                      Tunnel Ping
                    </span>
                    {latencyBottleneckLabel && (
                      <span className={`text-[12px] shrink-0 ${latencyToneClass}`}>
                        · {latencyBottleneckLabel}
                      </span>
                    )}
                  </div>
                  <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4] tabular-nums">
                    <span
                      className={
                        isLatencyBad &&
                        (visibleLatency.bottleneck === 'network' || visibleLatency.bottleneck === 'both')
                          ? latencyToneClass
                          : undefined
                      }
                    >
                      Net {visibleLatency.networkMs}ms
                    </span>
                    <span> · </span>
                    <span
                      className={
                        isLatencyBad &&
                        (visibleLatency.bottleneck === 'host' || visibleLatency.bottleneck === 'both')
                          ? latencyToneClass
                          : undefined
                      }
                    >
                      Host {visibleLatency.hostMs}ms
                    </span>
                  </div>
                </div>
              </div>
              <span
                className={`text-[13.5px] tabular-nums shrink-0 ${
                  isLatencyBad
                    ? latencyToneClass
                    : 'font-semibold text-slate-700 dark:text-slate-200'
                }`}
              >
                {visibleLatency.rttMs}ms
              </span>
            </div>
          )}

          {keepAwake && (
            <div className="rounded-2xl bg-[#f5f6f8] dark:bg-[#181c26] px-3.5 py-2.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                {keepAwake.active ? (
                  <Sun className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                ) : keepAwake.mode === 'safety_released' ? (
                  <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
                ) : (
                  <Moon className="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0" />
                )}
                <span className="text-[13px] font-medium text-slate-700 dark:text-slate-200 truncate">
                  Keep-Awake
                </span>
              </div>
              <span
                className={`text-[12.5px] font-semibold shrink-0 ${
                  keepAwake.mode === 'full'
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : keepAwake.mode === 'idle_only'
                      ? 'text-teal-700 dark:text-teal-400'
                      : keepAwake.mode === 'safety_released'
                        ? 'text-amber-700 dark:text-amber-400'
                        : 'text-slate-500 dark:text-[#9ba3b4]'
                }`}
              >
                {keepAwakeShortLabel}
              </span>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => {
                router.closeSheet();
                onToggleControl();
              }}
              className="h-12 rounded-2xl bg-[#f5f6f8] active:bg-slate-200 text-slate-900 dark:bg-[#181c26] dark:active:bg-[#222836] dark:text-white font-semibold text-[14px] transition"
            >
              {isActing ? 'Pause Steward' : 'Resume Steward'}
            </button>
            <button
              type="button"
              onClick={() => {
                onOpenHost();
              }}
              className="h-12 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[14px] transition"
            >
              Host Controls
            </button>
          </div>
        </div>
      </BottomSheet>
    </>
  );
});
HostHeader.displayName = 'HostHeader';
