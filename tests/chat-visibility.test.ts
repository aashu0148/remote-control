import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ChatMessage, ChatRunState } from '../packages/shared/src/index.js';
import {
  ClaudeStreamTracker,
  createStewardHost,
  parseClaudeStreamJson,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Chat Live Visibility (Claude Thinking, Tools, Streaming, Cancel)', () => {
  it('parses stream_event deltas and complete assistant/tool_result frames without duplicates', () => {
    const updates: Array<{ phase: string; statusText: string; traceLen: number; streaming: string }> = [];
    const tracker = new ClaudeStreamTracker((u) => {
      updates.push({
        phase: u.phase,
        statusText: u.statusText,
        traceLen: u.trace.length,
        streaming: u.streamingMarkdown,
      });
    });

    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-4-6' }),
      JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-opus-4-6' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me inspect the open windows first.' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Checking your windows now.' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"command":"./scripts/steward-os.sh list-windows"}' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 2 } }),
      // Complete assistant message mirroring the streamed blocks (must not duplicate!)
      JSON.stringify({
        type: 'assistant',
        message: {
          model: 'claude-opus-4-6',
          content: [
            { type: 'thinking', thinking: 'Let me inspect the open windows first.' },
            { type: 'text', text: 'Checking your windows now.' },
            { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: './scripts/steward-os.sh list-windows' } },
          ],
        },
      }),
      // Tool result
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: '[{"app":"Antigravity","title":"remote-control"}]', is_error: false },
          ],
        },
      }),
      // Second turn: final response streamed
      JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { model: 'claude-opus-4-6' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'You have **Antigravity** open.' } } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }),
      JSON.stringify({ type: 'result', result: 'You have **Antigravity** open.' }),
    ];

    for (const line of lines) {
      tracker.push(line + '\n');
    }

    const res = tracker.getResult();
    expect(res.text).toBe('You have **Antigravity** open.');
    expect(res.model).toBe('claude-opus-4-6');
    expect(res.steps).toEqual(['script:list-windows']);
    expect(res.skillsUsed).toEqual(['list-windows']);

    // Exactly 1 thinking block, 1 intermediate note, and 1 tool call (zero duplicates)
    const thinkingItems = res.trace.filter((t) => t.kind === 'thinking');
    const noteItems = res.trace.filter((t) => t.kind === 'text');
    const toolItems = res.trace.filter((t) => t.kind === 'tool');
    expect(thinkingItems).toHaveLength(1);
    expect(thinkingItems[0].detail).toContain('open windows');
    expect(noteItems).toHaveLength(1);
    expect(noteItems[0].detail).toBe('Checking your windows now.');
    expect(toolItems).toHaveLength(1);
    expect(toolItems[0].title).toBe('OS · list-windows');
    expect(toolItems[0].status).toBe('done');
    expect(toolItems[0].output).toContain('Antigravity');

    // Live updates transitioned through thinking -> tool -> responding
    expect(updates.some((u) => u.phase === 'thinking')).toBe(true);
    expect(updates.some((u) => u.phase === 'tool')).toBe(true);
    expect(updates.some((u) => u.phase === 'responding' && u.streaming.includes('Antigravity'))).toBe(true);
  });

  it('captures tool errors cleanly in parseClaudeStreamJson', () => {
    const raw = [
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'Checking git status in repo.' },
            { type: 'tool_use', id: 'toolu_err', name: 'Read', input: { file_path: '/tmp/missing.ts' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_err', content: [{ type: 'text', text: 'ENOENT: no such file' }], is_error: true },
          ],
        },
      }),
      JSON.stringify({ type: 'result', result: 'The file was missing.' }),
    ].join('\n');

    const parsed = parseClaudeStreamJson(raw);
    expect(parsed.text).toBe('The file was missing.');
    const tool = parsed.trace.find((t) => t.kind === 'tool');
    expect(tool).toBeDefined();
    expect(tool!.title).toBe('Read missing.ts');
    expect(tool!.status).toBe('error');
    expect(tool!.output).toContain('ENOENT');
  });

  it('retries without --include-partial-messages if an older Claude CLI rejects the flag', async () => {
    const homeDir = await makeTempDir('steward-fallback-');
    const mockBin = path.join(homeDir, 'mock-old-claude.cjs');
    await fs.writeFile(
      mockBin,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'if (args.includes("--include-partial-messages")) {',
        '  console.error("error: unknown option \'--include-partial-messages\'");',
        '  process.exit(1);',
        '}',
        'const stdin = fs.readFileSync(0, "utf8").trim();',
        'console.log(JSON.stringify({ type: "result", result: "Fallback OK: " + stdin }));',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.control.pause('test');

    const res = await host.agent.invokeClaudeCli('hello legacy', 'sys');
    expect(res.text).toBe('Fallback OK: hello legacy');
  });

  it('streams live chat_progress over WebSocket (async mode) and supports /api/chat/cancel', async () => {
    const homeDir = await makeTempDir('steward-chat-live-');
    const mockBin = path.join(homeDir, 'mock-stream-claude.cjs');
    await fs.writeFile(
      mockBin,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const prompt = fs.readFileSync(0, "utf8").trim();',
        'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'if (prompt.includes("SLOW_CANCEL")) {',
        '  write({ type: "system", subtype: "init", model: "claude-opus-4-6" });',
        '  write({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } } });',
        '  write({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Deep long analysis..." } } });',
        '  setInterval(() => {}, 1000);',
        '} else {',
        '  write({ type: "system", subtype: "init", model: "claude-opus-4-6" });',
        '  setTimeout(() => {',
        '    write({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } } });',
        '    write({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Inspecting project state." } } });',
        '    write({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });',
        '  }, 40);',
        '  setTimeout(() => {',
        '    write({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "git status" } }] } });',
        '  }, 90);',
        '  setTimeout(() => {',
        '    write({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "On branch main" }] } });',
        '    write({ type: "result", result: "All clean on branch main." });',
        '    process.exit(0);',
        '  }, 150);',
        '}',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.control.pause('test'); // avoids real macOS screenshots during test

    const { port } = await host.listen();
    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '123456' });
    expect(pairRes.status).toBe(200);
    const token = pairRes.body.token as string;

    const progressEvents: ChatRunState[] = [];
    const chatMessages: ChatMessage[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=${encodeURIComponent(token)}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      const ev = JSON.parse(raw.toString('utf8')) as { type: string; payload: unknown };
      if (ev.type === 'chat_progress') progressEvents.push(ev.payload as ChatRunState);
      if (ev.type === 'chat_message') chatMessages.push(ev.payload as ChatMessage);
    });

    // 1. Async chat streams live progress and finishes with persisted trace
    const sendRes = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'check git branch', channel: 'general', async: true });
    expect(sendRes.status).toBe(202);
    expect(sendRes.body.accepted).toBe(true);

    // Wait for Steward reply over WS
    const finalReply = await new Promise<ChatMessage>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for chat_message')), 5000);
      const check = () => {
        const found = chatMessages.find((m) => m.role === 'steward');
        if (found) {
          clearTimeout(deadline);
          resolve(found);
          return;
        }
        setTimeout(check, 25);
      };
      check();
    });

    expect(finalReply.markdown).toBe('All clean on branch main.');
    expect(finalReply.model).toBe('claude-opus-4-6');
    expect(finalReply.durationMs).toBeGreaterThan(0);
    expect(finalReply.trace?.some((t) => t.kind === 'thinking')).toBe(true);
    expect(finalReply.trace?.some((t) => t.kind === 'tool' && t.output === 'On branch main')).toBe(true);
    expect(progressEvents.some((p) => p.status === 'running' && p.phase === 'thinking')).toBe(true);
    expect(progressEvents.some((p) => p.status === 'running' && p.phase === 'tool')).toBe(true);

    // 2. Cancellation stops a long-running Claude turn cleanly
    const prevCount = chatMessages.length;
    const slowRes = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'SLOW_CANCEL test', channel: 'general', async: true });
    expect(slowRes.status).toBe(202);

    // Wait until activeRun is live and thinking
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for slow run')), 3000);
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

    const cancelRes = await request(host.app)
      .post('/api/chat/cancel')
      .set('Authorization', `Bearer ${token}`)
      .send({ channel: 'general' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.cancelled).toBe(true);

    const stoppedReply = await new Promise<ChatMessage>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for stopped reply')), 4000);
      const check = () => {
        const found = chatMessages.slice(prevCount).find((m) => m.role === 'steward');
        if (found) {
          clearTimeout(deadline);
          resolve(found);
          return;
        }
        setTimeout(check, 25);
      };
      check();
    });

    expect(stoppedReply.markdown).toContain('Stopped at your request');
    expect(stoppedReply.trace?.some((t) => t.kind === 'thinking')).toBe(true);
    expect(host.agent.getActiveRun('general')).toBeNull();

    ws.close();
  });
});
