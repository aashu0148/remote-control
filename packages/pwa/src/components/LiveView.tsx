import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  Check,
  ChevronDown,
  Gauge,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  RotateCcw,
  Send,
  Wifi,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api } from '../api';
import { type LiveTransportOption, useAppRoute, useRouter } from '../router';
import { AdaptiveStreamClient, type StreamQualityPref, type StreamStats } from '../streamClient';
import type { WindowEntry } from '../types';
import { BottomSheet } from './BottomSheet';

interface Props {
  targetWindow: WindowEntry | null;
  windows: WindowEntry[];
  onSelectWindow: (win: WindowEntry | null) => void;
  screenBounds: { width: number; height: number };
  onBack?: () => void;
}

type TransportMode = LiveTransportOption;

const QUALITY_OPTIONS: Array<{
  id: StreamQualityPref;
  title: string;
  subtitle: string;
  badge: string;
}> = [
  {
    id: 'auto',
    title: 'Auto (Adaptive)',
    subtitle: 'Adjusts bitrate & resolution live to keep latency low on any connection',
    badge: 'Recommended',
  },
  {
    id: 'saver',
    title: 'Data Saver',
    subtitle: '854px · ~375–500 kbps · up to 12 fps for slow cellular',
    badge: 'Low Data',
  },
  {
    id: 'balanced',
    title: 'Balanced',
    subtitle: '1440px · ~1.4–1.8 Mbps · crisp everyday clarity up to 18 fps',
    badge: '1440px',
  },
  {
    id: 'crisp',
    title: 'Crisp Text HD',
    subtitle: '1920px Full HD · ~3.4–4.5 Mbps · razor-sharp code & UI text at 24 fps',
    badge: 'Full HD',
  },
];

function formatBitrate(kbps: number): string {
  if (kbps <= 0) return 'Idle';
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)}M`;
  return `${kbps}k`;
}

export const LiveView: React.FC<Props> = ({
  targetWindow,
  windows,
  onSelectWindow,
  screenBounds,
  onBack,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const commandTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamClientRef = useRef<AdaptiveStreamClient | null>(null);
  const vncMountRef = useRef<HTMLDivElement | null>(null);
  const rfbRef = useRef<{
    disconnect: () => void;
    sendCredentials: (creds: { password: string }) => void;
  } | null>(null);

  const router = useRouter();
  const route = useAppRoute();
  const liveRoute = route.page.kind === 'live' ? route.page : null;
  const mode: 'window' | 'desktop' =
    targetWindow && liveRoute?.modeOverride !== 'desktop' ? 'window' : 'desktop';
  const transport: TransportMode = liveRoute?.transport ?? 'adaptive';
  const qualityPref: StreamQualityPref = liveRoute?.quality ?? 'auto';
  const showPickerSheet = route.sheet?.kind === 'live-target';
  const showQualitySheet = route.sheet?.kind === 'live-quality';
  const showVncPasswordSheet = route.sheet?.kind === 'vnc-password';

  const setTransport = (next: TransportMode) => {
    router.updatePageMinor((page) => (page.kind === 'live' ? { ...page, transport: next } : page));
  };
  const setModeOverride = (next: 'window' | 'desktop') => {
    router.updatePageMinor((page) =>
      page.kind === 'live' ? { ...page, modeOverride: next === 'desktop' && page.windowId ? 'desktop' : null } : page,
    );
  };

  const [vncConnected, setVncConnected] = useState(false);
  const [hasFirstFrame, setHasFirstFrame] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [stats, setStats] = useState<StreamStats>({
    connected: false,
    codec: 'connecting',
    tier: 'low',
    tierLabel: 'Adapting',
    health: 'good',
    txKbps: 0,
    fps: 0,
    rttMs: 0,
    width: 0,
    height: 0,
    droppedTotal: 0,
    paused: false,
  });

  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [command, setCommand] = useState('');
  const [sending, setSending] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [displayFrameUrl, setDisplayFrameUrl] = useState<string>('');
  const [vncPasswordInput, setVncPasswordInput] = useState('');

  const touchState = useRef<{
    lastDist: number | null;
    dragging: boolean;
    lastSingle: { x: number; y: number } | null;
    lastTap: number;
  }>({ lastDist: null, dragging: false, lastSingle: null, lastTap: 0 });

  const activeWindowId = mode === 'window' && targetWindow ? targetWindow.id : null;

  // Auto-dismiss transient status pill
  useEffect(() => {
    if (!statusNote) return;
    const t = window.setTimeout(() => setStatusNote(null), 3200);
    return () => window.clearTimeout(t);
  }, [statusNote]);

  // Primary Transport: Low-latency hardware H.264 / adaptive JPEG stream over /ws/stream
  useEffect(() => {
    if (transport !== 'adaptive') return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    setHasFirstFrame(false);
    setStreamError(null);
    let receivedFirst = false;

    const client = new AdaptiveStreamClient({
      canvas,
      windowId: activeWindowId,
      quality: qualityPref,
      zoom: scale,
      onStats: (next) => setStats(next),
      onFirstFrame: () => {
        receivedFirst = true;
        setHasFirstFrame(true);
        setStreamError(null);
      },
      onError: (msg) => {
        setStreamError(msg);
      },
    });
    streamClientRef.current = client;

    // If no frame arrives within 6s (e.g., Screen Recording permission missing on macOS),
    // automatically fall back to compressed HTTP JPEG snapshot polling so the user still sees their screen
    const fallbackWatchdog = window.setTimeout(() => {
      if (!receivedFirst) {
        setStatusNote('Switching to compressed JPEG stream…');
        setTransport('snapshot');
      }
    }, 6000);

    return () => {
      window.clearTimeout(fallbackWatchdog);
      client.destroy();
      streamClientRef.current = null;
    };
    // Intentionally connect once per transport activation; target/quality/zoom update dynamically below!
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transport]);

  // Dynamically switch captured window or full desktop without reconnecting WebSocket
  useEffect(() => {
    if (transport === 'adaptive') {
      streamClientRef.current?.setTarget(activeWindowId);
      setScale(1);
      setPan({ x: 0, y: 0 });
    }
  }, [transport, activeWindowId]);

  // Dynamically update quality preference without reconnecting WebSocket
  useEffect(() => {
    if (transport === 'adaptive') {
      streamClientRef.current?.setQuality(qualityPref);
    }
  }, [transport, qualityPref]);

  // Zoom-aware resolution hint (debounced slightly so pinch gestures stay silky smooth)
  useEffect(() => {
    if (transport !== 'adaptive') return;
    const t = window.setTimeout(() => {
      streamClientRef.current?.setZoom(scale);
    }, 220);
    return () => window.clearTimeout(t);
  }, [transport, scale]);

  // Optional Legacy VNC transport (user-selectable in Stream Quality sheet)
  useEffect(() => {
    if (transport !== 'vnc') return;
    let disposed = false;
    const mount = vncMountRef.current;
    setVncConnected(false);

    const connectVnc = async () => {
      if (!mount) return;
      try {
        const { default: RFB } = await import('@novnc/novnc');
        if (disposed || !mount) return;
        const vncCreds = await api.vncCredentials().catch(() => ({ hasPassword: false, password: '' }));
        if (disposed || !mount) return;
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${proto}//${window.location.host}/ws/vnc`;
        const instance = new RFB(mount, wsUrl, {
          shared: true,
          ...(vncCreds.hasPassword ? { credentials: { password: vncCreds.password } } : {}),
        });
        instance.viewOnly = true;
        instance.scaleViewport = true;
        instance.qualityLevel = qualityPref === 'saver' ? 2 : qualityPref === 'crisp' ? 6 : 4;
        instance.compressionLevel = 6;
        rfbRef.current = instance;

        instance.addEventListener('credentialsrequired', () => {
          if (vncCreds.hasPassword) {
            instance.sendCredentials({ password: vncCreds.password });
          } else if (!disposed) {
            router.openSheet({ kind: 'vnc-password' });
          }
        });
        instance.addEventListener('connect', () => {
          if (!disposed) setVncConnected(true);
        });
        instance.addEventListener('disconnect', () => {
          if (!disposed) {
            setVncConnected(false);
            setStatusNote('VNC disconnected — switched back to Adaptive Stream');
            setTransport('adaptive');
          }
        });
      } catch {
        if (!disposed) {
          setStatusNote('VNC unavailable — using Adaptive Stream');
          setTransport('adaptive');
        }
      }
    };

    void connectVnc();

    return () => {
      disposed = true;
      try {
        rfbRef.current?.disconnect();
      } catch {
        // ignore
      }
      rfbRef.current = null;
    };
  }, [transport, qualityPref]);

  // Auto-zoom VNC viewport to target window bounds when in legacy VNC mode
  useEffect(() => {
    if (transport === 'vnc' && vncConnected && mode === 'window' && targetWindow && containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      const desktopW = Math.max(screenBounds.width || 1440, targetWindow.bounds.x + targetWindow.bounds.width);
      const desktopH = Math.max(screenBounds.height || 900, targetWindow.bounds.y + targetWindow.bounds.height);
      const zoomW = desktopW / Math.max(320, targetWindow.bounds.width);
      const zoomH = desktopH / Math.max(240, targetWindow.bounds.height);
      const zoom = Math.min(3.5, Math.max(1.1, Math.min(zoomW, zoomH)));
      const winCenterX = (targetWindow.bounds.x + targetWindow.bounds.width / 2) / desktopW;
      const winCenterY = (targetWindow.bounds.y + targetWindow.bounds.height / 2) / desktopH;
      const offsetX = (0.5 - winCenterX) * rect.width * zoom;
      const offsetY = (0.5 - winCenterY) * rect.height * zoom;
      setScale(Number(zoom.toFixed(2)));
      setPan({ x: Math.round(offsetX), y: Math.round(offsetY) });
    } else if (transport !== 'adaptive') {
      setScale(1);
      setPan({ x: 0, y: 0 });
    }
  }, [transport, vncConnected, mode, targetWindow, screenBounds]);

  // Compressed JPEG snapshot fallback (only used if native ScreenCaptureKit & ffmpeg both unavailable)
  useEffect(() => {
    if (transport !== 'snapshot') return;
    let active = true;
    let timer: number | undefined;

    const loadNextFrame = () => {
      if (!active) return;
      if (document.visibilityState === 'hidden') {
        timer = window.setTimeout(loadNextFrame, 1200);
        return;
      }
      const winParam = activeWindowId ? `windowId=${encodeURIComponent(activeWindowId)}&` : '';
      const maxDim = qualityPref === 'saver' ? 854 : qualityPref === 'crisp' ? 1920 : 1440;
      const q = qualityPref === 'saver' ? 56 : qualityPref === 'crisp' ? 86 : 74;
      const nextUrl = `/api/live-frame?${winParam}maxDim=${maxDim}&q=${q}&t=${Date.now()}`;
      const started = performance.now();
      const preloader = new Image();
      preloader.onload = () => {
        if (!active) return;
        const elapsed = performance.now() - started;
        setDisplayFrameUrl(nextUrl);
        // Adapt polling pace to actual network speed so slow links never pile up
        const nextDelay = Math.max(350, Math.min(2000, Math.round(elapsed * 0.8)));
        timer = window.setTimeout(loadNextFrame, nextDelay);
      };
      preloader.onerror = () => {
        if (!active) return;
        timer = window.setTimeout(loadNextFrame, 1500);
      };
      preloader.src = nextUrl;
    };

    loadNextFrame();
    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [transport, activeWindowId, qualityPref]);

  const clampPan = (x: number, y: number, currentScale: number) => {
    const maxOffset = Math.max(0, (currentScale - 1) * 240 + 60);
    return {
      x: Math.max(-maxOffset, Math.min(maxOffset, x)),
      y: Math.max(-maxOffset, Math.min(maxOffset, y)),
    };
  };

  const resetZoom = () => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  };

  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      touchState.current.lastDist = Math.hypot(dx, dy);
      touchState.current.dragging = false;
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - touchState.current.lastTap < 280) {
        if (scale > 1.15) {
          resetZoom();
        } else {
          setScale(2.2);
        }
        touchState.current.lastTap = 0;
        return;
      }
      touchState.current.lastTap = now;
      touchState.current.dragging = true;
      touchState.current.lastSingle = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }
  };

  const onTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length === 2 && touchState.current.lastDist) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      const ratio = dist / touchState.current.lastDist;
      touchState.current.lastDist = dist;
      setScale((s) => Math.min(4, Math.max(1, Number((s * ratio).toFixed(2)))));
    } else if (e.touches.length === 1 && touchState.current.dragging && touchState.current.lastSingle) {
      const dx = e.touches[0].clientX - touchState.current.lastSingle.x;
      const dy = e.touches[0].clientY - touchState.current.lastSingle.y;
      touchState.current.lastSingle = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      setPan((p) => clampPan(p.x + dx, p.y + dy, scale));
    }
  };

  const onTouchEnd = () => {
    touchState.current.lastDist = null;
    touchState.current.dragging = false;
    touchState.current.lastSingle = null;
  };

  const handleLiveCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!command.trim() || sending) return;
    setSending(true);
    setStatusNote(null);
    try {
      if (targetWindow && mode === 'window') {
        await api.relayToWindow(targetWindow.id, command.trim(), true);
        setStatusNote(`Sent to ${targetWindow.app}`);
      } else {
        await api.sendChat(command.trim(), 'general', true);
        setStatusNote('Steward executed command');
      }
      setCommand('');
      if (commandTextareaRef.current) {
        commandTextareaRef.current.style.height = 'auto';
      }
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setSending(false);
    }
  };

  const handleSubmitVncPassword = (e: React.FormEvent) => {
    e.preventDefault();
    if (vncPasswordInput && rfbRef.current) {
      rfbRef.current.sendCredentials({ password: vncPasswordInput });
      setVncPasswordInput('');
      router.closeSheet();
    } else if (liveRoute) {
      router.navigatePage({ ...liveRoute, transport: 'adaptive' });
    } else {
      router.closeSheet();
    }
  };

  const activeTitle = mode === 'window' && targetWindow ? targetWindow.app : 'Full Desktop';

  const healthDotClass =
    transport === 'vnc'
      ? vncConnected
        ? 'bg-emerald-400 animate-pulse'
        : 'bg-amber-400 animate-pulse'
      : transport === 'snapshot'
        ? 'bg-sky-400 animate-pulse'
        : !stats.connected
          ? 'bg-amber-400 animate-pulse'
          : stats.health === 'poor'
            ? 'bg-rose-400 animate-pulse'
            : stats.health === 'fair'
              ? 'bg-amber-400 animate-pulse'
              : 'bg-emerald-400 animate-pulse';

  const codecLabel =
    stats.codec === 'hevc' ? 'HEVC' : stats.codec === 'h264' ? 'H.264' : 'JPEG';

  const pillLabel =
    transport === 'vnc'
      ? vncConnected
        ? 'VNC'
        : 'VNC…'
      : transport === 'snapshot'
        ? 'JPEG'
        : !stats.connected
          ? 'Connecting'
          : `${codecLabel} · ${formatBitrate(stats.txKbps)}`;

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-slate-950 dark:bg-black">
      {/* Clean Mobile Top Toolbar */}
      <div className="safe-top shrink-0 px-3 pb-2 bg-white border-b border-slate-200/70 dark:bg-[#0b0d12] dark:border-white/[0.06] flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label="Back to Glance"
              className="w-11 h-11 -ml-1 rounded-xl active:bg-slate-100 text-slate-700 dark:active:bg-white/[0.08] dark:text-slate-200 active:scale-95 flex items-center justify-center shrink-0 transition"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => router.openSheet({ kind: 'live-target' })}
            className="h-11 px-3 rounded-xl bg-slate-100 border border-slate-200/90 active:bg-slate-200 dark:bg-[#161b24] dark:border-white/[0.09] dark:active:bg-[#1e2532] active:scale-[0.98] flex items-center gap-2 min-w-0 max-w-full transition"
          >
            <Monitor className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="text-[14px] font-semibold text-slate-950 dark:text-white truncate">{activeTitle}</span>
            <ChevronDown className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
          </button>
        </div>

        {/* Tappable Live Stream Quality & Network Stats Pill (44px tap target) */}
        <button
          type="button"
          onClick={() => router.openSheet({ kind: 'live-quality' })}
          aria-label="Stream quality and network stats"
          className="h-11 px-3 rounded-xl bg-slate-100 border border-slate-200/90 active:bg-slate-200 dark:bg-white/[0.05] dark:border-white/[0.09] dark:active:bg-white/[0.12] active:scale-95 flex items-center gap-2 shrink-0 transition"
        >
          <span className={`w-2 h-2 rounded-full shrink-0 ${healthDotClass}`} />
          <span className="text-[12px] font-semibold text-slate-800 dark:text-slate-200 tabular-nums whitespace-nowrap">
            {pillLabel}
          </span>
        </button>
      </div>

      {/* Pinch-to-zoom Live Canvas */}
      <div
        ref={containerRef}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        className="flex-1 min-h-0 relative overflow-hidden bg-black flex items-center justify-center touch-none"
      >
        <div
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
            transformOrigin: 'center center',
          }}
          className="w-full h-full flex items-center justify-center transition-transform duration-75"
        >
          {/* Adaptive Hardware H.264 / WS-JPEG Canvas */}
          <canvas
            ref={canvasRef}
            className={`max-w-full max-h-full object-contain select-none pointer-events-none ${
              transport === 'adaptive' && hasFirstFrame ? 'block' : 'hidden'
            }`}
          />

          {/* Legacy VNC Mount */}
          <div
            ref={vncMountRef}
            className={`w-full h-full ${transport === 'vnc' ? 'block' : 'hidden'}`}
          />

          {/* Snapshot JPEG Fallback */}
          {transport === 'snapshot' && displayFrameUrl && (
            <img
              src={displayFrameUrl}
              alt="Live host screen"
              className="max-w-full max-h-full object-contain select-none pointer-events-none"
            />
          )}

          {/* Loading State */}
          {((transport === 'adaptive' && !hasFirstFrame) ||
            (transport === 'snapshot' && !displayFrameUrl)) && (
            <div className="flex flex-col items-center gap-2.5 text-slate-400 px-6 text-center">
              <Loader2 className="w-6 h-6 animate-spin text-emerald-400" />
              <span className="text-[13px] font-medium text-slate-300">
                {streamError ? 'Starting fallback stream…' : 'Starting low-latency stream…'}
              </span>
              {streamError && (
                <span className="text-[12px] text-amber-300/90 max-w-[280px] leading-snug">
                  {streamError}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Status Feedback Pill */}
        {statusNote && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 px-3.5 py-1.5 rounded-full bg-[#11151e]/95 border border-emerald-500/35 text-[13px] font-medium text-emerald-200 shadow-xl whitespace-nowrap max-w-[90%] truncate">
            {statusNote}
          </div>
        )}

        {/* Floating Thumb-Friendly Zoom & Crop Controls (44px hit targets) */}
        <div className="absolute bottom-3 right-3 flex items-center gap-1 p-1 rounded-2xl bg-[#0b0f16]/88 backdrop-blur-md border border-white/[0.12] shadow-xl">
          {targetWindow && (
            <button
              type="button"
              onClick={() => setModeOverride(mode === 'window' ? 'desktop' : 'window')}
              aria-label={mode === 'window' ? 'Show full desktop' : 'Crop to window'}
              className="h-11 px-2.5 rounded-xl active:bg-white/10 active:scale-95 text-slate-200 text-[12px] font-semibold flex items-center gap-1 transition"
            >
              {mode === 'window' ? <Maximize2 className="w-4 h-4" /> : <Minimize2 className="w-4 h-4" />}
              <span>{mode === 'window' ? 'Full' : 'Win'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(1, Number((s - 0.4).toFixed(2))))}
            aria-label="Zoom out"
            className="w-11 h-11 rounded-xl active:bg-white/10 active:scale-95 flex items-center justify-center text-slate-200 transition"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={resetZoom}
            aria-label="Reset zoom"
            className="h-11 px-2 rounded-xl active:bg-white/10 active:scale-95 text-[12px] font-semibold text-slate-200 tabular-nums flex items-center gap-1 transition"
          >
            {scale > 1.05 ? <RotateCcw className="w-3.5 h-3.5 text-emerald-400" /> : null}
            <span>{scale.toFixed(1)}×</span>
          </button>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(4, Number((s + 0.4).toFixed(2))))}
            aria-label="Zoom in"
            className="w-11 h-11 rounded-xl active:bg-white/10 active:scale-95 flex items-center justify-center text-slate-200 transition"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Bottom Live Command Bar */}
      <form
        onSubmit={handleLiveCommand}
        className="shrink-0 safe-bottom px-3.5 py-2.5 bg-white/95 border-t border-slate-200/70 dark:bg-[#0b0d12]/95 dark:border-white/[0.06] backdrop-blur-xl flex items-end gap-2"
      >
        <textarea
          ref={commandTextareaRef}
          rows={1}
          value={command}
          onChange={(e) => {
            setCommand(e.target.value);
            e.currentTarget.style.height = 'auto';
            e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 120)}px`;
          }}
          enterKeyHint="enter"
          placeholder={
            targetWindow && mode === 'window'
              ? `Tell Steward to act in ${targetWindow.app}…`
              : 'Tell Steward to act on screen…'
          }
          className="flex-1 min-h-[44px] max-h-[120px] rounded-2xl bg-slate-100 border border-slate-300/90 px-4 py-2.5 text-[16px] leading-snug text-slate-950 placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:bg-[#161b24] dark:border-white/[0.1] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500 resize-none"
        />
        <button
          type="submit"
          disabled={sending || !command.trim()}
          aria-label="Send live command"
          className="w-11 h-11 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-95 disabled:opacity-35 flex items-center justify-center shrink-0 transition"
        >
          {sending ? <Loader2 className="w-5 h-5 animate-spin" /> : <Send className="w-5 h-5" />}
        </button>
      </form>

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
            onClick={() => {
              onSelectWindow(null);
            }}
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
                    setStatusNote(`Switching to ${w.app}…`);
                    void api
                      .focusWindow(w.id, { captureScreenshot: false, readOutput: false })
                      .then(() => setStatusNote(`Switched to ${w.app}`))
                      .catch((err) =>
                        setStatusNote(err instanceof Error ? err.message : `Could not focus ${w.app}`),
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
        subtitle="Google Meet-style adaptive video for low bandwidth"
      >
        <div className="space-y-4">
          {/* Live Telemetry Summary Strip */}
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-2xl bg-slate-50 border border-slate-200/90 dark:bg-[#161b24] dark:border-white/[0.08] p-3">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-slate-600 dark:text-slate-400">
                <Gauge className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>Bandwidth</span>
              </div>
              <div className="text-[16px] font-bold text-slate-950 dark:text-white tabular-nums mt-1">
                {transport === 'adaptive' ? `${stats.txKbps} kbps` : transport === 'vnc' ? 'VNC' : 'JPEG'}
              </div>
              <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5 truncate">
                {transport === 'adaptive' ? stats.tierLabel : 'Fallback'}
              </div>
            </div>

            <div className="rounded-2xl bg-slate-50 border border-slate-200/90 dark:bg-[#161b24] dark:border-white/[0.08] p-3">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-slate-600 dark:text-slate-400">
                <Wifi className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                <span>Latency</span>
              </div>
              <div className="text-[16px] font-bold text-slate-950 dark:text-white tabular-nums mt-1">
                {transport === 'adaptive' && stats.rttMs > 0 ? `${stats.rttMs} ms` : '—'}
              </div>
              <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5">
                {stats.health === 'good' ? 'Smooth' : stats.health === 'fair' ? 'Adapting' : 'Congested'}
              </div>
            </div>

            <div className="rounded-2xl bg-slate-50 border border-slate-200/90 dark:bg-[#161b24] dark:border-white/[0.08] p-3">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-slate-600 dark:text-slate-400">
                <Activity className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400" />
                <span>Video</span>
              </div>
              <div className="text-[16px] font-bold text-slate-950 dark:text-white tabular-nums mt-1">
                {transport === 'adaptive' ? `${stats.fps} fps` : '—'}
              </div>
              <div className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5 tabular-nums truncate">
                {stats.width > 0 ? `${stats.width}×${stats.height}` : stats.codec}
              </div>
            </div>
          </div>

          {/* Quality Mode Cards */}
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
                      router.navigatePage({ ...liveRoute, quality: opt.id, transport: 'adaptive' });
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

          {/* Transport Switcher */}
          <div className="space-y-2 pt-1 border-t border-slate-200/70 dark:border-white/[0.06]">
            <div className="text-[13px] font-semibold text-slate-600 dark:text-[#9ba3b4] px-1">
              Transport Engine
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  if (liveRoute) {
                    router.navigatePage({ ...liveRoute, transport: 'adaptive' });
                  } else {
                    router.closeSheet();
                  }
                }}
                className={`min-h-[48px] px-3 py-2.5 rounded-2xl border text-[13px] font-semibold transition active:scale-95 ${
                  transport === 'adaptive'
                    ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-emerald-200'
                    : 'bg-slate-50 border-slate-200 text-slate-700 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-300'
                }`}
              >
                Adaptive HEVC/H.264
              </button>
              <button
                type="button"
                onClick={() => {
                  if (liveRoute) {
                    router.navigatePage({ ...liveRoute, transport: 'vnc' });
                  } else {
                    router.closeSheet();
                  }
                }}
                className={`min-h-[48px] px-3 py-2.5 rounded-2xl border text-[13px] font-semibold transition active:scale-95 ${
                  transport === 'vnc'
                    ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-emerald-200'
                    : 'bg-slate-50 border-slate-200 text-slate-700 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-300'
                }`}
              >
                Legacy VNC
              </button>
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
        <form onSubmit={handleSubmitVncPassword} className="space-y-4">
          <input
            type="password"
            value={vncPasswordInput}
            onChange={(e) => setVncPasswordInput(e.target.value)}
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
    </div>
  );
};
