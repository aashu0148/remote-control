import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  Loader2,
  Maximize2,
  Mic,
  Minimize2,
  Monitor,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Terminal,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api } from '../api';
import { type LiveTransportOption, useAppRoute, useRouter } from '../router';
import { reconcileStreamStats } from '../stateSync';
import { AdaptiveStreamClient, type StreamQualityPref, type StreamStats } from '../streamClient';
import { DEFAULT_LIVE_CONFIG, type ChatRunState, type LiveConfig, type OverlayAnnotation, type WindowEntry } from '../types';
import { HandsFreeVoiceDock, useHandsFreeVoice } from './HandsFreeVoiceDock';
import { ClearOverlaysPill, LiveOverlayLayer } from './LiveOverlayLayer';
import { LiveViewSheets } from './LiveViewSheets';
import {
  isVoiceStopCommand,
  useVoiceInput,
  VoiceMicButton,
  VoiceRecordingPill,
} from './VoiceInputButton';

interface Props {
  targetWindow: WindowEntry | null;
  windows: WindowEntry[];
  onSelectWindow: (win: WindowEntry | null) => void;
  screenBounds: { width: number; height: number };
  overlays?: OverlayAnnotation[];
  onClearOverlays?: () => void;
  liveConfig?: LiveConfig;
  activeRun?: ChatRunState | null;
  onStopRun?: () => Promise<void> | void;
  voiceEnabled?: boolean;
  isPaused?: boolean;
  handsFreeMuted?: boolean;
  onHandsFreeMutedChange?: (muted: boolean) => void;
  onOpenVoiceSetup?: () => void;
  onBack?: () => void;
}

type TransportMode = LiveTransportOption;

function formatBitrate(kbps: number): string {
  if (kbps <= 0) return 'Idle';
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)}M`;
  return `${kbps}k`;
}

export const LiveView: React.FC<Props> = React.memo(({
  targetWindow,
  windows,
  onSelectWindow,
  screenBounds,
  overlays = [],
  onClearOverlays,
  liveConfig = DEFAULT_LIVE_CONFIG,
  activeRun = null,
  onStopRun,
  voiceEnabled = false,
  isPaused = false,
  handsFreeMuted,
  onHandsFreeMutedChange,
  onOpenVoiceSetup,
  onBack,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const commandTextareaRef = useRef<HTMLTextAreaElement | null>(null);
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
  const transport: TransportMode = liveRoute?.transport ?? 'adaptive';
  const streaming = transport === 'adaptive' || transport === 'ws';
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
  const [command, setCommand] = useState('');
  const [commandTarget, setCommandTarget] = useState<'steward' | 'direct'>('steward');
  const [sending, setSending] = useState(false);
  const [stoppingRun, setStoppingRun] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [displayFrameUrl, setDisplayFrameUrl] = useState<string>('');
  const [vncPasswordInput, setVncPasswordInput] = useState('');

  const isStewardRunning = Boolean(activeRun && activeRun.status === 'running');

  useEffect(() => {
    if (!isStewardRunning) {
      setStoppingRun(false);
    }
  }, [isStewardRunning]);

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

  // Auto-dismiss transient status pill
  useEffect(() => {
    if (!statusNote) return;
    const t = window.setTimeout(() => setStatusNote(null), 3200);
    return () => window.clearTimeout(t);
  }, [statusNote]);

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

  const dispatchLiveText = async (
    rawText: string,
    opts?: { forceSteward?: boolean; skipBusyGuard?: boolean },
  ) => {
    const trimmed = rawText.trim();
    if (!trimmed || (!opts?.skipBusyGuard && sending)) return;
    if (isStewardRunning && isVoiceStopCommand(trimmed) && onStopRun) {
      setStoppingRun(true);
      try {
        await onStopRun();
        setStatusNote('Stopped Steward');
      } finally {
        setStoppingRun(false);
      }
      return;
    }

    setSending(true);
    setStatusNote(null);
    try {
      const useDirectRelay = Boolean(
        !opts?.forceSteward &&
          targetWindow &&
          mode === 'window' &&
          commandTarget === 'direct' &&
          !isStewardRunning,
      );
      if (useDirectRelay && targetWindow) {
        await api.relayToWindow(targetWindow.id, trimmed, true);
        setStatusNote(`Typed into ${targetWindow.app}`);
      } else {
        const res = await api.sendChat(trimmed, 'general', true, true, {
          clientContext: {
            activeTab: 'now',
            route: '/live',
            liveViewWindowId: targetWindow?.id,
            lastViewedWindowId: targetWindow?.id,
          },
        });
        if (
          opts?.forceSteward &&
          'queued' in res &&
          res.queued &&
          res.queueItem?.id &&
          Array.isArray(res.queue) &&
          res.queue.length === 1
        ) {
          await api.sendQueuedChatNow(res.queueItem.id, 'general').catch(() => null);
        }
        setStatusNote(isStewardRunning ? 'Steering Steward live…' : 'Steward acting on screen…');
      }
      if (!opts?.forceSteward) {
        setCommand('');
        if (commandTextareaRef.current) {
          commandTextareaRef.current.style.height = 'auto';
        }
      }
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setSending(false);
    }
  };

  const handleLiveCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    await dispatchLiveText(command);
  };

  const handleStopSteward = async () => {
    if (!onStopRun || stoppingRun) return;
    setStoppingRun(true);
    try {
      await onStopRun();
      setStatusNote('Stopping Steward…');
    } catch (err) {
      setStoppingRun(false);
      setStatusNote(err instanceof Error ? err.message : 'Could not stop Steward');
    }
  };

  const isHandsFree = Boolean(liveConfig.handsFreeVoice);
  const [localHandsFreeMuted, setLocalHandsFreeMuted] = useState(false);
  const effectiveHandsFreeMuted = handsFreeMuted ?? localHandsFreeMuted;
  const setEffectiveHandsFreeMuted = onHandsFreeMutedChange ?? setLocalHandsFreeMuted;
  const handsFreeChainRef = useRef<Promise<void>>(Promise.resolve());
  const liveVoiceRef = useRef<(t: string) => Promise<void>>(async () => undefined);
  liveVoiceRef.current = async (text: string) => {
    if (isStewardRunning && isVoiceStopCommand(text)) {
      await handleStopSteward();
      return;
    }
    await dispatchLiveText(text, { forceSteward: true, skipBusyGuard: true });
  };

  const voice = useVoiceInput({
    enabled: voiceEnabled && !isHandsFree,
    autoFinishOnSilence: false,
    onTranscript: (text) => {
      if (isStewardRunning && isVoiceStopCommand(text)) {
        void handleStopSteward();
        return;
      }
      setCommand((prev) => {
        const trimmed = prev.trimEnd();
        return trimmed ? `${trimmed} ${text}` : text;
      });
      window.requestAnimationFrame(() => {
        const el = commandTextareaRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
        el.focus();
      });
    },
    onError: (msg) => setStatusNote(msg),
  });

  const handsFree = useHandsFreeVoice({
    active: isHandsFree && voiceEnabled && !isPaused,
    muted: effectiveHandsFreeMuted,
    onMutedChange: setEffectiveHandsFreeMuted,
    onUtterance: (text) => {
      handsFreeChainRef.current = handsFreeChainRef.current
        .then(() => liveVoiceRef.current(text))
        .catch(() => undefined);
    },
    onError: (msg) => setStatusNote(msg),
  });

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
          : `${stats.delivery === 'webrtc' ? 'UDP' : 'WS'} · ${codecLabel} · ${formatBitrate(stats.txKbps)}`;

  const speedShortLabel =
    liveConfig.modelSpeed === 'fast'
      ? 'Fast'
      : liveConfig.modelSpeed === 'deep'
        ? 'Deep'
        : 'Auto';

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-slate-950 dark:bg-black">
      {/* Live Voice Recording Pill (only during manual single-shot recording) */}
      {!isHandsFree && <VoiceRecordingPill voice={voice} />}

      {/* Clean Mobile Top Toolbar */}
      <div className="safe-top shrink-0 px-3 pb-2 bg-white border-b border-slate-200/70 dark:bg-[#0b0d12] dark:border-white/[0.06] flex items-center justify-between gap-1.5">
        <div className="flex items-center gap-1 min-w-0 flex-1">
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
            className="h-11 px-2.5 rounded-xl bg-slate-100 border border-slate-200/90 active:bg-slate-200 dark:bg-[#161b24] dark:border-white/[0.09] dark:active:bg-[#1e2532] active:scale-[0.98] flex items-center gap-1.5 min-w-0 max-w-full transition"
          >
            <Monitor className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span className="text-[13.5px] font-semibold text-slate-950 dark:text-white truncate">{activeTitle}</span>
            <ChevronDown className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" />
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {/* Co-Pilot Speed & Live Controls Pill (44px tap target) */}
          <button
            type="button"
            onClick={() => router.openSheet({ kind: 'live-speed' })}
            aria-label="Co-pilot speed and live controls"
            className={`h-11 px-2.5 rounded-xl border active:scale-95 flex items-center gap-1 shrink-0 transition ${
              isHandsFree
                ? 'bg-emerald-50 border-emerald-400/80 active:bg-emerald-100 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:active:bg-emerald-500/25'
                : 'bg-slate-100 border-slate-200/90 active:bg-slate-200 dark:bg-white/[0.05] dark:border-white/[0.09] dark:active:bg-white/[0.12]'
            }`}
          >
            {isHandsFree ? (
              <Mic className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            ) : (
              <Zap className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400 shrink-0" />
            )}
            <span
              className={`text-[12px] font-semibold whitespace-nowrap ${
                isHandsFree ? 'text-emerald-900 dark:text-emerald-200' : 'text-slate-800 dark:text-slate-200'
              }`}
            >
              {speedShortLabel}
            </span>
          </button>

          {/* Tappable Live Stream Quality & Network Stats Pill (44px tap target) */}
          <button
            type="button"
            onClick={() => router.openSheet({ kind: 'live-quality' })}
            aria-label="Stream quality and network stats"
            className="h-11 px-2.5 rounded-xl bg-slate-100 border border-slate-200/90 active:bg-slate-200 dark:bg-white/[0.05] dark:border-white/[0.09] dark:active:bg-white/[0.12] active:scale-95 flex items-center gap-1.5 shrink-0 transition"
          >
            <span className={`w-2 h-2 rounded-full shrink-0 ${healthDotClass}`} />
            <span className="text-[12px] font-semibold text-slate-800 dark:text-slate-200 tabular-nums whitespace-nowrap">
              {pillLabel}
            </span>
          </button>
        </div>
      </div>

      {/* Live Steward Run Banner with 1-Tap Stop (44px hit target) */}
      {isStewardRunning && activeRun && (
        <div className="shrink-0 px-3 py-1.5 bg-emerald-950/90 border-b border-emerald-500/25 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
            <span className="text-[13px] font-medium text-emerald-100 truncate">
              {activeRun.statusText || 'Steward is acting on screen…'}
            </span>
          </div>
          {onStopRun && (
            <button
              type="button"
              onClick={() => void handleStopSteward()}
              disabled={stoppingRun}
              aria-label="Stop Steward"
              className="h-11 px-3.5 rounded-xl bg-rose-600 active:bg-rose-700 text-white text-[13px] font-semibold flex items-center gap-1.5 shrink-0 active:scale-95 disabled:opacity-50 transition"
            >
              {stoppingRun ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Square className="w-3 h-3 fill-current" />
              )}
              <span>Stop</span>
            </button>
          )}
        </div>
      )}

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

        {/* Clear Annotations Pill (44px touch target) */}
        {liveConfig.annotationsEnabled && (
          <ClearOverlaysPill annotations={overlays} onClear={onClearOverlays} />
        )}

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

      {/* Bottom Thumb-Zone Live Co-Pilot Bar */}
      <div className="shrink-0 safe-bottom px-3.5 pt-2 pb-2.5 bg-white/95 border-t border-slate-200/70 dark:bg-[#0b0d12]/95 dark:border-white/[0.06] backdrop-blur-xl space-y-2">
        {isHandsFree ? (
          <HandsFreeVoiceDock
            handsFree={handsFree}
            voiceEnabled={voiceEnabled}
            isRunning={isStewardRunning}
            stopping={stoppingRun}
            onStop={onStopRun ? () => void handleStopSteward() : undefined}
            isPaused={isPaused}
            onOpenVoiceSetup={onOpenVoiceSetup}
          />
        ) : (
          <>
            {targetWindow && mode === 'window' && !isStewardRunning && (
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setCommandTarget('steward')}
                  className={`min-h-[44px] px-3 rounded-xl border text-[13px] font-semibold flex items-center justify-center gap-1.5 transition active:scale-95 ${
                    commandTarget === 'steward'
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-900 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-emerald-200'
                      : 'bg-slate-100 border-slate-200/80 text-slate-600 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Steward Co-Pilot</span>
                </button>
                <button
                  type="button"
                  onClick={() => setCommandTarget('direct')}
                  className={`min-h-[44px] px-3 rounded-xl border text-[13px] font-semibold flex items-center justify-center gap-1.5 transition active:scale-95 ${
                    commandTarget === 'direct'
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-900 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-emerald-200'
                      : 'bg-slate-100 border-slate-200/80 text-slate-600 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-300'
                  }`}
                >
                  <Terminal className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Type in {targetWindow.app}</span>
                </button>
              </div>
            )}

            <form onSubmit={handleLiveCommand} className="flex items-end gap-1.5">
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
                  isStewardRunning
                    ? 'Steer Steward mid-task…'
                    : targetWindow && mode === 'window' && commandTarget === 'direct'
                      ? `Type directly into ${targetWindow.app}…`
                      : targetWindow && mode === 'window'
                        ? `Ask Steward to act in ${targetWindow.app}…`
                        : 'Tell Steward to act or show on screen…'
                }
                className="flex-1 min-h-[44px] max-h-[120px] rounded-2xl bg-slate-100 border border-slate-300/90 px-4 py-2.5 text-[16px] leading-snug text-slate-950 placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:bg-[#161b24] dark:border-white/[0.1] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500 resize-none"
              />

              <VoiceMicButton
                voice={voice}
                enabled={voiceEnabled}
                variant="bordered"
                disabled={sending}
              />

              {isStewardRunning && !command.trim() && onStopRun ? (
                <button
                  type="button"
                  onClick={() => void handleStopSteward()}
                  disabled={stoppingRun}
                  aria-label="Stop Steward"
                  className="w-11 h-11 rounded-2xl bg-rose-600 active:bg-rose-700 text-white active:scale-95 disabled:opacity-40 flex items-center justify-center shrink-0 transition"
                >
                  {stoppingRun ? <Loader2 className="w-4 h-4 animate-spin" /> : <Square className="w-4 h-4 fill-current" />}
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={sending || voice.state === 'transcribing' || !command.trim()}
                  aria-label={isStewardRunning ? 'Steer Steward' : 'Send live command'}
                  className="w-11 h-11 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 active:scale-95 disabled:opacity-35 flex items-center justify-center shrink-0 transition"
                >
                  {sending ? <Loader2 className="w-5 h-5 animate-spin" /> : <Send className="w-5 h-5" />}
                </button>
              )}
            </form>
          </>
        )}
      </div>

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
    </div>
  );
});
LiveView.displayName = 'LiveView';
