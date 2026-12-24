import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck } from 'lucide-react';

export interface ToastData {
  id: number;
  title: string;
  body: string;
}

export const DEFAULT_TOAST_DURATION_MS = 4200;
export const SWIPE_DRAG_START_PX = 6;
export const SWIPE_DISMISS_VELOCITY_PX_MS = 0.45;
export const SWIPE_FLICK_MIN_DISTANCE_PX = 24;

export function toastMessage(toast: Pick<ToastData, 'title' | 'body'>): string {
  const title = toast.title.trim();
  const body = toast.body.trim();
  if (!body || body === title) return title;
  if (!title || /^(error|app launched|task updated|task completed|task deleted|reminder added)$/i.test(title)) {
    return body;
  }
  if (/^(approved|denied|settings saved|steward active|steward paused)$/i.test(title)) return title;
  return `${title} · ${body}`;
}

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
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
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
        onDismissRef.current(toast.id);
      }, exitMs);
    },
    [clearAutoTimer, toast.id],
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
    // Keep the axis until the next pointerdown so a short swipe can't also dismiss by tap.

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

  const isErr = /error|failed|unavailable|warning|blocked|safety/i.test(toast.title);
  const Icon = isErr ? CircleAlert : CircleCheck;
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
    <div className="pointer-events-none absolute inset-x-4 top-[calc(env(safe-area-inset-top)+4px)] z-50 flex justify-center">
      <div className="min-w-0 max-w-full animate-toast-in motion-reduce:animate-none!">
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
          className={exitMode === 'none' ? 'pointer-events-auto' : 'pointer-events-none'}
        >
          <button
            type="button"
            data-testid="steward-toast-close"
            onClick={(e) => {
              if (e.detail === 0 || dragRef.current.axis === null) dismiss('fade');
            }}
            className="flex min-h-12 max-w-full cursor-pointer items-center rounded-3xl py-1 select-none active:scale-[0.98]"
          >
            <span className="flex min-w-0 items-center gap-2 rounded-3xl bg-[#242930]/97 px-4 py-2.5 text-left text-sm font-medium text-white shadow-md ring-1 ring-black/5 dark:shadow-none dark:ring-white/12">
              <Icon aria-hidden="true" className={`size-[17px] shrink-0 ${isErr ? 'text-[#ffb36c]' : 'text-[#57e5b2]'}`} />
              <span className="min-w-0 [overflow-wrap:anywhere]">{toastMessage(toast)}</span>
            </span>
            <span className="sr-only">Dismiss notification</span>
          </button>
        </div>
      </div>
    </div>
  );
};
