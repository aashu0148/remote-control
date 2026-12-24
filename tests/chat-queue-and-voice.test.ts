import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HandsFreeVoiceDock } from '../packages/pwa/src/components/HandsFreeVoiceDock';
import type { ChatMessage, ChatRunState, QueuedChatItem } from '../packages/shared/src/index.js';
import {
  ChatQueueManager,
  createStewardHost,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';
import {
  SPEECH_RMS_THRESHOLD,
  VOICE_BAR_COUNT,
  computeAudioRms,
  computeVoiceWaveformBars,
} from '../packages/pwa/src/components/VoiceInputButton';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function deferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Hands-free voice controls', () => {
  it.each([true, false])('keeps Stop and send alongside the microphone (muted=%s)', muted => {
    const render = (hasRecording: boolean) => renderToStaticMarkup(createElement(HandsFreeVoiceDock, {
      conversation: true, voiceEnabled: true,
      handsFree: {
        muted, hasRecording, isListening: !muted, isSpeaking: false, finishing: false, pendingCount: 0,
        audioLevel: 0, waveformBars: Array(VOICE_BAR_COUNT).fill(0), partialText: '',
        toggleMute: () => {}, stopAndSend: () => {},
      },
    }));
    const html = render(true);
    expect(html).toContain(muted ? 'Unmute microphone' : 'Mute microphone');
    expect(html).toContain('aria-label="Stop and send"');
    expect(html).not.toContain('disabled=""');
    expect(render(false)).toMatch(/aria-label="Stop and send"[^>]*disabled=""/);
  });
});

describe('ChatQueueManager unit logic', () => {
  it('queues messages sent during an active run and drains them in strict FIFO order', async () => {
    const executed: string[] = [];
    const queueSnapshots: string[][] = [];
    const gates = new Map<string, ReturnType<typeof deferred>>();

    const manager = new ChatQueueManager({
      executeItem: async (_ch, item) => {
        executed.push(item.message);
        const gate = gates.get(item.message);
        if (gate) await gate.promise;
      },
      steerItem: async () => false,
      onQueueChange: (_ch, items) => {
        queueSnapshots.push(items.map((i) => i.message));
      },
    });

    const g1 = deferred();
    const g2 = deferred();
    const g3 = deferred();
    gates.set('first', g1);
    gates.set('second', g2);
    gates.set('third', g3);

    const r1 = manager.submit('general', { message: 'first' });
    expect(r1.queued).toBe(false);
    expect(manager.isRunning('general')).toBe(true);
    expect(executed).toEqual(['first']);

    const r2 = manager.submit('general', { message: 'second' });
    const r3 = manager.submit('general', { message: 'third' });
    expect(r2.queued).toBe(true);
    expect(r3.queued).toBe(true);
    expect(manager.getQueue('general').map((i) => i.message)).toEqual(['second', 'third']);
    // Active run was NOT interrupted
    expect(executed).toEqual(['first']);

    // Finish first -> second starts automatically
    g1.resolve();
    await new Promise((r) => setTimeout(r, 15));
    expect(executed).toEqual(['first', 'second']);
    expect(manager.getQueue('general').map((i) => i.message)).toEqual(['third']);

    // Finish second -> third starts automatically
    g2.resolve();
    await new Promise((r) => setTimeout(r, 15));
    expect(executed).toEqual(['first', 'second', 'third']);
    expect(manager.getQueue('general')).toEqual([]);

    // Finish third -> channel becomes idle
    g3.resolve();
    await r1.done;
    expect(manager.isRunning('general')).toBe(false);
    expect(queueSnapshots).toEqual([['second'], ['second', 'third'], ['third'], []]);
  });

  it('supports deleting a queued item so it never executes', async () => {
    const executed: string[] = [];
    const g1 = deferred();

    const manager = new ChatQueueManager({
      executeItem: async (_ch, item) => {
        executed.push(item.message);
        if (item.message === 'run-1') await g1.promise;
      },
      steerItem: async () => false,
    });

    const r1 = manager.submit('general', { message: 'run-1' });
    const r2 = manager.submit('general', { message: 'drop-me' });
    const r3 = manager.submit('general', { message: 'keep-me' });

    const del = manager.deleteItem('general', r2.item.id);
    expect(del.deleted).toBe(true);
    expect(del.queue.map((i) => i.message)).toEqual(['keep-me']);
    expect(manager.deleteItem('general', 'missing-id').deleted).toBe(false);

    g1.resolve();
    await r1.done;
    expect(executed).toEqual(['run-1', 'keep-me']);
    expect(r3.queued).toBe(true);
  });

  it('sendNow steers an active run without killing it and preserves remaining queued items', async () => {
    const executed: string[] = [];
    const steered: string[] = [];
    const g1 = deferred();

    const manager = new ChatQueueManager({
      executeItem: async (_ch, item) => {
        executed.push(item.message);
        if (item.message === 'base-run') await g1.promise;
      },
      steerItem: async (_ch, item) => {
        steered.push(item.message);
        return true;
      },
    });

    const r1 = manager.submit('general', { message: 'base-run' });
    const q1 = manager.submit('general', { message: 'stay-queued' });
    const q2 = manager.submit('general', { message: 'urgent-steer' });
    expect(q1.queued).toBe(true);
    expect(q2.queued).toBe(true);

    // Click "Send now" on the 2nd queued item while base-run is still active
    const sendNowRes = await manager.sendNow('general', q2.item.id);
    expect(sendNowRes.found).toBe(true);
    expect(sendNowRes.action).toBe('steered');
    expect(steered).toEqual(['urgent-steer']);
    expect(manager.getQueue('general').map((i) => i.message)).toEqual(['stay-queued']);
    // base-run is still running!
    expect(manager.isRunning('general')).toBe(true);
    expect(executed).toEqual(['base-run']);

    // Finish base-run -> stay-queued drains next
    g1.resolve();
    await r1.done;
    expect(executed).toEqual(['base-run', 'stay-queued']);
    expect(manager.getQueue('general')).toEqual([]);
  });

  it('pauses auto-drain after explicit cancel and lets sendNow start a queued item while idle', async () => {
    const executed: string[] = [];
    const g1 = deferred();

    const manager = new ChatQueueManager({
      executeItem: async (_ch, item) => {
        executed.push(item.message);
        if (item.message === 'cancelled-run') await g1.promise;
      },
      steerItem: async () => false,
    });

    const r1 = manager.submit('general', { message: 'cancelled-run' });
    const q1 = manager.submit('general', { message: 'next-1' });
    const q2 = manager.submit('general', { message: 'next-2' });

    manager.markCancelled('general');
    g1.resolve();
    await r1.done;

    // Queue stayed intact after explicit stop
    expect(manager.isRunning('general')).toBe(false);
    expect(executed).toEqual(['cancelled-run']);
    expect(manager.getQueue('general').map((i) => i.message)).toEqual(['next-1', 'next-2']);

    // Clicking "Send now" while idle launches next-1 and then drains next-2
    const started = await manager.sendNow('general', q1.item.id);
    expect(started.found).toBe(true);
    expect(started.action).toBe('started');
    await started.done;
    expect(executed).toEqual(['cancelled-run', 'next-1', 'next-2']);
    expect(q2.queued).toBe(true);
  });

  it('isolates queues independently across channels', async () => {
    const executed: string[] = [];
    const gGeneral = deferred();

    const manager = new ChatQueueManager({
      executeItem: async (ch, item) => {
        executed.push(`${ch}:${item.message}`);
        if (ch === 'general') await gGeneral.promise;
      },
      steerItem: async () => false,
    });

    const rGen = manager.submit('general', { message: 'gen-1' });
    const rTask = manager.submit('task:t1', { message: 'task-1' });
    expect(rGen.queued).toBe(false);
    expect(rTask.queued).toBe(false);
    await rTask.done;
    expect(executed).toEqual(['general:gen-1', 'task:t1:task-1']);

    gGeneral.resolve();
    await rGen.done;
  });
});

describe('Host Chat Queue + Live Stream-JSON Steering Integration', () => {
  it('queues messages during an active run, deletes one, steers another into the live PID without killing it, and drains remaining FIFO', async () => {
    const homeDir = await makeTempDir('steward-queue-steer-');
    const releaseFile = path.join(homeDir, 'release-run-1');
    const mockBin = path.join(homeDir, 'mock-steer-claude.cjs');

    // Mock streaming-input Claude CLI (--input-format stream-json --replay-user-messages)
    await fs.writeFile(
      mockBin,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const readline = require("node:readline");',
        `const releasePath = ${JSON.stringify(releaseFile)};`,
        'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'let initialPrompt = null;',
        'const steers = [];',
        'let waitingTimer = null;',
        'write({ type: "system", subtype: "init", model: "claude-opus-4-6" });',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const frame = JSON.parse(line);',
        '  if (frame.type !== "user") return;',
        '  const content = String(frame.message?.content ?? "");',
        '  // Replay user message back on stdout for acknowledgment',
        '  write({ type: "user", message: { role: "user", content } });',
        '  if (initialPrompt === null) {',
        '    initialPrompt = content.split("\\n[User Request]\\n").at(-1);',
        '    if (initialPrompt.includes("HOLD_UNTIL_RELEASE")) {',
        '      write({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } } });',
        '      write({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Working on task 1..." } } });',
        '      waitingTimer = setInterval(() => {',
        '        if (fs.existsSync(releasePath)) {',
        '          clearInterval(waitingTimer);',
        '          write({ type: "result", result: `PID=${process.pid} INITIAL=${initialPrompt} STEERS=${steers.join("|")}` });',
        '        }',
        '      }, 30);',
        '    } else {',
        '      setTimeout(() => {',
        '        write({ type: "result", result: `PID=${process.pid} FOLLOWUP=${initialPrompt}` });',
        '      }, 40);',
        '    }',
        '  } else {',
        '    steers.push(content);',
        '    write({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "text" } } });',
        '    write({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Got steer update!" } } });',
        '  }',
        '});',
        'rl.on("close", () => {',
        '  if (waitingTimer) clearInterval(waitingTimer);',
        '  process.exit(0);',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.config.claude.inputFormat = 'stream-json';
    host.control.pause('test');

    const { port } = await host.listen();
    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '123456' });
    const token = pairRes.body.token as string;

    const queueEvents: Array<{ channel: string; items: QueuedChatItem[] }> = [];
    const progressEvents: ChatRunState[] = [];
    const chatMessages: ChatMessage[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=${encodeURIComponent(token)}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      const ev = JSON.parse(raw.toString('utf8')) as { type: string; payload: unknown };
      if (ev.type === 'chat_queue') queueEvents.push(ev.payload as { channel: string; items: QueuedChatItem[] });
      if (ev.type === 'chat_progress') progressEvents.push(ev.payload as ChatRunState);
      if (ev.type === 'chat_message') chatMessages.push(ev.payload as ChatMessage);
    });

    // 1. Start long-running first turn
    const r1 = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'HOLD_UNTIL_RELEASE step one', channel: 'general', async: true });
    expect(r1.status).toBe(202);
    expect(r1.body.queued).toBe(false);

    // Wait until run 1 is actively running & thinking inside Claude CLI
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for run 1 thinking')), 4000);
      const poll = () => {
        const active = host.agent.getActiveRun('general');
        if (active && active.trace.some((t) => t.kind === 'thinking')) {
          clearTimeout(deadline);
          resolve();
          return;
        }
        setTimeout(poll, 25);
      };
      poll();
    });

    // 2. Send 3 follow-up messages while run 1 is active -> all 3 queue without killing run 1
    const q1 = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'queued follow-up A', channel: 'general', async: true });
    const q2 = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'queued delete B', channel: 'general', async: true });
    const q3 = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'steer immediately C', channel: 'general', async: true });

    expect(q1.status).toBe(202);
    expect(q1.body.queued).toBe(true);
    expect(q2.body.queued).toBe(true);
    expect(q3.body.queued).toBe(true);
    expect(q3.body.queue.map((i: QueuedChatItem) => i.message)).toEqual([
      'queued follow-up A',
      'queued delete B',
      'steer immediately C',
    ]);

    // GET /api/chat returns the queue too
    const getRes = await request(host.app)
      .get('/api/chat?channel=general')
      .set('Authorization', `Bearer ${token}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.queue.map((i: QueuedChatItem) => i.message)).toEqual([
      'queued follow-up A',
      'queued delete B',
      'steer immediately C',
    ]);

    // 3. Delete item B from the queue
    const delRes = await request(host.app)
      .delete(`/api/chat/queue/${encodeURIComponent(q2.body.queueItem.id)}?channel=general`)
      .set('Authorization', `Bearer ${token}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.deleted).toBe(true);
    expect(delRes.body.queue.map((i: QueuedChatItem) => i.message)).toEqual([
      'queued follow-up A',
      'steer immediately C',
    ]);

    // 4. "Send now" on item C -> steers the live active run WITHOUT killing it!
    const steerRes = await request(host.app)
      .post(`/api/chat/queue/${encodeURIComponent(q3.body.queueItem.id)}/send-now`)
      .set('Authorization', `Bearer ${token}`)
      .send({ channel: 'general' });
    expect(steerRes.status).toBe(200);
    expect(steerRes.body.action).toBe('steered');
    expect(steerRes.body.queue.map((i: QueuedChatItem) => i.message)).toEqual(['queued follow-up A']);

    // Wait briefly for the mock CLI to receive the steer frame and emit the streaming text delta
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for steer acknowledgement')), 3000);
      const poll = () => {
        const active = host.agent.getActiveRun('general');
        if (active && active.streamingMarkdown.includes('Got steer update')) {
          clearTimeout(deadline);
          resolve();
          return;
        }
        setTimeout(poll, 25);
      };
      poll();
    });

    // Release run 1 -> finishes with steered content, then automatically drains queued follow-up A!
    await fs.writeFile(releaseFile, 'go\n', 'utf8');

    // Wait until BOTH steward replies arrive (run 1 steered + queued follow-up A)
    const stewardReplies = await new Promise<ChatMessage[]>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for both steward replies')), 6000);
      const poll = () => {
        const replies = chatMessages.filter((m) => m.role === 'steward');
        if (replies.length >= 2) {
          clearTimeout(deadline);
          resolve(replies);
          return;
        }
        setTimeout(poll, 30);
      };
      poll();
    });

    // Run 1 received the mid-run steer WITHOUT being killed!
    expect(stewardReplies[0].markdown).toContain('INITIAL=HOLD_UNTIL_RELEASE step one');
    expect(stewardReplies[0].markdown).toContain('steer immediately C');
    expect(stewardReplies[0].trace?.some((t) => t.title === 'Steered by user')).toBe(true);

    // Queued follow-up A drained automatically right after run 1 finished, in a fresh turn
    expect(stewardReplies[1].markdown).toContain('FOLLOWUP=queued follow-up A');

    // Deleted item B never executed and never appeared in chat history
    const allTexts = chatMessages.map((m) => m.markdown).join('\n');
    expect(allTexts).not.toContain('queued delete B');

    // Queue is now empty and WS received live chat_queue updates
    expect(host.chatQueue.getQueue('general')).toEqual([]);
    expect(queueEvents.length).toBeGreaterThanOrEqual(4);
    expect(progressEvents.some((p) => p.trace.some((t) => t.title === 'Steered by user'))).toBe(true);

    ws.close();
  });
});

describe('Voice recording pill waveform helpers', () => {
  it('detects silence cleanly and flattens waveform bars', () => {
    const silence = new Float32Array(256); // all zeros
    expect(computeAudioRms(silence)).toBe(0);

    const lowHum = new Float32Array(256).fill(SPEECH_RMS_THRESHOLD * 0.4);
    const res = computeVoiceWaveformBars(computeAudioRms(lowHum), null, 1);
    expect(res.isSpeaking).toBe(false);
    expect(res.level).toBe(0);
    expect(res.bars).toHaveLength(VOICE_BAR_COUNT);
    expect(res.bars.every((b) => b === 0.12)).toBe(true);
  });

  it('reacts dynamically to speech energy and dances across ticks', () => {
    const speech = new Float32Array(256);
    for (let i = 0; i < speech.length; i++) {
      speech[i] = Math.sin(i * 0.25) * 0.18;
    }
    const rms = computeAudioRms(speech);
    expect(rms).toBeGreaterThan(SPEECH_RMS_THRESHOLD);

    const freqBins = new Uint8Array(64).fill(160);
    const frame1 = computeVoiceWaveformBars(rms, freqBins, 1);
    const frame2 = computeVoiceWaveformBars(rms, freqBins, 4);

    expect(frame1.isSpeaking).toBe(true);
    expect(frame1.level).toBeGreaterThan(0.2);
    expect(frame1.bars).toHaveLength(VOICE_BAR_COUNT);
    expect(Math.max(...frame1.bars)).toBeGreaterThan(0.45);
    // Dancing animation moves bars across ticks
    expect(frame1.bars).not.toEqual(frame2.bars);
  });
});
