import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';

interface ImageLightboxProps {
  src: string | null;
  caption?: string;
  onClose: () => void;
}

export const ImageLightbox: React.FC<ImageLightboxProps> = React.memo(({ src, caption, onClose }) => {
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const touchRef = useRef<{
    lastDist: number | null;
    lastSingle: { x: number; y: number } | null;
    lastTap: number;
  }>({ lastDist: null, lastSingle: null, lastTap: 0 });

  useEffect(() => {
    if (!src) return;
    setScale(1);
    setPan({ x: 0, y: 0 });
  }, [src]);

  useEffect(() => {
    if (!src) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [src]);

  if (!src) return null;

  const resetView = () => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      touchRef.current.lastDist = Math.hypot(dx, dy);
      touchRef.current.lastSingle = null;
    } else if (e.touches.length === 1) {
      const now = Date.now();
      if (now - touchRef.current.lastTap < 280) {
        if (scale > 1.1) {
          resetView();
        } else {
          setScale(2.2);
        }
        touchRef.current.lastTap = 0;
        return;
      }
      touchRef.current.lastTap = now;
      touchRef.current.lastSingle = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length === 2 && touchRef.current.lastDist) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      const ratio = dist / touchRef.current.lastDist;
      touchRef.current.lastDist = dist;
      setScale((s) => Math.min(4, Math.max(1, Number((s * ratio).toFixed(2)))));
    } else if (e.touches.length === 1 && touchRef.current.lastSingle && scale > 1) {
      const dx = e.touches[0].clientX - touchRef.current.lastSingle.x;
      const dy = e.touches[0].clientY - touchRef.current.lastSingle.y;
      touchRef.current.lastSingle = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      setPan((p) => ({
        x: Math.max(-360, Math.min(360, p.x + dx)),
        y: Math.max(-360, Math.min(360, p.y + dy)),
      }));
    }
  };

  const handleTouchEnd = () => {
    touchRef.current.lastDist = null;
    touchRef.current.lastSingle = null;
  };

  const lightbox = (
    <div
      className="fixed inset-0 z-[60] bg-black/95 flex flex-col animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-label={caption ?? 'Screenshot preview'}
    >
      <div className="safe-top px-4 pb-3 flex items-center justify-between gap-3 bg-gradient-to-b from-black/80 to-transparent z-10">
        <div className="min-w-0">
          <div className="text-[15px] font-semibold text-white truncate">{caption ?? 'Screenshot'}</div>
          <div className="text-[12px] text-slate-400">Pinch or double-tap to zoom · {Math.round(scale * 100)}%</div>
        </div>
        <button
          type="button"
          onClick={() => {
            resetView();
            onClose();
          }}
          aria-label="Close preview"
          className="w-11 h-11 rounded-full bg-white/10 active:bg-white/20 flex items-center justify-center text-white shrink-0"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      <div
        className="flex-1 overflow-hidden flex items-center justify-center touch-none px-2"
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
      >
        <img
          src={src}
          alt={caption ?? 'Screenshot'}
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
            transformOrigin: 'center center',
          }}
          className="max-w-full max-h-full object-contain rounded-lg select-none transition-transform duration-75"
        />
      </div>

      <div className="safe-bottom px-4 pt-3 pb-4 flex items-center justify-center gap-2.5 bg-gradient-to-t from-black/80 to-transparent z-10">
        <button
          type="button"
          onClick={() => setScale((s) => Math.max(1, Number((s - 0.5).toFixed(2))))}
          aria-label="Zoom out"
          className="w-11 h-11 rounded-full bg-white/10 active:bg-white/20 flex items-center justify-center text-white"
        >
          <ZoomOut className="w-5 h-5" />
        </button>
        <button
          type="button"
          onClick={resetView}
          aria-label="Reset zoom"
          className="h-11 px-4 rounded-full bg-white/10 active:bg-white/20 flex items-center gap-1.5 text-[13px] font-medium text-white tabular-nums"
        >
          <RotateCcw className="w-4 h-4" />
          {scale.toFixed(1)}×
        </button>
        <button
          type="button"
          onClick={() => setScale((s) => Math.min(4, Number((s + 0.5).toFixed(2))))}
          aria-label="Zoom in"
          className="w-11 h-11 rounded-full bg-white/10 active:bg-white/20 flex items-center justify-center text-white"
        >
          <ZoomIn className="w-5 h-5" />
        </button>
        <a
          href={src.includes('/api/media/') ? `${src}${src.includes('?') ? '&' : '?'}download=1` : src}
          download={caption ? caption.replace(/[^a-zA-Z0-9._-]+/g, '_') : 'steward-media'}
          aria-label="Download image"
          className="w-11 h-11 rounded-full bg-white/10 active:bg-white/20 flex items-center justify-center text-white"
        >
          <Download className="w-5 h-5" />
        </a>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(lightbox, document.body) : lightbox;
});
ImageLightbox.displayName = 'ImageLightbox';
