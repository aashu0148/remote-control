import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Eraser } from 'lucide-react';
import type { OverlayAnnotation, OverlayColor, WindowEntry } from '../types';

interface LiveOverlayLayerProps {
  annotations: OverlayAnnotation[];
  mode: 'window' | 'desktop';
  targetWindow: WindowEntry | null;
  screenBounds: { width: number; height: number };
  streamWidth?: number;
  streamHeight?: number;
  onClear?: () => void;
}

const COLOR_STYLES: Record<
  OverlayColor,
  { border: string; bg: string; badgeBg: string; badgeText: string; ring: string }
> = {
  emerald: {
    border: 'border-emerald-400',
    bg: 'bg-emerald-400/15',
    badgeBg: 'bg-emerald-500',
    badgeText: 'text-slate-950',
    ring: 'ring-emerald-400/45',
  },
  amber: {
    border: 'border-amber-400',
    bg: 'bg-amber-400/15',
    badgeBg: 'bg-amber-400',
    badgeText: 'text-slate-950',
    ring: 'ring-amber-400/45',
  },
  rose: {
    border: 'border-rose-400',
    bg: 'bg-rose-400/15',
    badgeBg: 'bg-rose-500',
    badgeText: 'text-white',
    ring: 'ring-rose-400/45',
  },
  cyan: {
    border: 'border-cyan-400',
    bg: 'bg-cyan-400/15',
    badgeBg: 'bg-cyan-400',
    badgeText: 'text-slate-950',
    ring: 'ring-cyan-400/45',
  },
};

interface NormalizedMark {
  item: OverlayAnnotation;
  nx: number;
  ny: number;
  nw: number;
  nh: number;
}

/**
 * Mobile-only vector overlay layer rendered inside LiveView's zoomable frame.
 * Computes the exact `object-contain` letterboxed video bounds so "Show vs. Do"
 * boxes, circles, pointers, callouts, and cursor pulses stay locked to the right
 * UI control on 375px–430px portrait phone screens.
 */
export const LiveOverlayLayer: React.FC<LiveOverlayLayerProps> = React.memo(({
  annotations,
  mode,
  targetWindow,
  screenBounds,
  streamWidth,
  streamHeight,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [boxSize, setBoxSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setBoxSize((prev) =>
          prev.w === rect.width && prev.h === rect.height ? prev : { w: rect.width, h: rect.height },
        );
      }
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => measure());
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  // Schedule a single timer for the nearest expiring annotation instead of polling every 500ms.
  useEffect(() => {
    if (annotations.length === 0) return;
    const now = Date.now();
    let nextExpiry = Infinity;
    for (const a of annotations) {
      const exp = Date.parse(a.expiresAt);
      if (Number.isFinite(exp) && exp > now && exp < nextExpiry) {
        nextExpiry = exp;
      }
    }
    if (!Number.isFinite(nextExpiry)) return;
    const delay = Math.max(50, nextExpiry - now + 20);
    const id = window.setTimeout(() => setNowMs(Date.now()), delay);
    return () => window.clearTimeout(id);
  }, [annotations, nowMs]);

  const liveAnnotations = useMemo(
    () =>
      annotations.filter((a) => {
        const exp = Date.parse(a.expiresAt);
        return !Number.isFinite(exp) || exp > nowMs;
      }),
    [annotations, nowMs],
  );

  const sourceAspect = useMemo(() => {
    if (streamWidth && streamHeight && streamWidth > 0 && streamHeight > 0) {
      return streamWidth / streamHeight;
    }
    if (mode === 'window' && targetWindow && targetWindow.bounds.width > 0 && targetWindow.bounds.height > 0) {
      return targetWindow.bounds.width / targetWindow.bounds.height;
    }
    const sw = Math.max(320, screenBounds.width || 1440);
    const sh = Math.max(240, screenBounds.height || 900);
    return sw / sh;
  }, [mode, screenBounds.height, screenBounds.width, streamHeight, streamWidth, targetWindow]);

  const fitted = useMemo(() => {
    if (boxSize.w <= 0 || boxSize.h <= 0) return { width: '100%', height: '100%' };
    const boxAspect = boxSize.w / boxSize.h;
    if (boxAspect > sourceAspect) {
      const h = boxSize.h;
      const w = h * sourceAspect;
      return { width: `${Math.round(w)}px`, height: `${Math.round(h)}px` };
    }
    const w = boxSize.w;
    const h = w / sourceAspect;
    return { width: `${Math.round(w)}px`, height: `${Math.round(h)}px` };
  }, [boxSize.h, boxSize.w, sourceAspect]);

  const normalized = useMemo<NormalizedMark[]>(() => {
    const out: NormalizedMark[] = [];
    for (const item of liveAnnotations) {
      if (mode === 'window' && targetWindow) {
        const wb = targetWindow.bounds;
        const winW = Math.max(120, wb.width);
        const winH = Math.max(120, wb.height);
        const nx = (item.x - wb.x) / winW;
        const ny = (item.y - wb.y) / winH;
        const nw = (item.width ?? 0) / winW;
        const nh = (item.height ?? 0) / winH;
        if (nx + nw < -0.05 || ny + nh < -0.05 || nx > 1.05 || ny > 1.05) {
          continue;
        }
        out.push({ item, nx, ny, nw, nh });
      } else {
        const sw = Math.max(320, item.screenWidth || screenBounds.width || 1440);
        const sh = Math.max(240, item.screenHeight || screenBounds.height || 900);
        out.push({
          item,
          nx: item.x / sw,
          ny: item.y / sh,
          nw: (item.width ?? 0) / sw,
          nh: (item.height ?? 0) / sh,
        });
      }
    }
    return out;
  }, [liveAnnotations, mode, screenBounds.height, screenBounds.width, targetWindow]);

  if (normalized.length === 0) {
    return <div ref={hostRef} className="absolute inset-0 pointer-events-none" aria-hidden="true" />;
  }

  return (
    <div
      ref={hostRef}
      data-testid="live-overlay-layer"
      className="absolute inset-0 pointer-events-none flex items-center justify-center"
    >
      <div style={fitted} className="relative overflow-visible">
        {normalized.map(({ item, nx, ny, nw, nh }) => {
          const palette = COLOR_STYLES[item.color] ?? COLOR_STYLES.amber;
          const leftPct = `${Math.max(0, Math.min(100, nx * 100)).toFixed(2)}%`;
          const topPct = `${Math.max(0, Math.min(100, ny * 100)).toFixed(2)}%`;

          if (item.kind === 'cursor_pulse') {
            return (
              <div
                key={item.id}
                style={{ left: leftPct, top: topPct }}
                className="absolute -translate-x-1/2 -translate-y-1/2"
              >
                <span
                  className={`block w-7 h-7 rounded-full border-2 ${palette.border} ${palette.bg} ring-4 ${palette.ring} animate-ping`}
                />
                <span
                  className={`absolute inset-1.5 rounded-full ${palette.badgeBg}`}
                />
              </div>
            );
          }

          if (item.kind === 'box' || item.kind === 'circle') {
            const widthPct = `${Math.max(3, Math.min(100, nw * 100 || 8)).toFixed(2)}%`;
            const heightPct = `${Math.max(3, Math.min(100, nh * 100 || 6)).toFixed(2)}%`;
            return (
              <div
                key={item.id}
                style={{ left: leftPct, top: topPct, width: widthPct, height: heightPct }}
                className={`absolute border-2 ${palette.border} ${palette.bg} ring-2 ${palette.ring} ${
                  item.kind === 'circle' ? 'rounded-full' : 'rounded-xl'
                }`}
              >
                {item.label && (
                  <span
                    className={`absolute -top-6 ${nx > 0.72 ? 'right-0' : 'left-0'} px-2 py-0.5 rounded-md text-[12px] font-semibold shadow-md whitespace-nowrap max-w-[220px] truncate ${palette.badgeBg} ${palette.badgeText}`}
                  >
                    {item.label}
                  </span>
                )}
              </div>
            );
          }

          // 'pointer' or 'callout'
          return (
            <div
              key={item.id}
              style={{ left: leftPct, top: topPct }}
              className="absolute -translate-x-1/2 -translate-y-1/2 flex flex-col items-center gap-1"
            >
              <span
                className={`w-4 h-4 rounded-full border-2 border-white shadow-md ${palette.badgeBg} ring-4 ${palette.ring}`}
              />
              {item.label && (
                <span
                  className={`px-2.5 py-1 rounded-xl text-[12px] font-semibold shadow-lg whitespace-nowrap max-w-[220px] truncate ${palette.badgeBg} ${palette.badgeText}`}
                >
                  {item.label}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
});
LiveOverlayLayer.displayName = 'LiveOverlayLayer';

interface ClearOverlaysPillProps {
  annotations: OverlayAnnotation[];
  onClear?: () => void;
}

export const ClearOverlaysPill: React.FC<ClearOverlaysPillProps> = ({ annotations, onClear }) => {
  const visibleCount = annotations.filter((a) => a.kind !== 'cursor_pulse').length;
  if (!onClear || visibleCount === 0) return null;

  return (
    <button
      type="button"
      onClick={onClear}
      aria-label="Clear screen annotations"
      className="absolute top-3 left-3 z-20 h-11 px-3.5 rounded-2xl bg-[#0b0f16]/90 backdrop-blur-md border border-amber-400/40 active:bg-[#171d29] active:scale-95 text-amber-200 text-[12.5px] font-semibold flex items-center gap-1.5 shadow-xl transition"
    >
      <Eraser className="w-4 h-4 text-amber-400 shrink-0" />
      <span>Clear ({visibleCount})</span>
    </button>
  );
};
