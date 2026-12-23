import crypto from 'node:crypto';
import path from 'node:path';
import { appsMatch, normalizeRepoPath } from './repo-context.js';
import { isIdeQuickActionKind, stripRoutingPreamble, type WindowEntry } from '@steward/shared';

export interface PendingChannelIntent {
  id: string;
  channel: string;
  kind: 'relay' | 'delegate';
  targetQuery: string;
  resolvedWindowId?: string;
  resolvedWindowLabel?: string;
  expectedRepo?: string;
  expectedApp?: string;
  panelHint?: 'claude' | 'codex';
  newChat?: boolean;
  sourceMessage: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  consumedCount: number;
  lastRelayedAt?: string;
  awaitingConfirmation?: boolean;
  bufferedPayload?: string;
  bufferedMediaPaths?: string[];
}

export interface WindowQueryMatchResult {
  best?: WindowEntry;
  matches: WindowEntry[];
  ambiguous: boolean;
  panelHint?: 'claude' | 'codex';
}

export interface DetectedPendingAnnouncement {
  kind: 'relay' | 'delegate';
  targetQuery: string;
  newChat: boolean;
  panelHint?: 'claude' | 'codex';
  pureAnnouncement: boolean;
}

export interface ParsedSwitchWindowIntent {
  targetQuery: string;
}

export interface ParsedHandTaskIntent {
  targetQuery: string;
  message: string;
  newChat: boolean;
  panelHint?: 'claude' | 'codex';
}

export type PendingFollowUpClassification =
  | 'cancel'
  | 'confirm_yes'
  | 'confirm_no_self'
  | 'meta_steward'
  | 'payload_direct'
  | 'payload_confirm'
  | 'unrelated';

const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'my',
  'this',
  'that',
  'these',
  'those',
  'window',
  'windows',
  'tab',
  'app',
  'application',
  'ide',
  'agent',
  'chat',
  'session',
  'instance',
  'panel',
  'pane',
  'please',
  'pls',
  'one',
  'with',
  'in',
  'on',
  'of',
  'for',
  'to',
  'into',
  'open',
  'running',
  'current',
  'active',
  'new',
  'fresh',
]);

export type WindowChoice = Pick<WindowEntry, 'id' | 'pid' | 'app' | 'bundleId' | 'title' | 'agentKind' | 'projectPath' | 'spaceIndex'>;

export function windowChoice({ id, pid, app, bundleId, title, agentKind, projectPath, spaceIndex }: WindowEntry): WindowChoice {
  return { id, pid, app, bundleId, title, agentKind, projectPath, spaceIndex };
}

interface AppAliasDef {
  id: string;
  patterns: RegExp[];
  matchesWindow: (w: WindowChoice) => boolean;
}

const APP_ALIASES: AppAliasDef[] = [
  {
    id: 'vscode',
    patterns: [/\bvs\s*code\b/i, /\bvscode\b/i, /\bvisual\s+studio\s+code\b/i, /\bcode\b/i],
    matchesWindow: (w) =>
      w.agentKind === 'vscode' ||
      w.app.toLowerCase() === 'code' ||
      w.app.toLowerCase().includes('visual studio code') ||
      (w.bundleId?.toLowerCase().includes('vscode') ?? false),
  },
  {
    id: 'antigravity-ide',
    patterns: [/\bantigravity\s+ide\b/i, /\bagy\s+ide\b/i],
    matchesWindow: (w) => w.app.trim().toLowerCase() === 'antigravity ide',
  },
  {
    id: 'antigravity',
    patterns: [/\bantigravity\b/i, /\bagy\b/i],
    matchesWindow: (w) =>
      w.agentKind === 'antigravity' || w.app.toLowerCase().includes('antigravity'),
  },
  {
    id: 'cursor',
    patterns: [/\bcursor\b/i],
    matchesWindow: (w) =>
      w.agentKind === 'cursor' || w.app.toLowerCase().includes('cursor'),
  },
  {
    id: 'conductor',
    patterns: [/\bconductor\b/i],
    matchesWindow: (w) =>
      w.agentKind === 'conductor' || w.app.toLowerCase().includes('conductor'),
  },
  {
    id: 'claude',
    patterns: [/\bclaude(?:\s+code)?\b/i],
    matchesWindow: (w) =>
      w.agentKind === 'claude' ||
      w.app.toLowerCase().includes('claude') ||
      w.title.toLowerCase().includes('claude'),
  },
  {
    id: 'codex',
    patterns: [/\bcodex\b/i],
    matchesWindow: (w) =>
      w.agentKind === 'codex' ||
      w.app.toLowerCase().includes('codex') ||
      w.title.toLowerCase().includes('codex'),
  },
  {
    id: 'chatgpt',
    patterns: [/\bchatgpt\b/i],
    matchesWindow: (w) =>
      w.agentKind === 'chatgpt' || w.app.toLowerCase().includes('chatgpt'),
  },
  {
    id: 'chrome',
    patterns: [/\bgoogle\s+chrome\b/i, /\bchrome\b/i],
    matchesWindow: (w) => w.app.toLowerCase().includes('chrome'),
  },
  {
    id: 'safari',
    patterns: [/\bsafari\b/i],
    matchesWindow: (w) => w.app.toLowerCase().includes('safari'),
  },
  {
    id: 'arc',
    patterns: [/\barc\b/i],
    matchesWindow: (w) => w.app.toLowerCase() === 'arc',
  },
  {
    id: 'terminal',
    patterns: [/\bterminal\b/i, /\biterm2?\b/i, /\bghostty\b/i, /\bwarp\b/i, /\bkitty\b/i, /\balacritty\b/i],
    matchesWindow: (w) =>
      w.agentKind === 'terminal' ||
      /\b(terminal|iterm|ghostty|warp|kitty|alacritty|wezterm)\b/i.test(w.app),
  },
];

function normalizeForMatch(s: string): string {
  return s.toLowerCase().replace(/[_/\\]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function compactAlnum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** A short answer narrows the offered windows. Never treat arbitrary work as a picker reply. */
export function matchWindowChoice(text: string, choices: WindowChoice[], coding = false): WindowChoice[] {
  const answer = text.trim().replace(/[.!?,]+$/, '')
    .replace(/^(?:(?:yes|yeah|actually|sorry|i (?:think|mean)|probably|maybe|use|choose|inside|in|the),?\s+)+/i, '')
    .replace(/(?:,?\s+(?:one|window|please))+$/i, '').trim();
  if (!answer || answer.length > 80) return [];
  const id = choices.find(w => w.id.toLowerCase() === answer.toLowerCase());
  if (id) return [id];
  const desktop = answer.match(/^(?:(?:one|window) )?(?:on )?(?:desktop|space) (\d+)$/i);
  if (desktop) return choices.filter(w => w.spaceIndex === Number(desktop[1]));
  // Keep every qualifier. A spoken app may narrow a project picker or vice versa.
  const key = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
  const app = APP_ALIASES.flatMap(alias => alias.patterns.flatMap(pattern => {
    const name = answer.match(pattern)?.[0];
    return name ? [{ alias, name }] : [];
  })).sort((a, b) => b.name.length - a.name.length)[0];
  return choices.filter(w => {
    // A filename or chat title alone cannot authorize a coding handoff.
    const labels = [path.basename(w.projectPath ?? '')];
    if (!coding) labels.push(w.title, ...w.title.split(/\s+[—–-]\s+/));
    const matchesLabel = (s: string) => labels.some(label => label && key(label) === key(s));
    if (key(w.app) === key(answer)) return true;
    if (!app) return matchesLabel(answer);
    if (!app.alias.matchesWindow(w)) return false;
    if (coding && ['claude', 'codex'].includes(app.alias.id) && w.agentKind !== app.alias.id) return false;
    const qualifier = answer.replace(app.name, ' ').trim()
      .replace(/^(?:(?:one|window|for|the)\s+)+/i, '').replace(/\s+(?:in|on|using)$/i, '');
    return !qualifier || matchesLabel(qualifier);
  });
}

export function sameWindow(a: WindowEntry, b: WindowChoice): boolean {
  return a.id === b.id && a.pid === b.pid && a.app === b.app && a.projectPath === b.projectPath
    && (b.spaceIndex === undefined || b.spaceIndex === a.spaceIndex);
}

function cleanTargetQuery(raw: string): { query: string; newChat: boolean; panelHint?: 'claude' | 'codex' } {
  let q = raw.trim();
  let newChat = false;
  let panelHint: 'claude' | 'codex' | undefined;

  if (/\b(?:in\s+)?(?:a\s+)?(?:new|fresh)\s+(?:chat|session|thread|conversation)\b/i.test(q)) {
    newChat = true;
    q = q.replace(/\b(?:in\s+)?(?:a\s+)?(?:new|fresh)\s+(?:chat|session|thread|conversation)\b/gi, ' ');
  }
  if (/\(\s*(?:new|fresh)\s*(?:chat|session)?\s*\)/i.test(q)) {
    newChat = true;
    q = q.replace(/\(\s*(?:new|fresh)\s*(?:chat|session)?\s*\)/gi, ' ');
  }

  // Detect VS Code panel hints ("VS Code claude panel", "VS Code codex", etc.)
  if (/\b(?:vs\s*code|vscode|visual\s+studio\s+code)\b/i.test(q)) {
    if (/\bclaude(?:\s+code)?\b/i.test(q)) panelHint = 'claude';
    else if (/\bcodex\b/i.test(q)) panelHint = 'codex';
  }

  q = q
    .replace(/^(?:the|my|that|this)\s+/i, '')
    .replace(/\s+(?:please|pls|thanks|thank you)$/i, '')
    .replace(/[.!?,:;]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  return { query: q, newChat, panelHint };
}

/**
 * Matches a natural-language window target (e.g. "VS Code full-stack window", "Antigravity",
 * "mac-132985", "Cursor remote-control") against the live WindowInventory list.
 */
export function matchWindowsByQuery(windows: WindowEntry[], rawQuery: string, strict = false): WindowQueryMatchResult {
  const { query, panelHint } = cleanTargetQuery(rawQuery);
  if (!query || windows.length === 0) {
    return { matches: [], ambiguous: false, panelHint };
  }

  // 1. Direct window ID match
  const exactId = windows.find((w) => w.id.toLowerCase() === query.toLowerCase());
  if (exactId) {
    return { best: exactId, matches: [exactId], ambiguous: false, panelHint };
  }

  if (strict) {
    if (/^(?:mac-(?:ax-)?\d|x11-)/i.test(query)) return { matches: [], ambiguous: false };
    const desktop = query.match(/^(.+?)\s+(?:on|in)\s+(?:desktop|space)\s+(\d+)$/i);
    if (desktop) {
      return matchWindowsByQuery(windows.filter(w => w.spaceIndex === Number(desktop[2])), desktop[1], true);
    }
  }

  // 2. Detect app aliases present in query & strip alias words to isolate qualifier tokens (like "full-stack")
  const matchedAliases: AppAliasDef[] = [];
  let remainder = query;
  for (const alias of APP_ALIASES) {
    // If query mentions VS Code + Claude/Codex, treat Claude/Codex as panelHint rather than separate app alias
    if ((alias.id === 'claude' || alias.id === 'codex') && panelHint === alias.id) {
      for (const pat of alias.patterns) {
        remainder = remainder.replace(new RegExp(pat.source, 'gi'), ' ');
      }
      continue;
    }
    const hit = alias.patterns.some((p) => p.test(remainder));
    if (hit) {
      matchedAliases.push(alias);
      for (const pat of alias.patterns) {
        remainder = remainder.replace(new RegExp(pat.source, 'gi'), ' ');
      }
    }
  }

  if (strict) {
    const title = windows.filter(w => w.title.trim().toLowerCase() === query.toLowerCase()
      && (!matchedAliases.length || matchedAliases.some(a => a.matchesWindow(w))));
    // Two editors can show the same project, one as a bare window title
    // and the other after an active file name. Don't silently prefer either.
    if (title.length && !matchedAliases.length) {
      const matching = matchWindowChoice(query, windows.map(windowChoice));
      const exact = windows.filter(w => matching.some(c => c.id === w.id) || title.includes(w));
      return { best: exact.length === 1 ? exact[0] : undefined, matches: exact, ambiguous: exact.length > 1 };
    }
    // Ignore descriptive nouns after a named workspace, while retaining
    // literal names like "project" or "editor" when used alone.
    remainder = remainder.replace(/(\S)\s+(?:project|workspace|editor|repo)(?=\s+(?:in|on|for)\b|\s*$)/gi, '$1');
  }
  const qualifierTokens = remainder
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .map((t) => t.replace(/^-+|-+$/g, ''))
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));

  const scored: Array<{ win: WindowEntry; score: number; matchedAllQualifiers: boolean; matchedAlias: boolean }> = [];

  for (const win of windows) {
    const haystackParts = [
      win.app,
      win.title,
      win.projectPath ?? '',
      win.gitBranch ?? '',
      ...(win.activeWorkspaces ?? []),
      ...(win.rootEntries ?? []),
    ];
    const haystackNorm = normalizeForMatch(haystackParts.join(' '));
    const haystackCompact = compactAlnum(haystackParts.join(' '));
    const titleNorm = normalizeForMatch(win.title);
    const projectBase = win.projectPath ? normalizeForMatch(win.projectPath.split('/').pop() ?? '') : '';

    let score = 0;
    const matchedAlias = matchedAliases.length > 0 && matchedAliases.some((a) => a.matchesWindow(win));

    if (matchedAliases.length > 0) {
      if (matchedAlias) {
        score += 45;
        // Exact app name match gets a clear bonus so querying "Antigravity" when both
        // "Antigravity" and "Antigravity IDE" are open doesn't conflate them.
        if (win.app.trim().toLowerCase() === query.trim().toLowerCase()) {
          score += 15;
        }
      } else {
        // Query explicitly named an app (e.g., "VS Code" or "Antigravity IDE") and this window is a different app -> skip
        continue;
      }
    }

    // Exact app name match when no alias triggered
    if (matchedAliases.length === 0 && win.app.toLowerCase() === query.toLowerCase()) {
      score += 60;
    }

    let qualifierHits = 0;
    for (const tok of qualifierTokens) {
      const tokCompact = compactAlnum(tok);
      const tokSpaced = tok.replace(/-/g, ' ');
      if (
        haystackNorm.includes(tok) ||
        haystackNorm.includes(tokSpaced) ||
        (tokCompact.length >= 3 && haystackCompact.includes(tokCompact))
      ) {
        qualifierHits += 1;
        score += 30;
        if (projectBase && (projectBase === tok || projectBase.includes(tok))) {
          score += 15;
        } else if (titleNorm.includes(tok) || titleNorm.includes(tokSpaced)) {
          score += 10;
        }
      }
    }

    const matchedAllQualifiers = qualifierTokens.length === 0 || qualifierHits === qualifierTokens.length;
    if (qualifierTokens.length > 0 && matchedAllQualifiers) {
      score += 20;
    }

    // If no alias matched and no qualifier matched, check whole-query substring fallback
    if (score === 0) {
      const qNorm = normalizeForMatch(query);
      if (qNorm.length >= 3 && (haystackNorm.includes(qNorm) || haystackCompact.includes(compactAlnum(qNorm)))) {
        score = 25;
      }
    }

    if (score > 0) {
      // Slight preference for non-minimized agent windows only as very small tie-breaker (not overriding ambiguity)
      scored.push({ win, score, matchedAllQualifiers, matchedAlias });
    }
  }

  if (scored.length === 0) {
    return { matches: [], ambiguous: false, panelHint };
  }

  // If query specified qualifier tokens (e.g. "full-stack"), prefer windows matching ALL qualifiers
  const fullMatches =
    qualifierTokens.length > 0 ? scored.filter((s) => s.matchedAllQualifiers) : scored;
  if (strict && !fullMatches.length) return { matches: [], ambiguous: false, panelHint };
  const pool = fullMatches.length > 0 ? fullMatches : scored;

  // If qualifier tokens were specified but ZERO windows matched any qualifier (only matched app alias),
  // treat as ambiguous / unmatched qualifier rather than silently picking a random window of that app!
  if (qualifierTokens.length > 0 && fullMatches.length === 0) {
    const anyQualifierHit = scored.some((s) => s.score > 45);
    if (!anyQualifierHit) {
      return {
        matches: scored.map((s) => s.win),
        ambiguous: scored.length > 1,
        best: undefined,
        panelHint,
      };
    }
  }

  pool.sort((a, b) => b.score - a.score);
  const topScore = pool[0].score;
  const topCandidates = pool.filter((s) => topScore - s.score <= 10);

  if (topCandidates.length === 1) {
    return {
      best: topCandidates[0].win,
      matches: [topCandidates[0].win],
      ambiguous: false,
      panelHint,
    };
  }

  return {
    best: undefined,
    matches: topCandidates.map((s) => s.win),
    ambiguous: true,
    panelHint,
  };
}

/**
 * Detects when the user announces upcoming content to pass/relay/send/delegate to an agent or window,
 * e.g.:
 * - "I'll send you some items, pass them to the VS Code full-stack window"
 * - "I'm going to paste a list next, send them to Antigravity in a new chat"
 * - "Here are the items, send these to VS Code full-stack" (without the items yet)
 * - "Next message goes to Cursor"
 */
export function detectPendingIntentAnnouncement(text: string): DetectedPendingAnnouncement | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // If the message already contains a multi-line payload (e.g. bulleted/numbered list or >2 lines),
  // it already carries the content inline — NOT a waiting announcement.
  const nonEmptyLines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
  if (nonEmptyLines.length >= 2) {
    const bodyLines = nonEmptyLines.slice(1);
    const hasInlineListOrBody = bodyLines.some(
      (l) => /^(?:\d+[.)]|[-*•])\s+/.test(l) || l.length >= 15,
    );
    if (hasInlineListOrBody) {
      return null;
    }
  }
  // Single-line message with an inline colon followed by substantial payload ("send to Cursor: fix login and add tests")
  const colonSplit = trimmed.match(/^[^:]{4,90}:\s+(.{12,})$/);
  if (colonSplit && !/\b(?:i'?ll|i\s+will|going\s+to|gonna|next\s+message|about\s+to|let\s+me)\s+(?:send|paste|drop|share|give)\b/i.test(trimmed)) {
    return null;
  }

  const hasUpcomingCue =
    /\b(?:i'?ll|i\s+will|i'?m\s+going\s+to|im\s+going\s+to|i'?m\s+gonna|im\s+gonna|gonna|going\s+to|about\s+to|let\s+me|hold\s+on[,\s]+(?:i'?ll|sending|gonna)?)\s+(?:send|paste|drop|share|give|forward|pass|post|list)\b/i.test(
      trimmed,
    ) ||
    /\b(?:sending\s+you|what\s+i\s+send(?:\s+next)?|the\s+next\s+messages?|next\s+message|following\s+messages?)\b/i.test(
      trimmed,
    ) ||
    /^(?:please\s+)?(?:here\s+(?:are|is|'s)\s+(?:the\s+|some\s+)?(?:items|tasks|fixes|list|notes|points|things|changes|issues|instructions)|(?:pass|send|forward|relay|hand(?:\s+off)?|give|route)\s+(?:these|them|this|it|the\s+(?:items|list|tasks|fixes|next\s+messages?)))\b/i.test(
      trimmed,
    );

  if (!hasUpcomingCue) return null;

  // Extract target window/agent
  const targetPatterns: RegExp[] = [
    /\b(?:pass|forward|relay|send|hand(?:\s+off)?|give|route|deliver|put|drop|delegate)\s+(?:them|these|this|it|those|the\s+(?:items|list|tasks|fixes|messages?|next\s+messages?)|what\s+i\s+send(?:\s+next)?)\s+(?:over\s+)?(?:to|into|in)\s+(.+)$/i,
    /\b(?:pass|forward|relay|send|hand(?:\s+off)?|give|route|deliver|delegate)\s+(?:over\s+)?(?:to|into)\s+(.+)$/i,
    /\b(?:next\s+messages?|the\s+next\s+messages?|following\s+messages?)\s+(?:is|are|goes?|should\s+go)\s+(?:to|for|into)\s+(.+)$/i,
    /\b(?:items|tasks|fixes|list|notes|points|things|changes|issues|instructions)\s+(?:for|to)\s+(.+)$/i,
  ];

  let rawTarget = '';
  for (const pat of targetPatterns) {
    const m = trimmed.match(pat);
    if (m && m[1]?.trim()) {
      rawTarget = m[1].trim();
      break;
    }
  }

  if (!rawTarget) return null;

  // Strip trailing conversational filler ("next", "once I send them", "when I paste them", "okay?", "ok?")
  rawTarget = rawTarget
    .replace(/\b(?:once|when)\s+i\s+(?:send|paste|share|drop)\b.*$/i, '')
    .replace(/[,\s]+(?:ok(?:ay)?|sound\s+good|got\s+it|ready)\??$/i, '')
    .replace(/\b(?:next|in\s+a\s+(?:sec|second|moment|bit))$/i, '')
    .trim();

  const { query: targetQuery, newChat, panelHint } = cleanTargetQuery(rawTarget);
  if (!targetQuery || targetQuery.length < 2) return null;

  // Avoid matching unrelated sentences like "I'll send you an email to check tomorrow"
  if (/^(?:me|you|us|him|her|them|yourself|myself|steward)$/i.test(targetQuery)) {
    return null;
  }

  const kind: 'relay' | 'delegate' = /\bdelegate\b/i.test(trimmed) ? 'delegate' : 'relay';

  // Pure announcement if the user didn't bundle another actionable command before it (e.g. "First check git status, then I'll send...")
  const hasOtherActionPrefix =
    /\b(?:first|before\s+that)\b.*\b(?:check|run|open|close|fix|read|inspect|summarize|screenshot)\b/i.test(
      trimmed,
    );

  return {
    kind,
    targetQuery,
    newChat,
    panelHint,
    pureAnnouncement: !hasOtherActionPrefix,
  };
}

export function createPendingChannelIntent(
  channel: string,
  sourceMessage: string,
  detected: DetectedPendingAnnouncement,
  match: WindowQueryMatchResult,
  ttlMs = 20 * 60 * 1000,
  now = new Date(),
): PendingChannelIntent {
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + ttlMs).toISOString();
  const best = match.best;
  return {
    id: `intent_${now.getTime()}_${crypto.randomBytes(2).toString('hex')}`,
    channel,
    kind: detected.kind,
    targetQuery: detected.targetQuery,
    resolvedWindowId: best?.id,
    resolvedWindowLabel: best ? `${best.app} (${best.title})` : undefined,
    panelHint: detected.panelHint ?? match.panelHint,
    newChat: detected.newChat || undefined,
    sourceMessage,
    createdAt: nowIso,
    updatedAt: nowIso,
    expiresAt: expiresIso,
    consumedCount: 0,
  };
}

export function looksLikeAgentWorkPayload(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  // Numbered or bulleted list
  if (/(?:^|\n)\s*(?:\d+[.)]|[-*•])\s+\S/.test(trimmed)) return true;
  // Multi-line block (e.g. pasted spec, code, notes, multiple items)
  const lines = trimmed.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length >= 2) return true;
  // Imperative coding / engineering task verbs
  if (
    /^(?:please\s+)?(?:fix|add|update|change|implement|refactor|remove|delete|create|make|build|write|test|check|investigate|debug|clean|move|rename|replace|ensure|verify|handle|support|wire|integrate|migrate|optimize|improve|allow|prevent|disable|enable|set|use|show|hide|adjust|style|align)\b/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  // Longer prose/spec statement (not a short greeting or status question)
  if (trimmed.length >= 45 && !trimmed.endsWith('?')) {
    return true;
  }
  return false;
}

function isStewardMetaCommand(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (
    /^(?:summarize|summarise|summary|what happened|catch me up|pause|resume|status|help|list windows|list tasks|take a screenshot|screenshot|remind me|every\s+\d*\s*(?:min|minute|minutes|hour|hours))\b/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  if (/^(?:switch\s+to|focus(?:\s+on)?|open|close|quit)\s+[A-Za-z0-9 ._-]{2,40}$/i.test(trimmed)) {
    return true;
  }
  // Short greeting / conversational check-in
  if (/^(?:hi|hello|hey|ok|okay|thanks|thank you|got it|cool|great|ready\??|ping)\.?$/i.test(trimmed)) {
    return true;
  }
  // Short pure question about status/windows
  if (
    !trimmed.includes('\n') &&
    trimmed.length < 100 &&
    trimmed.endsWith('?') &&
    /^(?:what|which|where|who|how|is|are|did|can you|do you)\b/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

/**
 * Decides how a new user message should be treated when a non-expired PendingChannelIntent exists.
 */
export function classifyFollowUpForPendingIntent(
  text: string,
  intent: PendingChannelIntent,
  hasAttachments: boolean,
  nowMs = Date.now(),
): PendingFollowUpClassification {
  const trimmed = text.trim();

  if (
    /^(?:never\s*mind|nevermind|cancel(?:\s+that)?|forget\s+it|stop|abort|don'?t\s+(?:send|pass|forward|relay)\b|skip\s+(?:that|it))\b/i.test(
      trimmed,
    )
  ) {
    return 'cancel';
  }

  if (!hasAttachments && isStewardMetaCommand(trimmed)) {
    return 'meta_steward';
  }

  if (intent.awaitingConfirmation) {
    if (
      /^(?:yes|yep|yeah|yup|sure|ok|okay|do\s+it|send\s+(?:it|them|this|that|to\b)|pass\s+(?:it|them)|go\s+ahead|confirm|please\s+send)\b/i.test(
        trimmed,
      )
    ) {
      return 'confirm_yes';
    }
    if (
      /^(?:no\b.*(?:here|yourself|steward|instead)|handle\s+it\s+here|do\s+it\s+yourself|work\s+on\s+it\s+yourself|execute\s+it\s+yourself)\b/i.test(
        trimmed,
      )
    ) {
      return 'confirm_no_self';
    }
    if (/^(?:no|nope|nah)\.?$/i.test(trimmed)) {
      return 'cancel';
    }
  }

  // If the user explicitly names a DIFFERENT hand-off ("tell Chrome to..."), let normal hand-task handle it
  if (/^(?:tell|ask)\s+[A-Za-z0-9._-]+\s+to\s+/i.test(trimmed)) {
    return 'unrelated';
  }

  const looksLikeWork = hasAttachments || looksLikeAgentWorkPayload(trimmed);

  // First payload message right after the user announced upcoming items
  if (intent.consumedCount === 0) {
    if (looksLikeWork || trimmed.length >= 20) {
      return 'payload_direct';
    }
    return 'payload_confirm';
  }

  // Subsequent messages within 5 minutes of the last relay: if it still looks like agent work/items,
  // ask "Send this to X?" instead of silently executing it as Steward!
  const lastRelayedMs = intent.lastRelayedAt ? new Date(intent.lastRelayedAt).getTime() : 0;
  if (looksLikeWork && lastRelayedMs > 0 && nowMs - lastRelayedMs <= 5 * 60 * 1000) {
    return 'payload_confirm';
  }

  return 'unrelated';
}

/**
 * Parses fast-path "switch to window X" requests:
 * - "switch to Antigravity"
 * - "switch to the VS Code full-stack window"
 * - "focus Cursor"
 * - "bring up Chrome"
 * - "go to the remote-control window"
 */
export function parseSwitchWindowIntent(text: string): ParsedSwitchWindowIntent | null {
  const trimmed = text.trim()
    .replace(/^(?:hey[, ]+)?(?:(?:can|could|would|will) you\s+)?(?:please\s+)?/i, '')
    .replace(/[.?!]+$/, '')
    // A request to verify the switch is already part of the operation.
    // Preserve any additional task for the full operator.
    .replace(/(?:[,.]\s*|\s+and\s+)(?:check|verify|confirm|tell me|make sure)\s+(?:(?:that|if|whether)\s+)?(?:it|the window)\s+(?:actually\s+)?(?:came forward|is (?:in front|frontmost|blocked)|worked)$/i, '')
    .replace(/[,.]\s*(?:avoid repeating|do not repeat|don't repeat) (?:a|the) switch(?: that worked| if it worked)?$/i, '')
    .replace(/(?:,?\s+(?:please|right now|for me|now))+$/i, '');
  if (!trimmed || /[\n;?]|\b(?:and|then)\b/i.test(trimmed)) return null;
  if (/https?:\/\/|\.[a-z]{2,4}\//i.test(trimmed)) return null;
  const m = trimmed.match(/^(?:switch(?:\s+focus)?\s+to|focus(?:\s+on)?|bring\s+up|jump\s+to|activate|go\s+to)\s+(.+)$/i)
    ?? trimmed.match(/^(?:bring|put|make|move|get|pull|show)\s+(.+?)\s+(?:up|forward|to (?:the )?(?:front|foreground)|in(?:to)? (?:the )?(?:front|foreground))$/i);
  if (!m) return null;
  const rawTarget = m[1].replace(/\s+window\b/gi, ' ').replace(/\s+for\s+/gi, ' ').trim();
  // Avoid hijacking "go to sleep", "go to the file X", "focus on fixing the tests"
  if (/^(?:sleep|bed|work|home|fixing|building|testing|debugging|writing|implementing)\b/i.test(rawTarget)) {
    return null;
  }
  const { query } = cleanTargetQuery(rawTarget);
  if (!query || query.length < 2 || query.length > 80) return null;
  return { targetQuery: query };
}

/**
 * Parses fast-path "hand task to agent X" requests (with optional new chat):
 * - "tell Antigravity to fix the login test"
 * - "tell VS Code full-stack to fix the login test"
 * - "tell Antigravity in a new chat to refactor the sidebar"
 * - "start a new chat in Antigravity and ask it to check tests"
 * - "hand this task to VS Code full-stack: fix the API error"
 * - "pass these items to VS Code full-stack:\n1. ...\n2. ..."
 * - "send to Cursor: ..."
 */
export function parseHandTaskIntent(text: string): ParsedHandTaskIntent | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // Pattern 1: "start/open a new chat in <target> and tell/ask/send/pass [it] [to] <message>"
  const newChatAndRelay = trimmed.match(
    /^(?:please\s+)?(?:start|open)\s+(?:a\s+)?(?:new|fresh)\s+(?:chat|session|thread)\s+(?:in|on|for)\s+(.+?)\s+and\s+(?:tell|ask|send|pass|give|have)\s+(?:it\s+|them\s+)?(?:to\s+)?([\s\S]+)$/i,
  );
  if (newChatAndRelay) {
    const { query, panelHint } = cleanTargetQuery(newChatAndRelay[1]);
    const message = stripRoutingPreamble(newChatAndRelay[2].trim()).text;
    if (query && message) {
      return { targetQuery: query, message, newChat: true, panelHint };
    }
  }

  // Pattern 2: "tell/ask <target> [in a new chat] to <message>"
  const tellMatch = trimmed.match(
    /^(?:please\s+)?(?:tell|ask)\s+([^\n:]{2,220}?)\s+to\s+([\s\S]+)$/i,
  );
  if (tellMatch) {
    const { query, newChat, panelHint } = cleanTargetQuery(tellMatch[1]);
    const message = stripRoutingPreamble(tellMatch[2].trim()).text;
    // Guard against "tell me to ..."
    if (query && message && !/^(?:me|us|yourself|steward)$/i.test(query)) {
      return { targetQuery: query, message, newChat, panelHint };
    }
  }

  // Pattern 3: "hand/pass/send/forward/relay [this/these/the items/this task] to <target>[:\n]+<message>"
  // Also handles "here are the items to pass to <target>:\n<message>"
  const colonOrNewlineMatch = trimmed.match(
    /^(?:please\s+)?(?:(?:here\s+(?:are|is|'s)\s+(?:the\s+|some\s+)?(?:items|tasks|fixes|list|notes)\s+(?:to\s+)?)?(?:hand(?:\s+off)?|pass|send|forward|relay)\s+(?:(?:this|these|the)\s+(?:task|items|list|fixes|notes|instructions|message|following)\s+)?(?:over\s+)?to\s+)([^\n:]{2,220}?)\s*(?::\s*|\n+)([\s\S]+)$/i,
  );
  if (colonOrNewlineMatch) {
    const { query, newChat, panelHint } = cleanTargetQuery(colonOrNewlineMatch[1]);
    const message = stripRoutingPreamble(colonOrNewlineMatch[2].trim()).text;
    if (query && message && !/^(?:me|us|yourself|steward)$/i.test(query)) {
      return { targetQuery: query, message, newChat, panelHint };
    }
  }

  return null;
}

/**
 * Formats a concise, high-visibility system prompt section describing an active pending intent
 * so Claude CLI never loses context between turns and treats incoming payloads as relay targets.
 */
export function formatPendingIntentPromptSection(intent: PendingChannelIntent | null, nowMs = Date.now()): string {
  if (!intent) return '';
  const ageSec = Math.max(0, Math.round((nowMs - new Date(intent.createdAt).getTime()) / 1000));
  const ageLabel = ageSec < 60 ? `${ageSec}s ago` : `${Math.round(ageSec / 60)}m ago`;
  const targetDesc = intent.resolvedWindowLabel
    ? `${intent.resolvedWindowLabel} [windowId=${intent.resolvedWindowId}]`
    : `"${intent.targetQuery}"`;

  // Once at least one payload has already been relayed and no confirmation is pending,
  // demote to a soft 1-line note so it doesn't fight subsequent direct coding requests.
  if (intent.consumedCount >= 1 && !intent.awaitingConfirmation) {
    return `Note: You recently relayed ${intent.consumedCount} payload(s) to ${targetDesc} (${ageLabel}); only relay new messages there if they clearly look like follow-up items for that agent.`;
  }

  const lines = [
    `## ACTIVE PENDING RELAY/DELEGATION INTENT (CRITICAL — READ BEFORE ACTING)`,
    `The user recently announced upcoming content to pass to another agent/window (${ageLabel}):`,
    `- **Intent**: ${intent.kind} to ${targetDesc}${intent.newChat ? ' (in a NEW chat)' : ''}${intent.panelHint ? ` (panel: ${intent.panelHint})` : ''}`,
    `- **Original user message**: "${intent.sourceMessage.slice(0, 300)}"`,
    `- **Payloads relayed so far**: ${intent.consumedCount}`,
  ];
  if (intent.awaitingConfirmation && intent.bufferedPayload) {
    lines.push(`- **Awaiting confirmation for payload**: "${intent.bufferedPayload.slice(0, 300)}"`);
  }
  lines.push(
    `- **MANDATORY RULE**: If the user's new message contains items, tasks, fixes, notes, or instructions that look like work for an agent, DO NOT execute those fixes yourself! Treat them as the PAYLOAD for this pending intent and relay ONLY the actual task content (never repeat routing words like "pass these to X", "new chat", or "new task in X repo") to the target window using \`steward-os.sh hand-task\` / \`ide-action\` / \`relay-message\` — OR if the target window is ambiguous or you're unsure, ask \`"Send this to ${intent.targetQuery}?"\` via \`[STEWARD_QUESTION]\` instead of executing them.`,
  );
  return lines.join('\n');
}

// Explicit instructions to change a repository are work for a coding agent.
// Keep reporting, history questions, quoted examples and desktop controls out.
function codingInstruction(text: string) {
  return text.trim()
    .replace(/^(?:can|could|would) you (?:also )?do (?:me )?(?:one|another) (?:more )?thing[?:,.!]\s*/i, '')
    .replace(/^(?:(?:please|pls|can you|could you|would you|go ahead and|now)\s+)+/i, '');
}

export function isCodingWorkRequest(text: string): boolean {
  const request = codingInstruction(text);
  if (/^(?:git\s+)?(?:commit|stage|unstage)\b/i.test(request)) {
    return !/^(?:git\s+)?commit\s+(?:to|history|hash|message|log|id|count|details|author)\b/i.test(request);
  }
  return [
    /^git\s+(?:add|push|pull|merge|rebase|checkout|switch|restore|revert|stash|cherry-pick)\b/i,
    /^(?:push|merge|rebase|revert|stash)\s+(?:my |the |these |all )*(?:changes?|commits?|branch|pr|pull request|main|head|to)\b/i,
    /^(?:raise|create|submit)\s+(?:a\s+)?(?:pr|pull request)\b/i,
    /^(?:implement|refactor|debug)\s+/i,
    /^(?:fix|write|edit|modify|update|add|remove|change|patch|create)\b[\s\S]{0,160}\b(?:bugs?|code|codebase|tests?|functions?|classes?|components?|repo|repository|failing build|type errors?|lint errors?|\w+\.(?:tsx?|jsx?|py|rs|go|swift|java|css|html|vue|sh))\b/i,
    /^(?:run|fix)\s+(?:the\s+)?(?:test suite|tests|typecheck|linter)\b/i,
  ].some(pattern => pattern.test(request));
}

/** Resolve only verified coding windows. An explicit workspace outranks focus. */
export function matchCodingWork(
  text: string,
  windows: WindowEntry[],
  context: { windowId?: string; projectPath?: string; liveWindowId?: string; recentFocus?: WindowChoice },
) {
  const request = codingInstruction(text);
  const eligible = windows.filter(w => w.isAgentApp && isIdeQuickActionKind(w.agentKind) && w.projectPath && !w.workspaceMismatch);
  // Match installed editor names as well as spoken aliases, longest first.
  const labels = new Set([...eligible.map(w => w.app), 'VS Code', 'VSCode', 'Visual Studio Code',
    'VS Code Insiders', 'Antigravity IDE', 'Antigravity', 'Cursor', 'Conductor', 'Claude Code', 'Claude', 'Codex']);
  const names = [...labels].filter(Boolean).sort((a,b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  // "in the VS Code Star Map window" names the same target as "in the Star Map VS Code window".
  const appFirst = request.match(new RegExp(
    `\\s+(?:in|on|using|via)\\s+(?:the\\s+)?(${names})\\s+([\\w.-]+(?:\\s+[\\w.-]+){0,5})\\s+window[.!?]?$`, 'i',
  ));
  const suffix = request.match(new RegExp(`\\s+(${names})(?:\\s+window)?[.!?]?$`, 'i'));
  const prefix = request.slice(0, suffix?.index);
  const route = suffix && (prefix.match(/\s+(?:on|in|using|via)(?:\s+the)?$/i)
    ?? prefix.match(/\s+(?:in|on)\s+(?:the\s+)?([\w.-]+(?:\s+[\w.-]+){0,5})$/i));
  const targetQuery = appFirst?.[1] ?? (route ? suffix?.[1] : undefined);
  const label = (appFirst?.[2] ?? route?.[1])?.replace(/\s+(?:repo(?:sitory)?|project)$/i, '');
  const qualifier = label && !/^(?:this|current|that)$/i.test(label) ? label : undefined;
  const routeStart = appFirst?.index ?? route?.index;
  const message = routeStart === undefined ? text.trim() : request.slice(0, routeStart).trim();
  const namedWindow = Boolean(targetQuery && qualifier && /\swindow[.!?]?$/i.test(request));
  let candidates = eligible;
  if (context.projectPath) candidates = candidates.filter(w => normalizeRepoPath(w.projectPath!) === normalizeRepoPath(context.projectPath!));
  if (context.windowId && !targetQuery) candidates = candidates.filter(w => w.id === context.windowId);
  const location = message.match(/\b(?:in|for|of|on)\s+(?:(?:the|my)\s+)?([\w~./-]+(?:\s+[\w.-]+){0,5}?)\s+(?:repo(?:sitory)?|project)\b/i)?.[1];
  const named = location && !/^(?:this|current|that)$/i.test(location) ? location : undefined;
  const pathRef = message.match(/\b(?:in|for|of|on)\s+((?:~\/|\/)[\w./-]+)/i)?.[1];
  const shortName = message.match(/\b(?:in|for|on)\s+(?:the\s+)?(?:repo(?:sitory)?\s+|project\s+)?([\w-]+(?:\s+[\w-]+){0,5})[.!?]?$/i)?.[1];
  const key = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, '-');
  const project = named ?? qualifier ?? (shortName && !/^(?:(?:this|current|that) )?(?:repo|repository|project|workspace|window|here|this|it)$/i.test(shortName) ? shortName : undefined);
  // An explicit repo or path in the task must also agree with the window's workspace.
  if (namedWindow && qualifier && (named || pathRef)) {
    candidates = candidates.filter(w => key(path.basename(w.projectPath!)) === key(qualifier));
  }
  if (pathRef) {
    const expected = normalizeRepoPath(pathRef);
    candidates = candidates.filter(w => normalizeRepoPath(w.projectPath!) === expected);
  } else if (project) {
    candidates = candidates.filter(w => key(path.basename(w.projectPath!)) === key(project));
  }
  if (targetQuery) {
    const exact = candidates.filter(w => appsMatch(targetQuery, w.app));
    candidates = !exact.length && /^antigravity$/i.test(targetQuery)
      ? candidates.filter(w => appsMatch('Antigravity IDE', w.app)) : exact;
  }
  if (context.liveWindowId && !context.windowId && !namedWindow) {
    const live = candidates.find(w => w.id === context.liveWindowId);
    if (live) candidates = [live];
    else if (!targetQuery && !project && !pathRef && !context.projectPath) candidates = [];
  } else if (!context.windowId && !context.projectPath && !targetQuery && !project && !pathRef
      && (context.recentFocus || /\b(?:here|(?:this|current|that) (?:repo(?:sitory)?|project|workspace|window))\b/i.test(message))) {
    // A different foreground window or a reused ID must never redirect a handoff.
    const focus = context.recentFocus;
    const verified = candidates.find(w => (focus ? sameWindow(w, focus) : candidates.length === 1) && w.focused
      && !w.hidden && !w.minimized && w.onCurrentSpace !== false);
    if (verified) candidates = [verified];
    else if (candidates.length === 1) candidates = [];
  }
  return { candidates, message, namedWindow };
}
