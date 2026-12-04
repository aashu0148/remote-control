import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Maximize2, Minimize2, RotateCcw, Send, ZoomIn, ZoomOut } from 'lucide-react';
import { api } from '../api';
import type { WindowEntry } from '../types';

interface Props {
  targetWindow: WindowEntry | null;
  windows: WindowEntry[];
  onSelectWindow: (win: WindowEntry) => void;
  screenBounds: { width: number; height: number };
  onBack?: () => void;
}

export const LiveView: React.FC<Props> = ({
  targetWindow,
  windows,
  onSelectWindow,
  screenBounds,
  onBack,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const vncMountRef = useRef<HTMLDivElement | null>(null);
  const [mode, setMode] = useState<'window' | 'desktop'>(targetWindow ? 'window' : 'desktop');
  const [transport, setTransport] = useState<'connecting' | 'vnc' | 'fallback'>('connecting');
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [command, setCommand] = useState('');
  const [sending, setSending] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [fallbackUrl, setFallbackUrl] = useState<string>('');

  // Touch pinch-to-zoom & pan state
  const touchState = useRef<{
    lastDist: number | null;
    lastMid: { x: number; y: number } | null;
    dragging: boolean;
    lastSingle: { x: number; y: number } | null;
  }>({ lastDist: null, lastMid: null, dragging: false, lastSingle: null });

  // Connect noVNC over authenticated /ws/vnc in strict view-only mode (V2, Decisions)
  useEffect(() => {
    let disposed = false;
    let rfb: { disconnect: () => void; viewOnly: boolean; scaleViewport: boolean } | null = null;
    const mount = vncMountRef.current;

    const connectVnc = async () => {
      if (!mount) return;
      setTransport('connecting');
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
        rfb = instance;

        instance.addEventListener('credentialsrequired', () => {
          if (vncCreds.hasPassword) {
            instance.sendCredentials({ password: vncCreds.password });
          } else {
            const pw = window.prompt('Enter VNC Screen Sharing password:');
            if (pw) instance.sendCredentials({ password: pw });
            else setTransport('fallback');
          }
        });
        instance.addEventListener('connect', () => {
          if (!disposed) setTransport('vnc');
        });
        instance.addEventListener('disconnect', () => {
          if (!disposed) setTransport('fallback');
        });
      } catch {
        if (!disposed) setTransport('fallback');
      }
    };

    void connectVnc();

    // If VNC handshake hasn't connected within 3s (e.g. host Screen Sharing/x11vnc disabled), switch cleanly to live-frame stream
    const fallbackTimer = window.setTimeout(() => {
      setTransport((curr) => (curr === 'connecting' ? 'fallback' : curr));
    }, 3000);

    return () => {
      disposed = true;
      window.clearTimeout(fallbackTimer);
      try {
        rfb?.disconnect();
      } catch {
        // ignore
      }
    };
  }, []);

  // Live-frame fallback polling (~2 fps window/desktop stream) if host VNC isn't enabled yet
  useEffect(() => {
    if (transport !== 'fallback') return;
    let active = true;
    let timer: number | undefined;

    const refreshFrame = () => {
      if (!active) return;
      const winParam = mode === 'window' && targetWindow ? `windowId=${encodeURIComponent(targetWindow.id)}&` : '';
      setFallbackUrl(`/api/live-frame?${winParam}t=${Date.now()}`);
      timer = window.setTimeout(refreshFrame, 550);
    };
    refreshFrame();
    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [transport, mode, targetWindow]);

  // Auto-zoom VNC viewport to target window bounds using exact host screen resolution (V2, Decisions)
  useEffect(() => {
    if (transport === 'vnc' && mode === 'window' && targetWindow && containerRef.current) {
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
    } else {
      setScale(1);
      setPan({ x: 0, y: 0 });
    }
  }, [transport, mode, targetWindow, screenBounds]);

  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      touchState.current.lastDist = Math.hypot(dx, dy);
      touchState.current.dragging = false;
    } else if (e.touches.length === 1) {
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
      setPan((p) => ({ x: p.x + dx, y: p.y + dy }));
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
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex flex-col h-[calc(100vh-52px)] bg-black">
      {/* Top toolbar */}
      <div className="px-3 py-2 bg-[#0e1420] border-b border-slate-800 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {onBack && (
            <button type="button" onClick={onBack} className="text-slate-300 hover:text-white">
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}
          <div className="min-w-0">
            {windows.length > 1 ? (
              <select
                value={mode === 'desktop' ? '__desktop__' : (targetWindow?.id ?? '__desktop__')}
                onChange={(e) => {
                  if (e.target.value === '__desktop__') {
                    setMode('desktop');
                  } else {
                    const found = windows.find((w) => w.id === e.target.value);
                    if (found) {
                      onSelectWindow(found);
                      setMode('window');
                    }
                  }
                }}
                className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-0.5 text-xs font-semibold text-white max-w-[165px]"
              >
                {windows.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.app} — {w.title.slice(0, 22)}
                  </option>
                ))}
                <option value="__desktop__">Full Desktop</option>
              </select>
            ) : (
              <div className="text-xs font-semibold text-white truncate">
                {mode === 'window' && targetWindow ? `${targetWindow.app} — Live` : 'Full Desktop — Live'}
              </div>
            )}
            <div className="text-[10px] text-slate-400 mt-0.5">
              {transport === 'vnc'
                ? 'noVNC (view-only · low latency)'
                : transport === 'connecting'
                  ? 'Connecting to VNC…'
                  : 'Live Frame Stream (enable VNC for 60fps)'}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {targetWindow && (
            <button
              type="button"
              onClick={() => setMode((m) => (m === 'window' ? 'desktop' : 'window'))}
              className="px-2 py-1 rounded-lg bg-slate-800 text-slate-200 text-[11px] flex items-center gap-1"
            >
              {mode === 'window' ? <Maximize2 className="w-3 h-3" /> : <Minimize2 className="w-3 h-3" />}
              {mode === 'window' ? 'Full' : 'Window'}
            </button>
          )}
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(4, Number((s + 0.35).toFixed(2))))}
            className="p-1.5 rounded-lg bg-slate-800 text-slate-300"
            aria-label="Zoom in"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(1, Number((s - 0.35).toFixed(2))))}
            className="p-1.5 rounded-lg bg-slate-800 text-slate-300"
            aria-label="Zoom out"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              setScale(1);
              setPan({ x: 0, y: 0 });
            }}
            className="p-1.5 rounded-lg bg-slate-800 text-slate-300"
            aria-label="Reset zoom"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Pinch-to-zoom viewport */}
      <div
        ref={containerRef}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        className="flex-1 relative overflow-hidden bg-black flex items-center justify-center touch-none"
      >
        <div
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
            transformOrigin: 'center center',
          }}
          className="w-full h-full flex items-center justify-center transition-transform duration-75"
        >
          <div
            ref={vncMountRef}
            className={`w-full h-full ${transport === 'vnc' ? 'block' : 'hidden'}`}
          />
          {transport !== 'vnc' && fallbackUrl && (
            <img
              src={fallbackUrl}
              alt="Live host screen"
              className="max-w-full max-h-full object-contain select-none pointer-events-none"
            />
          )}
        </div>

        {statusNote && (
          <div className="absolute top-2.5 left-1/2 -translate-x-1/2 px-3 py-1 rounded-full bg-slate-900/90 border border-slate-700 text-[11px] text-emerald-300 shadow-lg">
            {statusNote}
          </div>
        )}
      </div>

      {/* Floating command bar while watching live (J4.3) */}
      <form
        onSubmit={handleLiveCommand}
        className="safe-bottom px-3 py-2 bg-[#0e1420]/95 border-t border-slate-800 flex items-center gap-2"
      >
        <input
          type="text"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder={
            targetWindow && mode === 'window'
              ? `Ask Steward to act in ${targetWindow.app}…`
              : 'Ask Steward to act on screen…'
          }
          className="flex-1 rounded-xl bg-slate-950 border border-slate-700 px-3.5 py-2 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-500"
        />
        <button
          type="submit"
          disabled={sending || !command.trim()}
          className="p-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-slate-950"
          aria-label="Send live command"
        >
          <Send className="w-4 h-4" />
        </button>
      </form>
    </div>
  );
};
