import React, { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

export interface ToastData {
  id: number;
  title: string;
  body: string;
}

export const DEFAULT_TOAST_DURATION_MS = 4200;
export const SWIPE_DRAG_START_PX = 6;
export const SWIPE_DISMISS_VELOCITY_PX_MS = 0.45;
export const SWIPE_FLICK_MIN_DISTANCE_PX = 24;

export function shouldDismissSwipe(
  offsetX: number,
  velocityX: number,
  cardWidth: number,
): boolean {
  const distanceThreshold = Math.min(84, Math.max(56, cardWidth * 0.28));
  if (Math.abs(offsetX) >= distanceThreshold) return true;
  const sameDirection = offsetX === 0 || Math.sign(offsetX) === Math.sign(velocityX);
  if (
    sameDirection &&
    Math.abs(offsetX) >= SWIPE_FLICK_MIN_DISTANCE_PX &&
    Math.abs(velocityX) >= SWIPE_DISMISS_VELOCITY_PX_MS
  ) {
    return true;
  }
  return false;
}

export function computeSwipeOpacity(offsetX: number): number {
  return Math.max(0.2, 1 - Math.abs(offsetX) / 220);
}

interface ToastProps {
  toast: ToastData;
  durationMs?: number;
  onDismiss: (id: number) => void;
}

export const Toast: React.FC<ToastProps> = ({
  toast,
  durationMs = DEFAULT_TOAST_DURATION_MS,
  onDismiss,
}) => {
  const [offsetX, setOffsetX] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [exitMode, setExitMode] = useState<'none' | 'fade' | 'slide'>('none');

  const cardRef = useRef<HTMLDivElement | null>(null);
  const dismissingRef = useRef(false);
  const autoTimerRef = useRef<number | undefined>(undefined);
  const exitTimerRef = useRef<number | undefined>(undefined);
  const remainingMsRef = useRef(durationMs);
  const timerStartedAtRef = useRef<number>(Date.now());

  const dragRef = useRef<{
    pointerId: number | null;
    startX: number;
    startY: number;
    lastX: number;
    lastTime: number;
    velocityX: number;
    offsetX: number;
    axis: 'x' | 'y' | null;
  }>({
    pointerId: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastTime: 0,
    velocityX: 0,
    offsetX: 0,
    axis: null,
  });

  const clearAutoTimer = useCallback(() => {
    if (autoTimerRef.current !== undefined) {
      window.clearTimeout(autoTimerRef.current);
      autoTimerRef.current = undefined;
    }
  }, []);

  const dismiss = useCallback(
    (mode: 'fade' | 'slide', slideDirection?: number) => {
      if (dismissingRef.current) return;
      dismissingRef.current = true;
      clearAutoTimer();
      setIsDragging(false);
      setExitMode(mode);

      if (mode === 'slide') {
        const width = cardRef.current?.getBoundingClientRect().width ?? 360;
        const dir = slideDirection && slideDirection !== 0 ? Math.sign(slideDirection) : 1;
        setOffsetX(dir * Math.max(360, width + 64));
      }

      const exitMs = mode === 'slide' ? 180 : 140;
      exitTimerRef.current = window.setTimeout(() => {
        onDismiss(toast.id);
      }, exitMs);
    },
    [clearAutoTimer, onDismiss, toast.id],
  );

  const startAutoTimer = useCallback(
    (ms: number) => {
      clearAutoTimer();
      if (dismissingRef.current) return;
      remainingMsRef.current = ms;
      timerStartedAtRef.current = Date.now();
      autoTimerRef.current = window.setTimeout(() => {
        dismiss('fade');
      }, ms);
    },
    [clearAutoTimer, dismiss],
  );

  const pauseAutoTimer = useCallback(() => {
    if (autoTimerRef.current === undefined) return;
    clearAutoTimer();
    const elapsed = Date.now() - timerStartedAtRef.current;
    remainingMsRef.current = Math.max(600, remainingMsRef.current - elapsed);
  }, [clearAutoTimer]);

  const resumeAutoTimer = useCallback(() => {
    if (dismissingRef.current) return;
    startAutoTimer(remainingMsRef.current);
  }, [startAutoTimer]);

  useEffect(() => {
    startAutoTimer(durationMs);
    return () => {
      clearAutoTimer();
      if (exitTimerRef.current !== undefined) {
        window.clearTimeout(exitTimerRef.current);
      }
    };
  }, [clearAutoTimer, durationMs, startAutoTimer]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dismissingRef.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    const now = performance.now();
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastTime: now,
      velocityX: 0,
      offsetX: 0,
      axis: null,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (state.pointerId !== e.pointerId || dismissingRef.current) return;

    const dx = e.clientX - state.startX;
    const dy = e.clientY - state.startY;

    if (state.axis === null) {
      if (Math.abs(dx) < SWIPE_DRAG_START_PX && Math.abs(dy) < SWIPE_DRAG_START_PX) {
        return;
      }
      if (Math.abs(dy) > Math.abs(dx)) {
        state.axis = 'y';
        return;
      }
      state.axis = 'x';
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore when synthetic events don't have an active browser pointer
      }
      pauseAutoTimer();
      setIsDragging(true);
    }

    if (state.axis !== 'x') return;

    const now = performance.now();
    const dt = now - state.lastTime;
    if (dt > 0) {
      const instantVelocity = (e.clientX - state.lastX) / dt;
      state.velocityX = state.velocityX * 0.35 + instantVelocity * 0.65;
      state.lastX = e.clientX;
      state.lastTime = now;
    }

    state.offsetX = dx;
    setOffsetX(dx);
  };

  const finishPointer = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const state = dragRef.current;
    if (state.pointerId !== e.pointerId) return;

    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore synthetic event cleanup errors
    }

    const wasHorizontal = state.axis === 'x';
    const finalOffset = state.offsetX;
    const finalVelocity = state.velocityX;
    state.pointerId = null;
    state.axis = null;

    if (!wasHorizontal || dismissingRef.current) return;

    const cardWidth = cardRef.current?.getBoundingClientRect().width ?? 360;
    if (!cancelled && shouldDismissSwipe(finalOffset, finalVelocity, cardWidth)) {
      const dir = finalOffset !== 0 ? Math.sign(finalOffset) : Math.sign(finalVelocity || 1);
      dismiss('slide', dir);
      return;
    }

    setIsDragging(false);
    setOffsetX(0);
    resumeAutoTimer();
  };

  const isErr = /error|failed|unavailable/i.test(toast.title);
  const opacity = exitMode !== 'none' ? 0 : isDragging ? computeSwipeOpacity(offsetX) : 1;
  const transition = isDragging
    ? 'none'
    : exitMode === 'slide'
      ? 'transform 180ms cubic-bezier(0.4, 0, 1, 1), opacity 180ms ease-out'
      : exitMode === 'fade'
        ? 'opacity 140ms ease-out, transform 140ms ease-out'
        : 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease-out';

  const transform =
    exitMode === 'fade'
      ? 'translate3d(0, -6px, 0) scale(0.98)'
      : `translate3d(${offsetX}px, 0, 0)`;

  return (
    <div className="pointer-events-none absolute top-[calc(env(safe-area-inset-top)+64px)] inset-x-4 z-50 flex justify-center">
      <div className="w-full animate-toast-in">
        <div
          ref={cardRef}
          role={isErr ? 'alert' : 'status'}
          aria-live={isErr ? 'assertive' : 'polite'}
          data-testid="steward-toast"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(e) => finishPointer(e, false)}
          onPointerCancel={(e) => finishPointer(e, true)}
          style={{
            touchAction: 'pan-y',
            transform,
            opacity,
            transition,
          }}
          className={`${
            exitMode === 'none' ? 'pointer-events-auto' : 'pointer-events-none'
          } w-full rounded-2xl bg-white/96 dark:bg-[#111622]/96 backdrop-blur-xl border px-4 py-3 shadow-lg dark:shadow-2xl text-left select-none cursor-grab active:cursor-grabbing ${
            isErr
              ? 'border-rose-300 dark:border-rose-500/45'
              : 'border-emerald-300 dark:border-emerald-500/35'
          }`}
        >
          <div className="flex items-start gap-2">
            <div className="flex-1 min-w-0">
              <div
                className={`text-[13px] font-semibold ${
                  isErr ? 'text-rose-700 dark:text-rose-300' : 'text-emerald-700 dark:text-emerald-300'
                }`}
              >
                {toast.title}
              </div>
              <div className="text-[13px] text-slate-700 dark:text-slate-200 mt-0.5 line-clamp-2 leading-snug">
                {toast.body}
              </div>
            </div>
            <button
              type="button"
              aria-label="Dismiss notification"
              data-testid="steward-toast-close"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                dismiss('fade');
              }}
              className={`shrink-0 -mr-2.5 -mt-1.5 -mb-1.5 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl transition active:scale-90 cursor-pointer ${
                isErr
                  ? 'text-rose-600/80 active:text-rose-800 dark:text-rose-300/80 dark:active:text-rose-100'
                  : 'text-slate-500 active:text-slate-800 dark:text-slate-400 dark:active:text-slate-100'
              }`}
            >
              <span
                className={`w-6 h-6 rounded-full flex items-center justify-center transition-colors ${
                  isErr
                    ? 'bg-rose-500/10 active:bg-rose-500/20 dark:bg-rose-400/12 dark:active:bg-rose-400/25'
                    : 'bg-slate-900/[0.06] active:bg-slate-900/15 dark:bg-white/[0.08] dark:active:bg-white/15'
                }`}
              >
                <X className="w-3.5 h-3.5" strokeWidth={2.25} />
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
