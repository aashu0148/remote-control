import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CursorChannel, cursorInput } from '../packages/host/src/cursor.js';
import { createStewardHost } from '../packages/host/src/index.js';

const start = { actionId: 'a', kind: 'click', method: 'ax_press', phase: 'start', x: -100, y: 28 } as const;
function subscribe(channel: CursorChannel) {
  const events: Array<Record<string, unknown>> = [];
  const stream = Object.assign(new EventEmitter(), {
    set: vi.fn(), end: vi.fn(),
    write(line: string) {
      if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
      return true;
    },
  });
  channel.subscribe(stream as unknown as Response);
  return { events, stream };
}

describe('desktop cursor', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('coalesces bursts and ignores out of order receipts, duplicate starts and cancelled actions', () => {
    vi.useFakeTimers();
    const audit = vi.fn();
    const channel = new CursorChannel(audit);
    const { events } = subscribe(channel);
    channel.publish(start);
    channel.publish({ ...start, actionId: 'b' });
    channel.publish({ ...start, phase: 'accepted' });
    expect(channel.publish(start)).toBe(false);
    vi.advanceTimersByTime(16);
    expect(events).toMatchObject([{ ...start, actionId: 'b', seq: 2 }]);
    channel.clear();
    expect(channel.publish({ ...start, actionId: 'b', phase: 'accepted' })).toBe(false);
    expect(events.at(-1)?.phase).toBe('clear');
    expect(audit).toHaveBeenCalledOnce();
    channel.dispose();
  });

  it('holds completion for 1400ms and removes a crashed executor after two seconds of silence', () => {
    vi.useFakeTimers();
    const channel = new CursorChannel(vi.fn());
    const { events } = subscribe(channel);
    channel.publish(start);
    vi.advanceTimersByTime(1000);
    channel.publish({ ...start, phase: 'heartbeat' });
    vi.advanceTimersByTime(1999);
    expect(events.at(-1)?.phase).toBe('heartbeat');
    vi.advanceTimersByTime(1);
    expect(events.at(-1)?.phase).toBe('clear');
    expect(channel.publish({ ...start, phase: 'accepted' })).toBe(false);
    channel.publish({ ...start, actionId: 'next' });
    channel.publish({ ...start, actionId: 'next', phase: 'accepted' });
    vi.advanceTimersByTime(1399);
    expect(events.at(-1)?.phase).toBe('accepted');
    vi.advanceTimersByTime(1);
    expect(events.at(-1)?.phase).toBe('clear');
    channel.dispose();
  });

  it('keeps capture clean and never replays a disconnected action', () => {
    vi.useFakeTimers();
    const channel = new CursorChannel(vi.fn());
    const { stream } = subscribe(channel);
    channel.publish(start);
    stream.emit('close');
    const { events } = subscribe(channel);
    channel.publish({ ...start, phase: 'accepted' });
    vi.advanceTimersByTime(30);
    expect(events).toEqual([]);
    channel.publish({ ...start, actionId: 'b' });
    channel.hideForCapture();
    channel.publish({ ...start, actionId: 'b', phase: 'accepted' });
    vi.advanceTimersByTime(260);
    expect(events.map(e => e.phase)).toEqual(['clear']);
    channel.dispose();
  });

  it('requires a loopback token, streams to one renderer and audits skips without payloads', async () => {
    expect(cursorInput.safeParse({ ...start, text: 'private' }).success).toBe(false);
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-test-'));
    await fs.writeFile(path.join(homeDir, 'config.json'), JSON.stringify({ startupState: 'active' }));
    const runtime = await createStewardHost({ homeDir, host: '127.0.0.1', port: 0, disableBackgroundLoops: true });
    const { url } = await runtime.listen();
    const headers = { 'x-steward-internal-token': runtime.internalToken, 'content-type': 'application/json' };
    const endpoint = url + '/internal/cursor';
    const post = (data: unknown) => fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(data) });
    const abort = new AbortController();
    try {
      expect((await fetch(endpoint)).status).toBe(403);
      const stream = await fetch(endpoint, { headers, signal: abort.signal });
      expect(stream.status).toBe(200);
      expect((await fetch(endpoint, { headers })).status).toBe(409);
      expect((await post({ ...start, text: 'private' })).status).toBe(400);
      expect((await post({ ...start, phase: 'skipped', reason: 'requires_system_pointer' })).ok).toBe(true);
      const reader = stream.body!.getReader();
      let received = '';
      while (!received.includes('data: ')) {
        const next = await reader.read();
        if (next.done) throw new Error('premature stream close');
        received += new TextDecoder().decode(next.value);
      }
      expect(received).toContain('requires_system_pointer');
      const audit = (await runtime.store.readAuditLog()).find(e => e.action === 'desktop_action');
      expect(audit?.details).toEqual({ method: 'ax_press', kind: 'click', phase: 'skipped', reason: 'requires_system_pointer' });
      await fetch(url + '/internal/control/pause', { method: 'POST', headers });
      expect((await post({ ...start, actionId: 'c' })).status).toBe(409);
    } finally {
      abort.abort();
      await runtime.close();
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  }, 15000);
});
