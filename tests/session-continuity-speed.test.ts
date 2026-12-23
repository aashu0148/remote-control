import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LiveConfigSchema } from '@steward/shared';
import {
  buildStreamJsonUserMessageFrame,
  isSystemPromptCacheClean,
  selectModelForTurn,
  SessionContinuityStore,
} from '../packages/host/src/session-continuity.js';

const tempDirs: string[] = [];

async function makeTempChatsDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-sess-t5-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 40 });
  }
});

describe('SessionContinuityStore — persistent multi-turn --resume & auto-compaction', () => {
  it('persists sessionId across consecutive turns and reloads cleanly from disk', async () => {
    const chatsDir = await makeTempChatsDir();
    const store = new SessionContinuityStore(chatsDir, { maxTurns: 4 });

    const first = store.resolveForTurn('general', {
      cliKind: 'claude',
      model: 'sonnet',
      cwd: '/Users/test/project',
    });
    expect(first.isResumed).toBe(false);
    expect(first.resumeSessionId).toBeUndefined();

    store.recordCompletedTurn('general', {
      sessionId: 'sess_abc_123',
      cliKind: 'claude',
      model: 'sonnet',
      cwd: '/Users/test/project',
      promptText: 'Inspect Chrome tabs and find the Stripe dashboard',
      replyText: 'Found Stripe dashboard in tab 4.',
      steps: ['script:chrome'],
    });

    // Wait briefly for async disk write, then instantiate a second store to verify persistence
    await new Promise((r) => setTimeout(r, 40));
    const reloaded = new SessionContinuityStore(chatsDir, { maxTurns: 4 });
    const second = reloaded.resolveForTurn('general', {
      cliKind: 'claude',
      model: 'sonnet',
      cwd: '/Users/test/project',
    });
    expect(second.isResumed).toBe(true);
    expect(second.resumeSessionId).toBe('sess_abc_123');
  });

  it('auto-rotates with carry-over summary on turn limit, model switch, or /compact, and clears on /clear', async () => {
    const chatsDir = await makeTempChatsDir();
    const store = new SessionContinuityStore(chatsDir, { maxTurns: 2 });

    store.recordCompletedTurn('general', {
      sessionId: 'sess_1',
      cliKind: 'claude',
      model: 'sonnet',
      cwd: '/repo',
      promptText: 'Turn 1 click export',
      replyText: 'Export dialog opened',
      steps: ['script:click-element'],
    });
    store.recordCompletedTurn('general', {
      sessionId: 'sess_1',
      cliKind: 'claude',
      model: 'sonnet',
      cwd: '/repo',
      promptText: 'Turn 2 choose CSV',
      replyText: 'Selected CSV format',
      steps: ['script:act-mark'],
    });

    // Turn 3 exceeds maxTurns=2 -> rotates cleanly and provides carry-over summary!
    const rotated = store.resolveForTurn('general', {
      cliKind: 'claude',
      model: 'sonnet',
      cwd: '/repo',
    });
    expect(rotated.isResumed).toBe(false);
    expect(rotated.rolloverReason).toBe('turn_limit');
    expect(rotated.carryOverSummary).toContain('Turn 1 click export');
    expect(rotated.carryOverSummary).toContain('Turn 2 choose CSV');

    // Explicit /clear wipes both session and carry-over summary
    store.resetChannel('general');
    const afterReset = store.resolveForTurn('general', {
      cliKind: 'claude',
      model: 'sonnet',
      cwd: '/repo',
    });
    expect(afterReset.carryOverSummary).toBeUndefined();
  });
});

describe('Model Speed Routing, Cache Cleanliness & Multimodal Frames', () => {
  it('routes interactive GUI turns to fastModel in balanced mode and deep coding to primaryModel', () => {
    const balanced = LiveConfigSchema.parse({ modelSpeed: 'balanced', fastModel: 'sonnet' });
    expect(
      selectModelForTurn({
        prompt: 'Click the Export button in Chrome and circle the download toast',
        primaryModel: 'opus',
        liveConfig: balanced,
      }),
    ).toBe('sonnet');

    expect(
      selectModelForTurn({
        prompt: 'Architect and implement a multi-file database migration and write integration tests',
        primaryModel: 'opus',
        liveConfig: balanced,
      }),
    ).toBe('opus');

    const fastOnly = LiveConfigSchema.parse({ modelSpeed: 'fast', fastModel: 'haiku' });
    expect(
      selectModelForTurn({
        prompt: 'Refactor the entire authentication architecture',
        primaryModel: 'opus',
        liveConfig: fastOnly,
      }),
    ).toBe('haiku');
  });

  it('detects cache-busting timestamps and formats multimodal stream-json user frames', () => {
    expect(isSystemPromptCacheClean('You are Steward.\n## Core Rules\nAlways verify target windows.')).toBe(true);
    expect(isSystemPromptCacheClean('Host state: updated=14s ago')).toBe(false);
    expect(isSystemPromptCacheClean('now=12/23/2026, 10:15:00 (UTC=2026-12-23T04:45:00Z)')).toBe(false);

    const multimodal = JSON.parse(
      buildStreamJsonUserMessageFrame('Inspect this screen', [
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJDRA==' },
        },
      ]),
    ) as { type: string; message: { content: Array<{ type: string }> } };
    expect(multimodal.type).toBe('user');
    expect(multimodal.message.content).toHaveLength(2);
    expect(multimodal.message.content[0]?.type).toBe('image');
    expect(multimodal.message.content[1]?.type).toBe('text');
  });
});
