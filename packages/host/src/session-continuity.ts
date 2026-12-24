import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { LiveConfig } from '@steward/shared';
import type { AgentCliKind } from './agent-cli.js';
import type { AnthropicImageContentBlock } from './live-perception.js';

export const DEFAULT_MAX_SESSION_TURNS = 24;
export const DEFAULT_MAX_SESSION_CHARS = 180_000;
export const DEFAULT_SESSION_IDLE_TTL_MS = 6 * 60 * 60_000; // 6 hours
// Codex fixes dynamic tools at thread/start. Resume cannot add missing tools.
const CODEX_TOOL_VERSION = 1;

export interface ChannelSessionRecord {
  channel: string;
  sessionId: string;
  cliKind: AgentCliKind;
  codexToolVersion?: number;
  model: string;
  cwd: string;
  turnCount: number;
  estimatedChars: number;
  recentTurnSummaries: string[];
  carryOverSummary?: string;
  createdAt: string;
  updatedAt: string;
}

interface PersistedSessionsFile {
  sessions: Record<string, ChannelSessionRecord>;
  carryOverByChannel: Record<string, string>;
}

export interface SessionResolution {
  resumeSessionId?: string;
  isResumed: boolean;
  carryOverSummary?: string;
  rolloverReason?: 'turn_limit' | 'char_limit' | 'ttl_expired' | 'config_changed';
}

/**
 * Manages persistent `--resume <sessionId>` continuity per conversation channel so
 * Steward preserves full tool-call outputs, UI inspection trees, and reasoning across
 * multi-turn workarounds — automatically compacting/rolling over before context bloat.
 */
export class SessionContinuityStore {
  private readonly filePath: string;
  private readonly maxTurns: number;
  private readonly maxChars: number;
  private readonly idleTtlMs: number;
  private loaded = false;
  private sessions = new Map<string, ChannelSessionRecord>();
  private carryOverByChannel = new Map<string, string>();
  private saveChain: Promise<void> = Promise.resolve();

  constructor(
    chatsDir: string,
    options: {
      maxTurns?: number;
      maxChars?: number;
      idleTtlMs?: number;
    } = {},
  ) {
    this.filePath = path.join(chatsDir, 'sessions.json');
    this.maxTurns = Math.max(2, options.maxTurns ?? DEFAULT_MAX_SESSION_TURNS);
    this.maxChars = Math.max(10_000, options.maxChars ?? DEFAULT_MAX_SESSION_CHARS);
    this.idleTtlMs = Math.max(60_000, options.idleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = fsSync.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedSessionsFile>;
      if (parsed.sessions && typeof parsed.sessions === 'object') {
        for (const [ch, rec] of Object.entries(parsed.sessions)) {
          if (rec && typeof rec.sessionId === 'string' && rec.sessionId.trim()) {
            this.sessions.set(ch, {
              ...rec,
              recentTurnSummaries: Array.isArray(rec.recentTurnSummaries) ? rec.recentTurnSummaries : [],
            });
          }
        }
      }
      if (parsed.carryOverByChannel && typeof parsed.carryOverByChannel === 'object') {
        for (const [ch, summary] of Object.entries(parsed.carryOverByChannel)) {
          if (typeof summary === 'string' && summary.trim()) {
            this.carryOverByChannel.set(ch, summary.trim());
          }
        }
      }
    } catch {
      // Fresh session store
    }
  }

  private persistAsync(): void {
    const payload: PersistedSessionsFile = {
      sessions: Object.fromEntries(this.sessions.entries()),
      carryOverByChannel: Object.fromEntries(this.carryOverByChannel.entries()),
    };
    const json = JSON.stringify(payload, null, 2) + '\n';
    const op = this.saveChain.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
      try {
        await fs.writeFile(tmp, json, 'utf8');
        await fs.rename(tmp, this.filePath);
      } catch {
        await fs.unlink(tmp).catch(() => undefined);
        await fs.writeFile(this.filePath, json, 'utf8');
      }
    });
    this.saveChain = op.catch(() => undefined);
  }

  public async flush(): Promise<void> {
    await this.saveChain;
  }

  public getRecord(channel: string): ChannelSessionRecord | undefined {
    this.ensureLoaded();
    const rec = this.sessions.get(channel);
    return rec ? { ...rec, recentTurnSummaries: [...rec.recentTurnSummaries] } : undefined;
  }

  public resolveForTurn(
    channel: string,
    criteria: {
      cliKind: AgentCliKind;
      model: string;
      cwd: string;
      nowMs?: number;
    },
  ): SessionResolution {
    this.ensureLoaded();
    const nowMs = criteria.nowMs ?? Date.now();
    const existing = this.sessions.get(channel);
    const pendingCarry = this.carryOverByChannel.get(channel);

    if (!existing) {
      return {
        isResumed: false,
        carryOverSummary: pendingCarry,
      };
    }

    const updatedMs = Date.parse(existing.updatedAt);
    const ageMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : Infinity;

    let rolloverReason: SessionResolution['rolloverReason'];
    if (
      existing.cliKind !== criteria.cliKind ||
      (existing.cliKind === 'codex' && existing.codexToolVersion !== CODEX_TOOL_VERSION) ||
      existing.model !== criteria.model ||
      path.resolve(existing.cwd) !== path.resolve(criteria.cwd)
    ) {
      rolloverReason = 'config_changed';
    } else if (ageMs > this.idleTtlMs) {
      rolloverReason = 'ttl_expired';
    } else if (existing.turnCount >= this.maxTurns) {
      rolloverReason = 'turn_limit';
    } else if (existing.estimatedChars >= this.maxChars) {
      rolloverReason = 'char_limit';
    }

    if (rolloverReason) {
      const autoSummary = this.buildRolloverSummary(existing, rolloverReason);
      this.sessions.delete(channel);
      if (autoSummary) {
        this.carryOverByChannel.set(channel, autoSummary);
      }
      this.persistAsync();
      return {
        isResumed: false,
        carryOverSummary: autoSummary || pendingCarry,
        rolloverReason,
      };
    }

    return {
      resumeSessionId: existing.sessionId,
      isResumed: true,
    };
  }

  public recordCompletedTurn(
    channel: string,
    meta: {
      sessionId?: string;
      cliKind: AgentCliKind;
      model: string;
      cwd: string;
      promptText: string;
      replyText: string;
      steps?: string[];
      nowMs?: number;
    },
  ): void {
    this.ensureLoaded();
    const sid = meta.sessionId?.trim();
    if (!sid) return;

    const nowIso = new Date(meta.nowMs ?? Date.now()).toISOString();
    const prev = this.sessions.get(channel);
    const sameSession = prev && prev.sessionId === sid;
    const stepStr = meta.steps && meta.steps.length > 0 ? ` [${meta.steps.slice(0, 4).join(', ')}]` : '';
    const snippet = `- User: ${meta.promptText.replace(/\s+/g, ' ').slice(0, 140)} -> Steward${stepStr}: ${meta.replyText.replace(/\s+/g, ' ').slice(0, 200)}`;

    const summaries = sameSession ? [...prev.recentTurnSummaries, snippet].slice(-10) : [snippet];
    const addedChars = meta.promptText.length + meta.replyText.length + (meta.steps?.length ?? 0) * 320;

    // Once a new session records its first turn, any prior carry-over summary is now baked into that session
    this.carryOverByChannel.delete(channel);

    this.sessions.set(channel, {
      channel,
      sessionId: sid,
      cliKind: meta.cliKind,
      ...(meta.cliKind === 'codex' ? { codexToolVersion: CODEX_TOOL_VERSION } : {}),
      model: meta.model,
      cwd: path.resolve(meta.cwd),
      turnCount: sameSession ? prev.turnCount + 1 : 1,
      estimatedChars: sameSession ? prev.estimatedChars + addedChars : addedChars,
      recentTurnSummaries: summaries,
      createdAt: sameSession ? prev.createdAt : nowIso,
      updatedAt: nowIso,
    });
    this.persistAsync();
  }

  /** Recent turns of the live session, for a different CLI that cannot resume it. */
  public getHandoffSummary(channel: string): string {
    this.ensureLoaded();
    const existing = this.sessions.get(channel);
    return existing ? this.buildRolloverSummary(existing, 'config_changed') : '';
  }

  public invalidateSession(channel: string, preserveSummary = true): void {
    this.ensureLoaded();
    const existing = this.sessions.get(channel);
    if (existing && preserveSummary && existing.recentTurnSummaries.length > 0) {
      this.carryOverByChannel.set(channel, this.buildRolloverSummary(existing, 'config_changed'));
    }
    if (this.sessions.delete(channel)) {
      this.persistAsync();
    }
  }

  public resetChannel(channel: string): { hadSession: boolean } {
    this.ensureLoaded();
    const hadSession = this.sessions.delete(channel) || this.carryOverByChannel.delete(channel);
    this.persistAsync();
    return { hadSession };
  }

  public compactChannel(channel: string, customSummary?: string): { compacted: boolean; summary: string } {
    this.ensureLoaded();
    const existing = this.sessions.get(channel);
    const summary =
      customSummary?.trim() ||
      (existing ? this.buildRolloverSummary(existing, 'turn_limit') : this.carryOverByChannel.get(channel) ?? '');
    this.sessions.delete(channel);
    if (summary) {
      this.carryOverByChannel.set(channel, summary);
    } else {
      this.carryOverByChannel.delete(channel);
    }
    this.persistAsync();
    return { compacted: Boolean(existing || summary), summary };
  }

  private buildRolloverSummary(rec: ChannelSessionRecord, reason: string): string {
    if (rec.recentTurnSummaries.length === 0) return '';
    return [
      `### Compacted Prior Session Context (${rec.turnCount} turns, rotated: ${reason})`,
      ...rec.recentTurnSummaries.slice(-8),
    ].join('\n');
  }
}

export const DEEP_CODING_OR_ARCH_PATTERN =
  /\b(?:architect|architecture|refactor|implement|migration|schema|redesign|audit|review\s+(?:the\s+)?(?:diff|pr|code|branch)|fix\s+all\s+failing|write\s+(?:unit|integration|e2e)\s+tests|typescript\s+error|compile\s+error|build\s+a\s+new\s+feature|multi-file|deep\s+dive)\b/i;

export const INTERACTIVE_COMPUTER_USE_PATTERN =
  /\b(?:click|tap|scroll|type|press|hotkey|shortcut|switch\s+to|focus|open|close|quit|launch|window|screen|screenshot|perceive|annotate|circle|highlight|point\s+to|show\s+me\s+where|menu|dark\s+mode|chrome|browser|tab|url|status|what'?s\s+on|check\s+if|mute|volume|pause|resume|summarize|summary|chats?|calculator|read)\b/i;

/**
 * Selects the optimal LLM model based on `LiveConfig.modelSpeed`:
 * - `'fast'`: always uses `liveConfig.fastModel` (e.g. `'sonnet'`) for sub-second TTFT.
 * - `'deep'`: always uses `primaryModel` (e.g. `'opus'`).
 * - `'balanced'`: routes interactive GUI / window / browser / quick status turns to `fastModel`
 *   while keeping multi-file coding, architecture, and long prompts on `primaryModel`.
 */
export function selectModelForTurn(params: {
  prompt: string;
  primaryModel: string;
  liveConfig?: LiveConfig;
}): string {
  const live = params.liveConfig;
  if (!live) return params.primaryModel;

  const fastModel = live.fastModel?.trim() || 'sonnet';
  if (live.modelSpeed === 'fast') {
    return fastModel;
  }
  if (live.modelSpeed === 'deep') {
    return params.primaryModel;
  }

  // Balanced smart routing:
  const text = params.prompt.trim();
  if (text.length > 900 || DEEP_CODING_OR_ARCH_PATTERN.test(text)) {
    return params.primaryModel;
  }
  if (INTERACTIVE_COMPUTER_USE_PATTERN.test(text) || text.length <= 220) {
    return fastModel;
  }
  return params.primaryModel;
}

/**
 * Verifies that a static `--append-system-prompt` string contains zero ticking timestamps
 * (`now=...`, `UTC=202...`, `14s ago`, `5m ago`) that would bust Anthropic/OpenAI prefix caching.
 */
export function isSystemPromptCacheClean(systemPrompt: string): boolean {
  if (/\bnow=\d{2}\/\d{2}\/\d{4}/i.test(systemPrompt)) return false;
  if (/\bUTC=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/i.test(systemPrompt)) return false;
  if (/\b\d+\s*(?:s|m|h|d)\s+ago\b/i.test(systemPrompt)) return false;
  return true;
}

/**
 * Builds a Claude `--input-format stream-json` user message line, embedding inline
 * multimodal base64 image blocks directly when available so Turn 0 sees images immediately.
 */
export function buildStreamJsonUserMessageFrame(
  text: string,
  imageBlocks: AnthropicImageContentBlock[] = [],
): string {
  if (imageBlocks.length === 0) {
    return JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: text,
      },
    });
  }

  return JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        ...imageBlocks,
        {
          type: 'text',
          text,
        },
      ],
    },
  });
}
