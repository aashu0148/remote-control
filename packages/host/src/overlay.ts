import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  OverlayAnnotationInputSchema,
  type OverlayAnnotation,
  type OverlayAnnotationInput,
  type OverlayColor,
} from '@steward/shared';

const DEFAULT_TTL_MS = 10_000;
const PULSE_TTL_MS = 1_400;
const MAX_ACTIVE_OVERLAYS = 32;

export interface OverlayManagerOptions {
  getScreenBounds?: () => { width: number; height: number };
  isEnabled?: () => boolean;
}

/**
 * Coordinates real-time "Show vs. Do" screen annotations synchronized across both:
 *  - macOS desktop transparent overlay (`StewardBanner.swift` via `/internal/overlay`)
 *  - Mobile `LiveView.tsx` vector HUD (`overlay_updated` over `/ws/events`)
 */
export class OverlayManager extends EventEmitter {
  private readonly items = new Map<string, OverlayAnnotation>();
  private readonly getScreenBounds?: () => { width: number; height: number };
  private readonly isEnabled?: () => boolean;
  private expiryTimer: NodeJS.Timeout | null = null;

  constructor(options: OverlayManagerOptions = {}) {
    super();
    this.getScreenBounds = options.getScreenBounds;
    this.isEnabled = options.isEnabled;
  }

  public add(rawInput: OverlayAnnotationInput, nowMs = Date.now()): OverlayAnnotation | null {
    if (this.isEnabled && !this.isEnabled()) {
      return null;
    }
    const parsed = OverlayAnnotationInputSchema.parse(rawInput);
    this.pruneExpiredInternal(nowMs);

    const bounds = this.getScreenBounds?.() ?? { width: 1440, height: 900 };
    const defaultTtl = parsed.kind === 'cursor_pulse' ? PULSE_TTL_MS : DEFAULT_TTL_MS;
    const ttlMs = parsed.ttlMs ?? defaultTtl;
    const id = parsed.id?.trim() || `ov_${nowMs}_${crypto.randomBytes(2).toString('hex')}`;

    const annotation: OverlayAnnotation = {
      id,
      kind: parsed.kind,
      x: Math.round(parsed.x),
      y: Math.round(parsed.y),
      ...(parsed.width !== undefined ? { width: Math.round(parsed.width) } : {}),
      ...(parsed.height !== undefined ? { height: Math.round(parsed.height) } : {}),
      ...(parsed.label?.trim() ? { label: parsed.label.trim() } : {}),
      color: parsed.color ?? (parsed.kind === 'cursor_pulse' ? 'emerald' : 'amber'),
      ...(parsed.windowId ? { windowId: parsed.windowId } : {}),
      screenWidth: parsed.screenWidth ?? Math.max(320, bounds.width),
      screenHeight: parsed.screenHeight ?? Math.max(240, bounds.height),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
    };

    this.items.set(id, annotation);
    while (this.items.size > MAX_ACTIVE_OVERLAYS) {
      const oldestKey = this.items.keys().next().value;
      if (!oldestKey) break;
      this.items.delete(oldestKey);
    }

    this.scheduleNextExpiry(nowMs);
    this.emitChange(nowMs);
    return annotation;
  }

  public pulsePoint(
    x: number,
    y: number,
    options: { label?: string; windowId?: string; color?: OverlayColor; ttlMs?: number } = {},
  ): OverlayAnnotation | null {
    return this.add({
      kind: 'cursor_pulse',
      x,
      y,
      label: options.label,
      windowId: options.windowId,
      color: options.color ?? 'emerald',
      ttlMs: options.ttlMs ?? PULSE_TTL_MS,
    });
  }

  public remove(id: string, nowMs = Date.now()): boolean {
    const deleted = this.items.delete(id);
    this.pruneExpiredInternal(nowMs);
    this.scheduleNextExpiry(nowMs);
    if (deleted) {
      this.emitChange(nowMs);
    }
    return deleted;
  }

  public clear(): void {
    if (this.items.size === 0) return;
    this.items.clear();
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    this.emit('change', [] as OverlayAnnotation[]);
  }

  public listActive(nowMs = Date.now()): OverlayAnnotation[] {
    const pruned = this.pruneExpiredInternal(nowMs);
    if (pruned) {
      this.scheduleNextExpiry(nowMs);
      this.emit('change', Array.from(this.items.values()));
    }
    return Array.from(this.items.values());
  }

  public dispose(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    this.items.clear();
    this.removeAllListeners();
  }

  private pruneExpiredInternal(nowMs: number): boolean {
    let removed = false;
    for (const [id, item] of this.items.entries()) {
      const exp = Date.parse(item.expiresAt);
      if (!Number.isFinite(exp) || exp <= nowMs) {
        this.items.delete(id);
        removed = true;
      }
    }
    return removed;
  }

  private scheduleNextExpiry(nowMs: number): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    let earliestExp = Infinity;
    for (const item of this.items.values()) {
      const exp = Date.parse(item.expiresAt);
      if (Number.isFinite(exp) && exp < earliestExp) {
        earliestExp = exp;
      }
    }
    if (!Number.isFinite(earliestExp)) return;
    const delay = Math.max(25, earliestExp - nowMs + 15);
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      const now = Date.now();
      if (this.pruneExpiredInternal(now)) {
        this.emitChange(now);
      }
      this.scheduleNextExpiry(now);
    }, delay);
    this.expiryTimer.unref?.();
  }

  private emitChange(nowMs: number): void {
    this.pruneExpiredInternal(nowMs);
    this.emit('change', Array.from(this.items.values()));
  }
}
