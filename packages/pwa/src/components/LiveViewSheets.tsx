import React from 'react';
import { Activity, Check, Gauge, Monitor, Wifi } from 'lucide-react';
import { api } from '../api';
import { type LiveTransportOption, type PageRoute, useRouter } from '../router';
import type { StreamQualityPref, StreamStats } from '../streamClient';
import type { WindowEntry } from '../types';
import { BottomSheet } from './BottomSheet';

const QUALITY_OPTIONS: Array<{
  id: StreamQualityPref;
  title: string;
  subtitle: string;
  badge: string;
}> = [
  {
    id: 'auto',
    title: 'Auto (Adaptive)',
    subtitle: 'Starts at 1440px and moves up to 1920px on a stable connection',
    badge: 'Recommended',
  },
  {
    id: 'saver',
    title: 'Data Saver',
    subtitle: '1024px · up to 800 kbps · 15 fps',
    badge: 'Low Data',
  },
  {
    id: 'balanced',
    title: 'Balanced',
    subtitle: '1440px · up to 2.2 Mbps · 20 fps',
    badge: '1440px',
  },
  {
    id: 'crisp',
    title: 'Crisp Text HD',
    subtitle: '1920px · up to 4.5 Mbps · 24 fps',
    badge: 'Full HD',
  },
];

const TRANSPORTS = [
  { id: 'adaptive', title: 'WebRTC UDP', detail: 'Auto' },
  { id: 'ws', title: 'WebSocket', detail: 'TCP' },
  { id: 'vnc', title: 'Legacy', detail: 'VNC' },
] as const;

type LivePageRoute = Extract<PageRoute, { kind: 'live' }>;

interface LiveViewSheetsProps {
  showPickerSheet: boolean;
  showQualitySheet: boolean;
  showVncPasswordSheet: boolean;
  mode: 'window' | 'desktop';
  targetWindow: WindowEntry | null;
  windows: WindowEntry[];
  onSelectWindow: (win: WindowEntry | null) => void;
  onStatusNote: (note: string) => void;
  transport: LiveTransportOption;
  qualityPref: StreamQualityPref;
  stats: StreamStats;
  liveRoute: LivePageRoute | null;
  vncPasswordInput: string;
  onChangeVncPassword: (val: string) => void;
  onSubmitVncPassword: (e: React.FormEvent) => void;
}

export const LiveViewSheets: React.FC<LiveViewSheetsProps> = ({
  showPickerSheet,
  showQualitySheet,
  showVncPasswordSheet,
  mode,
  targetWindow,
  windows,
  onSelectWindow,
  onStatusNote,
  transport,
  qualityPref,
  stats,
  liveRoute,
  vncPasswordInput,
  onChangeVncPassword,
  onSubmitVncPassword,
}) => {
  const router = useRouter();
  const streaming = transport === 'adaptive' || transport === 'ws';
  const deliveryLabel = !stats.connected ? 'Connecting'
    : stats.delivery === 'ws' ? 'WebSocket'
    : stats.routeKind === 'lan' ? 'UDP · Direct'
    : stats.routeKind === 'turn' ? 'UDP · TURN'
    : stats.routeKind === 'p2p' ? 'UDP · P2P'
    : 'Connecting…';

  return (
    <>
      {/* Window / Desktop Target Picker Sheet */}
      <BottomSheet
        open={showPickerSheet}
        onClose={() => router.closeSheet()}
        title="Choose Live View Target"
        subtitle="Switch between full desktop or any open window"
      >
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => onSelectWindow(null)}
            className={`w-full min-h-[54px] px-4 py-3 rounded-2xl border flex items-center justify-between gap-3 text-left transition ${
              mode === 'desktop'
                ? 'bg-emerald-50 border-emerald-400 text-slate-950 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-white'
                : 'bg-slate-50 border-slate-200 text-slate-800 active:bg-slate-100 dark:bg-[#161b24] dark:border-white/[0.07] dark:text-slate-200 dark:active:bg-[#1e2532]'
            }`}
          >
            <div className="flex items-center gap-3 min-w-0">
              <Monitor className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <div className="min-w-0">
                <div className="text-[15px] font-semibold">Full Desktop</div>
                <div className="text-[12px] text-slate-600 dark:text-slate-400">View your entire Mac screen</div>
              </div>
            </div>
            {mode === 'desktop' && <Check className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />}
          </button>

          {windows.map((w) => {
            const selected = mode === 'window' && targetWindow?.id === w.id;
            return (
              <button
                key={w.id}
                type="button"
                onClick={() => {
                  onSelectWindow(w);
                  if (w.onCurrentSpace === false || w.minimized) {
                    onStatusNote(`Switching to ${w.app}…`);
                    void api
                      .focusWindow(w.id, { captureScreenshot: false, readOutput: false })
                      .then(() => onStatusNote(`Switched to ${w.app}`))
                      .catch((err) =>
                        onStatusNote(err instanceof Error ? err.message : `Could not focus ${w.app}`),
                      );
                  }
                }}
                className={`w-full min-h-[54px] px-4 py-3 rounded-2xl border flex items-center justify-between gap-3 text-left transition ${
                  selected
                    ? 'bg-emerald-50 border-emerald-400 text-slate-950 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-white'
                    : 'bg-slate-50 border-slate-200 text-slate-800 active:bg-slate-100 dark:bg-[#161b24] dark:border-white/[0.07] dark:text-slate-200 dark:active:bg-[#1e2532]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[15px] font-semibold truncate">{w.app}</div>
                  <div className="text-[12px] text-slate-600 dark:text-slate-400 truncate mt-0.5">{w.title}</div>
                </div>
                {selected && <Check className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />}
              </button>
            );
          })}
        </div>
      </BottomSheet>

      {/* Stream Quality & Live Network Diagnostics Sheet */}
      <BottomSheet
        open={showQualitySheet}
        onClose={() => router.closeSheet()}
        title="Stream Quality & Latency"
        subtitle="WebRTC switches to WebSocket if UDP is unavailable."
      >
        <div className="space-y-4">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-2xl bg-slate-50 border border-slate-200/90 dark:bg-[#161b24] dark:border-white/[0.08] min-w-0 px-2 py-3">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-slate-600 dark:text-slate-400">
                <Gauge className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>Bandwidth</span>
              </div>
              <div className="text-[14px] font-bold text-slate-950 dark:text-white tabular-nums mt-1">
                {streaming ? `${stats.txKbps} kbps` : transport === 'vnc' ? 'VNC' : 'JPEG'}
              </div>
              <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5 truncate">
                {streaming ? stats.tierLabel : 'Fallback'}
              </div>
            </div>

            <div className="rounded-2xl bg-slate-50 border border-slate-200/90 dark:bg-[#161b24] dark:border-white/[0.08] min-w-0 px-2 py-3">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-slate-600 dark:text-slate-400">
                <Wifi className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                <span>Latency</span>
              </div>
              <div className="text-[14px] font-bold text-slate-950 dark:text-white tabular-nums mt-1">
                {streaming && stats.rttMs > 0 ? `${stats.rttMs} ms` : '—'}
              </div>
              <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5">
                {!streaming ? '—' : stats.health === 'good' ? 'Smooth' : stats.health === 'fair' ? 'Adapting' : 'Congested'}
              </div>
            </div>

            <div className="rounded-2xl bg-slate-50 border border-slate-200/90 dark:bg-[#161b24] dark:border-white/[0.08] min-w-0 px-2 py-3">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-slate-600 dark:text-slate-400">
                <Activity className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400" />
                <span>Video</span>
              </div>
              <div className="text-[14px] font-bold text-slate-950 dark:text-white tabular-nums mt-1">
                {streaming ? `${stats.fps} fps` : '—'}
              </div>
              <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5 tabular-nums truncate">
                {!streaming ? '—' : stats.width > 0 ? `${stats.width}×${stats.height}` : stats.codec}
              </div>
            </div>
          </div>

          {streaming && (
            <div className="flex items-center justify-between gap-2 px-1 text-[13px] font-medium text-slate-600 dark:text-slate-300">
              <span>Active connection</span>
              <span className="rounded-full bg-slate-100 px-3 py-1 dark:bg-white/10">{deliveryLabel}</span>
            </div>
          )}

          <div className="space-y-2">
            <div className="text-[13px] font-semibold text-slate-600 dark:text-[#9ba3b4] px-1">
              Quality Mode
            </div>
            {QUALITY_OPTIONS.map((opt) => {
              const active = qualityPref === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    if (liveRoute) {
                      router.navigatePage({ ...liveRoute, quality: opt.id, transport: transport === 'ws' ? 'ws' : 'adaptive' });
                    } else {
                      router.closeSheet();
                    }
                  }}
                  className={`w-full min-h-[56px] px-4 py-3 rounded-2xl border flex items-center justify-between gap-3 text-left transition active:scale-[0.99] ${
                    active
                      ? 'bg-emerald-50 border-emerald-400 text-slate-950 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-white'
                      : 'bg-slate-50 border-slate-200 text-slate-800 active:bg-slate-100 dark:bg-[#161b24] dark:border-white/[0.07] dark:text-slate-200 dark:active:bg-[#1e2532]'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[15px] font-semibold">{opt.title}</span>
                      <span className="text-[12px] font-semibold px-2 py-0.5 rounded-full bg-slate-200/80 text-slate-700 dark:bg-white/[0.08] dark:text-slate-300">
                        {opt.badge}
                      </span>
                    </div>
                    <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5 leading-snug">{opt.subtitle}</div>
                  </div>
                  {active && <Check className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />}
                </button>
              );
            })}
          </div>

          <div className="space-y-2 pt-1 border-t border-slate-200/70 dark:border-white/[0.06]">
            <div className="text-[13px] font-semibold text-slate-600 dark:text-[#9ba3b4] px-1">
              Transport Engine
            </div>
            <div className="grid grid-cols-3 gap-2">
              {TRANSPORTS.map(({ id, title, detail }) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={transport === id}
                  onClick={() => liveRoute ? router.navigatePage({ ...liveRoute, transport: id }) : router.closeSheet()}
                  className={`min-h-[48px] min-w-0 px-1 py-2 rounded-2xl border text-[13px] font-semibold transition active:scale-95 ${
                    transport === id
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-emerald-200'
                      : 'bg-slate-50 border-slate-200 text-slate-700 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  {title}
                  <span className="block text-[12px] font-medium">{detail}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </BottomSheet>

      {/* VNC Password Bottom Sheet (replaces browser window.prompt) */}
      <BottomSheet
        open={showVncPasswordSheet}
        onClose={() => {
          if (liveRoute) {
            router.navigatePage({ ...liveRoute, transport: 'adaptive' });
          } else {
            router.closeSheet();
          }
        }}
        title="Screen Sharing Password"
        subtitle="Enter your Mac VNC password or switch back to Adaptive Stream"
      >
        <form onSubmit={onSubmitVncPassword} className="space-y-4">
          <input
            type="password"
            value={vncPasswordInput}
            onChange={(e) => onChangeVncPassword(e.target.value)}
            placeholder="VNC Password"
            className="w-full h-12 rounded-xl bg-slate-50 border border-slate-300 px-4 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#06080c] dark:border-white/[0.12] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500"
            autoFocus
          />
          <div className="space-y-2.5">
            <button
              type="submit"
              className="w-full h-12 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[15px]"
            >
              Connect VNC
            </button>
            <button
              type="button"
              onClick={() => {
                if (liveRoute) {
                  router.navigatePage({ ...liveRoute, transport: 'adaptive' });
                } else {
                  router.closeSheet();
                }
              }}
              className="w-full h-12 rounded-2xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-white/[0.07] dark:active:bg-white/[0.12] dark:text-slate-200 font-medium text-[15px]"
            >
              Use Adaptive Video Stream
            </button>
          </div>
        </form>
      </BottomSheet>
    </>
  );
};
