import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronDown, Ellipsis, Laptop, Loader2, Maximize, Mic, Minimize, Minus, Monitor,
  Plus, Send, Terminal,
} from 'lucide-react';
import { api } from '../api';
import { type LiveTransportOption, useAppRoute, useRouter } from '../router';
import { reconcileStreamStats } from '../stateSync';
import { AdaptiveStreamClient, type StreamQualityPref, type StreamStats } from '../streamClient';
import { DEFAULT_LIVE_CONFIG, type LiveConfig, type OverlayAnnotation, type WindowEntry } from '../types';
import { BottomSheet } from './BottomSheet';
import { ClearOverlaysPill, LiveOverlayLayer } from './LiveOverlayLayer';
import { LiveViewSheets } from './LiveViewSheets';

const EMPTY_OVERLAYS: OverlayAnnotation[] = [];
const toolButton = 'flex size-11 shrink-0 items-center justify-center rounded-full active:scale-95 active:bg-slate-500/10';

interface Props {
  targetWindow: WindowEntry | null;
  windows: WindowEntry[];
  onSelectWindow: (win: WindowEntry | null) => void;
  screenBounds: { width: number; height: number };
  overlays?: OverlayAnnotation[];
  onClearOverlays?: () => void;
  liveConfig?: LiveConfig;
  hostname?: string;
  running: boolean;
  paused: boolean;
  onNotify: (title: string, body: string) => void;
}

export const LiveView: React.FC<Props> = React.memo(({
  targetWindow,
  windows,
  onSelectWindow,
  screenBounds,
  overlays = EMPTY_OVERLAYS,
  onClearOverlays,
  liveConfig = DEFAULT_LIVE_CONFIG,
  hostname,
  running,
  paused,
  onNotify,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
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
  const transport: LiveTransportOption = liveRoute?.transport ?? 'adaptive';
  const streaming = transport === 'adaptive' || transport === 'ws';
  const qualityPref: StreamQualityPref = liveRoute?.quality ?? 'auto';
  const showPickerSheet = route.sheet?.kind === 'live-target';
  const showQualitySheet = route.sheet?.kind === 'live-quality';
  const showVncPasswordSheet = route.sheet?.kind === 'vnc-password';

  const setTransport = (next: LiveTransportOption) => {
    router.updatePageMinor((page) => (page.kind === 'live' ? { ...page, transport: next } : page));
  };
  const [vncConnected, setVncConnected] = useState(false);
  const [hasFirstFrame, setHasFirstFrame] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [stats, setStats] = useState<StreamStats>({
    delivery: 'ws',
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
  const [expanded, setExpanded] = useState(false);
  const [relayTarget, setRelayTarget] = useState<string | null>(null);
  const [command, setCommand] = useState('');
  const [sending, setSending] = useState(false);
  const setStatusNote = useCallback((note: string) => onNotify(note, ''), [onNotify]);
  const [displayFrameUrl, setDisplayFrameUrl] = useState<string>('');
  const [vncPasswordInput, setVncPasswordInput] = useState('');

  const canRelay = mode === 'window' && !running && !paused && !liveConfig.handsFreeVoice;

  const suppressTap = useRef(false);
  const touchState = useRef<{
    lastDist: number | null;
    dragging: boolean;
    lastSingle: { x: number; y: number } | null;
    lastTap: number;
  }>({ lastDist: null, dragging: false, lastSingle: null, lastTap: 0 });

  const activeWindowId = mode === 'window' && targetWindow ? targetWindow.id : null;
  const targetWindowRef = useRef(targetWindow);
  targetWindowRef.current = targetWindow;
  const screenBoundsRef = useRef(screenBounds);
  screenBoundsRef.current = screenBounds;

  useEffect(() => {
    setRelayTarget(null);
    setCommand('');
  }, [activeWindowId]);

  // Both delivery paths share the control socket and the same gesture surface.
  useEffect(() => {
    if (!streaming) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    setHasFirstFrame(false);
    setStreamError(null);
    let receivedFirst = false;
    let hasExplicitBackendError = false;
    let startupElapsed = false;
    const checkStartup = () => {
      if (startupElapsed && !receivedFirst && hasExplicitBackendError) {
        setStatusNote('Switching to JPEG snapshots…');
        setTransport('snapshot');
      }
    };

    const client = new AdaptiveStreamClient({
      canvas,
      video: videoRef.current,
      forceWebSocket: transport === 'ws',
      windowId: activeWindowId,
      quality: qualityPref,
      zoom: scale,
      onStats: (next) => setStats((prev) => reconcileStreamStats(prev, next)),
      onFirstFrame: () => {
        receivedFirst = true;
        setHasFirstFrame(true);
        setStreamError(null);
      },
      onError: (msg) => {
        hasExplicitBackendError = true;
        setStreamError(msg);
        checkStartup();
      },
    });
    streamClientRef.current = client;

    const fallbackWatchdog = window.setTimeout(() => {
      startupElapsed = true;
      checkStartup();
    }, 12000);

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
    if (streaming) {
      streamClientRef.current?.setTarget(activeWindowId);
    }
    if (transport !== 'vnc') {
      setScale(1);
      setPan({ x: 0, y: 0 });
    }
  }, [transport, activeWindowId]);

  // Dynamically update quality preference without reconnecting WebSocket
  useEffect(() => {
    if (streaming) {
      streamClientRef.current?.setQuality(qualityPref);
    }
  }, [transport, qualityPref]);

  // Zoom-aware resolution hint (debounced slightly so pinch gestures stay silky smooth)
  useEffect(() => {
    if (!streaming) return;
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

  // Background window updates must preserve manual zoom and pan.
  useEffect(() => {
    if (transport !== 'vnc') return;
    const win = targetWindowRef.current;
    const bounds = screenBoundsRef.current;
    if (vncConnected && mode === 'window' && win && containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      const desktopW = Math.max(bounds.width || 1440, win.bounds.x + win.bounds.width);
      const desktopH = Math.max(bounds.height || 900, win.bounds.y + win.bounds.height);
      const zoomW = desktopW / Math.max(320, win.bounds.width);
      const zoomH = desktopH / Math.max(240, win.bounds.height);
      const zoom = Math.min(3.5, Math.max(1.1, Math.min(zoomW, zoomH)));
      const winCenterX = (win.bounds.x + win.bounds.width / 2) / desktopW;
      const winCenterY = (win.bounds.y + win.bounds.height / 2) / desktopH;
      const offsetX = (0.5 - winCenterX) * rect.width * zoom;
      const offsetY = (0.5 - winCenterY) * rect.height * zoom;
      setScale(Number(zoom.toFixed(2)));
      setPan({ x: Math.round(offsetX), y: Math.round(offsetY) });
    } else {
      setScale(1);
      setPan({ x: 0, y: 0 });
    }
  }, [transport, vncConnected, mode, activeWindowId]);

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
    const width = containerRef.current?.clientWidth ?? 0;
    const height = containerRef.current?.clientHeight ?? 0;
    const maxX = (currentScale - 1) * width / 2;
    const maxY = (currentScale - 1) * height / 2;
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y)),
    };
  };

  const resetZoom = () => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  };

  const onTouchStart = (e: React.TouchEvent) => {
    suppressTap.current = e.touches.length > 1;
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      touchState.current.lastDist = Math.hypot(dx, dy);
      touchState.current.dragging = false;
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (expanded && now - touchState.current.lastTap < 280) {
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
    suppressTap.current = true;
    if (e.touches.length === 2 && touchState.current.lastDist) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      const ratio = dist / touchState.current.lastDist;
      touchState.current.lastDist = dist;
      const next = Math.min(4, Math.max(1, Number((scale * ratio).toFixed(2))));
      setScale(next);
      setPan((prev) => clampPan(prev.x, prev.y, next));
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

  const sendDirect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canRelay || !targetWindow || targetWindow.id !== relayTarget || !command.trim() || sending) return;
    setSending(true);
    try {
      await api.relayToWindow(targetWindow.id, command.trim(), true);
      setStatusNote(`Typed into ${targetWindow.app}`);
      setCommand('');
      setRelayTarget(null);
    } catch (error) {
      onNotify('Typing failed', error instanceof Error ? error.message : targetWindow.app);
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

  const ready = streaming ? stats.connected && hasFirstFrame && !stats.paused
    : transport === 'vnc' ? vncConnected : Boolean(displayFrameUrl);
  const label = !ready ? (hasFirstFrame && streaming ? 'Reconnecting' : 'Connecting')
    : transport === 'snapshot' ? 'Snapshots' : 'Live';
  const activeTitle = mode === 'window' && targetWindow ? targetWindow.app : 'Desktop';
  const showPicker = () => router.openSheet({ kind: 'live-target' });
  const toggleExpanded = () => {
    if (!expanded && scale === 1) setScale(1.7);
    if (expanded) setPan((prev) => clampPan(prev.x, prev.y, scale));
    setExpanded((prev) => !prev);
  };
  const changeZoom = (step: number) => {
    const next = Math.min(4, Math.max(1, Number((scale + step).toFixed(2))));
    if (next === 1) return resetZoom();
    setPan((prev) => clampPan(prev.x, prev.y, next));
    setScale(next);
  };

  return (
    <section
      aria-label="Live view"
      className={`flex flex-col border-b border-slate-950/8 bg-(--surface-canvas) text-slate-950 dark:border-white/10 dark:text-white ${
        expanded ? 'fixed inset-0 z-40 mx-auto max-w-[430px] safe-bottom' : 'shrink-0 px-3'
      }`}
    >
      <header className="safe-top flex shrink-0 items-center gap-1 px-1 pb-1 group-data-[toast]/shell:invisible">
        <button type="button" onClick={showPicker}
          className="mr-auto flex h-11 min-w-0 items-center gap-2 rounded-xl text-[17px] font-semibold tracking-tight active:opacity-60">
          <Laptop className="size-[22px] shrink-0" />
          <span className="truncate">{hostname?.replace(/\.local$/i, '') || 'Live view'}</span>
          <ChevronDown className="size-4 shrink-0 opacity-60" />
        </button>
        {expanded && liveConfig.handsFreeVoice && <Mic aria-label="Hands-free mode" className="size-4 text-emerald-500" />}
        <button type="button" onClick={() => router.openSheet({ kind: 'live-quality' })}
          aria-label="Stream quality and network stats"
          className="flex h-11 shrink-0 items-center gap-2 rounded-xl text-[13px] font-medium active:opacity-60">
          <span className={`flex items-center gap-1.5 ${ready ? 'text-emerald-700 dark:text-[#57e5b2]' : 'text-amber-700 dark:text-amber-300'}`}>
            <span className="size-2 rounded-full bg-current" />
            {label}
          </span>
          {ready && streaming && stats.rttMs > 0 && (
            <span className="border-l border-slate-950/10 pl-2 tabular-nums text-slate-600 dark:border-white/15 dark:text-slate-400">
              {Math.round(stats.rttMs)} ms
            </span>
          )}
        </button>
        <button type="button" onClick={() => router.openSheet({ kind: 'live-speed' })}
          aria-label="Co-pilot speed and live controls" className={toolButton}>
          <Ellipsis className="size-5" />
        </button>
      </header>

      <div
        ref={containerRef}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        className={`relative flex min-h-0 touch-none items-center justify-center overflow-hidden bg-black ${
          expanded ? 'flex-1' : 'w-full aspect-[8/5] max-h-[34dvh] rounded-[min(3.5vw,15px)] group-data-[compact]/shell:max-h-[min(28dvh,140px)]'
        }`}
      >
        <div
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
            transformOrigin: 'center center',
          }}
          className="w-full h-full flex items-center justify-center transition-transform duration-75"
        >
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            className={`max-w-full max-h-full object-contain select-none pointer-events-none ${
              streaming && stats.delivery === 'webrtc' && hasFirstFrame ? 'block' : 'absolute opacity-0'
            }`}
          />
          <canvas
            ref={canvasRef}
            className={`max-w-full max-h-full object-contain select-none pointer-events-none ${
              streaming && stats.delivery === 'ws' && hasFirstFrame ? 'block' : 'hidden'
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

          {/* Synchronized "Show vs. Do" Vector Annotations */}
          {liveConfig.annotationsEnabled && (
            <LiveOverlayLayer
              annotations={overlays}
              mode={mode}
              targetWindow={targetWindow}
              screenBounds={screenBounds}
              streamWidth={stats.width}
              streamHeight={stats.height}
            />
          )}

          {/* Loading State */}
          {((streaming && !hasFirstFrame) ||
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

        {!expanded && (
          <button type="button" aria-label="Enlarge live screen" onClick={(e) => { if (!e.detail || !suppressTap.current) toggleExpanded(); }}
            className="absolute inset-0 min-h-11 min-w-11 active:bg-white/5" />
        )}
        {liveConfig.annotationsEnabled && (
          <ClearOverlaysPill annotations={overlays} onClear={onClearOverlays} />
        )}
      </div>

      <div className="flex h-12 shrink-0 items-center text-sm font-medium text-slate-600 dark:text-[#a2a9b5]">
        <button type="button" onClick={showPicker} aria-label="Choose live view target"
          className="mr-auto flex h-11 min-w-11 items-center gap-1.5 rounded-xl px-1 active:bg-slate-500/10">
          <Monitor className="size-[18px] shrink-0" />
          <span className="truncate">{activeTitle}</span>
          <ChevronDown className="size-4 shrink-0" />
        </button>
        {canRelay && targetWindow && (
          <button type="button" aria-label={`Type directly into ${targetWindow.app}`}
            onClick={() => setRelayTarget(targetWindow.id)} className={toolButton}>
            <Terminal className="size-[18px]" />
          </button>
        )}
        <button type="button" aria-label="Zoom out" onClick={() => changeZoom(-0.5)} className={toolButton}>
          <Minus className="size-[18px]" />
        </button>
        <button type="button" aria-label="Reset zoom" onClick={resetZoom}
          className={`${toolButton} tabular-nums text-slate-950 dark:text-white`}>
          {Number(scale.toFixed(1))}×
        </button>
        <button type="button" aria-label="Zoom in" onClick={() => changeZoom(0.5)} className={toolButton}>
          <Plus className="size-[18px]" />
        </button>
        <button type="button" aria-label={expanded ? 'Exit full screen' : 'Open full screen'}
          onClick={toggleExpanded} className={`${toolButton} text-slate-950 dark:text-white`}>
          {expanded ? <Minimize className="size-5" /> : <Maximize className="size-5" />}
        </button>
      </div>

      <BottomSheet open={Boolean(targetWindow && relayTarget === targetWindow.id)}
        onClose={() => setRelayTarget(null)} title={`Type into ${targetWindow?.app}`}
        subtitle="Send text directly to this window and press Return.">
        <form onSubmit={sendDirect} className="flex items-end gap-2">
          <textarea name="relay" rows={1} inputMode="text" autoComplete="off" enterKeyHint="enter"
            aria-label="Text to type directly" placeholder="Type directly…" value={command}
            disabled={sending}
            onChange={(e) => {
              setCommand(e.target.value);
              e.target.style.height = 'auto';
              e.target.style.height = `${e.target.scrollHeight}px`;
            }}
            className="max-h-32 min-h-11 min-w-0 flex-1 resize-none rounded-2xl bg-(--surface-2) px-4 py-2.5 text-base text-slate-950 dark:text-white" />
          <button type="submit" aria-label="Send to window" disabled={!canRelay || sending || !command.trim()}
            className={`${toolButton} bg-emerald-700 text-white disabled:opacity-40 dark:bg-[#57e5b2] dark:text-slate-950`}>
            {sending ? <Loader2 className="size-5 animate-spin" /> : <Send className="size-5" />}
          </button>
        </form>
      </BottomSheet>

      <LiveViewSheets
        showPickerSheet={showPickerSheet}
        showQualitySheet={showQualitySheet}
        showVncPasswordSheet={showVncPasswordSheet}
        mode={mode}
        targetWindow={targetWindow}
        windows={windows}
        onSelectWindow={onSelectWindow}
        onStatusNote={setStatusNote}
        transport={transport}
        qualityPref={qualityPref}
        stats={stats}
        liveRoute={liveRoute}
        vncPasswordInput={vncPasswordInput}
        onChangeVncPassword={setVncPasswordInput}
        onSubmitVncPassword={handleSubmitVncPassword}
      />
    </section>
  );
});
LiveView.displayName = 'LiveView';
