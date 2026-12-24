import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TOAST_DURATION_MS,
  computeSwipeOpacity,
  shouldDismissSwipe,
  toastMessage,
} from '../packages/pwa/src/components/Toast';

describe('Compact toast text', () => {
  it('uses a single short acknowledgement for routine actions', () => {
    expect(toastMessage({ title: 'Approved', body: 'Action approved for Steward.' })).toBe('Approved');
    expect(toastMessage({ title: 'App Launched', body: 'Opened Notes on your Mac' })).toBe('Opened Notes on your Mac');
  });

  it('keeps the specific error and context even for longer messages', () => {
    const body = 'Could not reconnect to the host. Check that your Mac is awake and connected.';
    expect(toastMessage({ title: 'Error', body })).toBe(body);
    expect(toastMessage({ title: 'Resume Failed', body })).toBe(`Resume Failed · ${body}`);
  });

  it('handles blank or repeated notification fields without extra separators', () => {
    expect(toastMessage({ title: 'Mic muted', body: ' ' })).toBe('Mic muted');
    expect(toastMessage({ title: '', body: 'Connected' })).toBe('Connected');
    expect(toastMessage({ title: 'Connected', body: ' Connected ' })).toBe('Connected');
  });
});

describe('PWA Toast swipe-to-dismiss helpers', () => {
  it('preserves the 4200ms auto-dismiss timing', () => {
    expect(DEFAULT_TOAST_DURATION_MS).toBe(4200);
  });

  it('dismisses when horizontal drag distance meets or exceeds threshold (left or right)', () => {
    // 360px wide mobile toast -> threshold is min(84, max(56, 100.8)) = 84px
    expect(shouldDismissSwipe(84, 0, 360)).toBe(true);
    expect(shouldDismissSwipe(-84, 0, 360)).toBe(true);
    expect(shouldDismissSwipe(120, 0.1, 360)).toBe(true);
    expect(shouldDismissSwipe(-110, -0.1, 360)).toBe(true);
  });

  it('snaps back when drag distance is short and velocity is slow', () => {
    expect(shouldDismissSwipe(40, 0.1, 360)).toBe(false);
    expect(shouldDismissSwipe(-50, -0.2, 360)).toBe(false);
    expect(shouldDismissSwipe(0, 0, 360)).toBe(false);
  });

  it('dismisses on a quick horizontal flick in the same direction', () => {
    expect(shouldDismissSwipe(30, 0.6, 360)).toBe(true);
    expect(shouldDismissSwipe(-28, -0.55, 360)).toBe(true);
  });

  it('does not dismiss when a short flick reverses back toward center', () => {
    // Dragged right 35px, then sharply pulled back left
    expect(shouldDismissSwipe(35, -0.8, 360)).toBe(false);
    // Dragged left 35px, then sharply pulled back right
    expect(shouldDismissSwipe(-35, 0.8, 360)).toBe(false);
  });

  it('fades opacity progressively during horizontal drag with a 0.2 floor', () => {
    expect(computeSwipeOpacity(0)).toBe(1);
    expect(computeSwipeOpacity(110)).toBeCloseTo(0.5, 2);
    expect(computeSwipeOpacity(-110)).toBeCloseTo(0.5, 2);
    expect(computeSwipeOpacity(300)).toBe(0.2);
  });
});
