import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { z } from 'zod';

const code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export const cursorInput = z.object({
  actionId: z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/),
  kind: z.enum(['click', 'menu', 'focus', 'scroll', 'type', 'shortcut', 'drag', 'move', 'guide']),
  method: code,
  phase: z.enum(['start', 'heartbeat', 'accepted', 'skipped', 'unverified', 'failed']),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  windowId: z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/).optional(),
  direction: z.enum(['up', 'down']).optional(),
  reason: code.optional(),
}).strict().refine((e) => (e.x === undefined) === (e.y === undefined));
type Update = z.infer<typeof cursorInput>;
type Frame = (Update | { phase: 'clear' }) & { seq: number; sessionId: string; expiresAt: number };

// The executor owns input. This channel owns only the current desktop drawing.
// A late receipt may finish an audit entry but never replace a newer cursor.
export class CursorChannel {
  private readonly sessionId = randomUUID();
  private seq = 0;
  private stream?: Response;
  private ping?: NodeJS.Timeout;
  private expiry?: NodeJS.Timeout;
  private frameTimer?: NodeJS.Timeout;
  private pending?: Frame;
  private current?: string;
  private hiddenUntil = 0;
  private readonly running = new Map<string, number>();
  private readonly finished = new Set<string>();

  constructor(private readonly audit: (event: Update) => void) {}

  subscribe(res: Response): void {
    if (this.stream && !this.stream.destroyed) {
      res.sendStatus(409);
      return;
    }
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    this.stream = res;
    res.write(': connected\n\n');
    const timer = setInterval(() => res.write(': keepalive\n\n'), 1000);
    timer.unref();
    this.ping = timer;
    res.once('close', () => {
      clearInterval(timer);
      if (this.stream === res) {
        this.stream = undefined;
        this.removeDrawing();
      }
    });
  }

  publish(event: Update): boolean {
    const now = Date.now();
    const { actionId, phase } = event;
    if (this.finished.has(actionId)) return false;
    const deadline = this.running.get(actionId);
    if (deadline !== undefined && deadline <= now) {
      this.retire(actionId);
      return false;
    }
    const first = phase === 'start' || (deadline === undefined && (phase === 'skipped' || phase === 'failed'));
    if (first) {
      if (deadline !== undefined) return false;
      this.current = actionId;
    } else if (deadline === undefined) return false;

    const terminal = phase !== 'start' && phase !== 'heartbeat';
    const expiresAt = now + (terminal ? 1400 : 2000);
    if (terminal) {
      this.retire(actionId);
      this.audit(event);
    } else {
      for (const [id, until] of this.running) if (until <= now) this.retire(id);
      this.running.set(actionId, expiresAt);
    }
    if (actionId !== this.current) return true;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => {
      if (this.running.has(actionId)) this.retire(actionId);
      this.removeDrawing();
    }, expiresAt - now);
    this.expiry.unref();
    if (!this.stream || now < this.hiddenUntil) return true;
    this.pending = { ...event, seq: ++this.seq, sessionId: this.sessionId, expiresAt };
    this.frameTimer ??= setTimeout(() => {
      this.frameTimer = undefined;
      if (this.pending && this.pending.expiresAt > Date.now()) this.send(this.pending);
      this.pending = undefined;
    }, 16);
    this.frameTimer.unref();
    return true;
  }

  private retire(id: string): void {
    this.running.delete(id);
    this.finished.add(id);
    if (this.finished.size > 512) this.finished.delete(this.finished.values().next().value!);
  }

  private send(frame: Frame): void {
    if (this.stream && !this.stream.write('data: ' + JSON.stringify(frame) + '\n\n')) {
      // A stalled viewer must reconnect rather than replay buffered movement.
      this.stream.destroy();
    }
  }

  private removeDrawing(): void {
    clearTimeout(this.frameTimer);
    clearTimeout(this.expiry);
    this.frameTimer = this.expiry = undefined;
    this.current = this.pending = undefined;
    this.send({ phase: 'clear', seq: ++this.seq, sessionId: this.sessionId, expiresAt: Date.now() + 2000 });
  }

  hideForCapture(): void {
    this.hiddenUntil = Date.now() + 250;
    this.removeDrawing();
  }

  clear(): void {
    for (const id of this.running.keys()) this.retire(id);
    this.removeDrawing();
  }

  dispose(): void {
    this.clear();
    clearInterval(this.ping);
    this.stream?.end();
    this.stream = undefined;
  }
}
