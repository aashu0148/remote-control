import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  chatTitlesMatch,
  isIdeQuickActionKind,
  sanitizeBoundChatTitle,
  type AgentTask,
  type ChatMessage,
  type ConfirmationRequest,
  type InteractivePrompt,
  type StructuredOutput,
  type WindowEntry,
} from '@steward/shared';
import type { StewardAgent } from './agent.js';
import type { AuditAndJournalStore } from './audit.js';
import type { StewardPaths } from './config.js';
import type { ControlManager } from './control.js';
import type { WindowInventory } from './inventory.js';
import type { TaskOrchestrator } from './tasks.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_PENDING_RECHECK_COOLDOWN_MS = 60_000;
const DEFAULT_WINDOW_REFRESH_COOLDOWN_MS = 10_000;
const MAX_CONCURRENT_CHECKS = 4;
const GIT_TIMEOUT_MS = 2000;

export interface PendingRecheckRequest {
  scope?: 'all' | 'tasks' | 'confirmations' | 'prompts';
  taskIds?: string[];
  channels?: string[];
  force?: boolean;
}

export interface PendingRecheckResolution {
  kind: 'task' | 'confirmation' | 'prompt';
  id: string;
  channel?: string;
  action: 'completed' | 'resumed' | 'stale' | 'answered' | 'expired';
  note: string;
  reason: string;
}

export interface PendingRecheckResult {
  checkedAt: string;
  checkedCount: number;
  skippedCooldownCount: number;
  resolved: PendingRecheckResolution[];
  updatedTasks: AgentTask[];
  updatedConfirmations: ConfirmationRequest[];
  updatedMessages: ChatMessage[];
}

export interface GitQuestionIntent {
  wantsCommit: boolean;
  wantsPush: boolean;
  wantsStashOrDiscard: boolean;
  wantsConflictResolution: boolean;
  branchToDelete?: string;
  mentionedPaths: string[];
}

export interface GitDirtyEntry {
  status: string;
  path: string;
}

export interface GitRepoSnapshot {
  rootDir: string;
  branch: string;
  headSha: string | null;
  upstreamRef: string | null;
  aheadCount: number | null;
  behindCount: number | null;
  headMatchesOrigin: boolean;
  dirtyFiles: GitDirtyEntry[];
  unmergedFiles: GitDirtyEntry[];
  isClean: boolean;
  mentionedFilesMatched: number;
  mentionedFilesClean: boolean | null;
  mergeOrRebaseInProgress: boolean;
  recentCommitsSinceAsked: Array<{ sha: string; subject: string; epochSec: number }>;
}

export interface PendingRecheckDeps {
  paths: StewardPaths;
  control: ControlManager;
  inventory: WindowInventory;
  tasks: TaskOrchestrator;
  agent: StewardAgent;
  store: AuditAndJournalStore;
  getProjectRoots: () => string[];
  onMessageUpdated?: (msg: ChatMessage) => void;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'what', 'can', 'you',
  'are', 'was', 'were', 'not', 'but', 'all', 'any', 'into', 'out', 'about', 'then',
  'need', 'want', 'just', 'like', 'one', 'both', 'some', 'please', 'check', 'run',
  'tell', 'show', 'see', 'get', 'make', 'let', 'should', 'would', 'could', 'now',
  'your', 'our', 'their', 'file', 'files', 'changes', 'task', 'waiting', 'pending',
]);

const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export function extractMentionedFiles(text: string): string[] {
  const found = new Set<string>();

  // 1. Backticked file-like references: `packages/pwa/src/App.tsx`, `tasks.ts`, etc.
  const backtickRe = /`([^`\n]{2,180})`/g;
  for (const m of text.matchAll(backtickRe)) {
    const candidate = m[1].trim();
    if (!candidate || /\s/.test(candidate) || /^https?:\/\//i.test(candidate)) continue;
    if (
      (candidate.includes('/') || /\.[a-z0-9]{1,8}$/i.test(candidate)) &&
      !/^--/.test(candidate) &&
      !/^[a-z0-9_-]+:\/\//i.test(candidate)
    ) {
      found.add(candidate.replace(/^\.\//, ''));
    }
  }

  // 2. Bare relative paths with directory slash and file extension (excluding URLs)
  const barePathRe = /(?:^|[\s(,'"])((?:[\w.-]+\/)+[\w.-]+\.[a-z0-9]{1,8})(?=$|[\s),'"?:;!])/gi;
  for (const m of text.matchAll(barePathRe)) {
    const candidate = m[1].trim();
    if (!candidate || candidate.startsWith('http')) continue;
    found.add(candidate.replace(/^\.\//, ''));
  }

  return Array.from(found).slice(0, 12);
}

export function extractAbsolutePaths(text: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s(`'"])((?:~\/|\/(?:Users|home|tmp|var|opt|private)\/)[^\s`'",;)\]}]+)/g;
  for (const m of text.matchAll(re)) {
    const raw = m[1].replace(/[.,:;!?]+$/, '');
    if (raw.length >= 3) {
      found.add(expandHome(raw));
    }
  }
  return Array.from(found).slice(0, 8);
}

function matchGitKeywords(text: string): {
  wantsCommit: boolean;
  wantsPush: boolean;
  wantsStashOrDiscard: boolean;
  wantsConflictResolution: boolean;
  branchToDelete?: string;
} {
  const wantsCommit =
    /\b(?:git\s+commit|commit(?:ting|ted)?\b(?:\s+(?:these|those|the|all|your|my|uncommitted|staged|local|remaining|pending|dirty))?|stage\s+and\s+commit|create\s+a\s+commit|make\s+a\s+commit|commit\s*(?:&|and|\/)\s*push)\b/i.test(
      text,
    );

  const wantsPush =
    /\b(?:git\s+push|commit\s*(?:&|and|\/)\s*push|(?:should\s+i|want\s+me\s+to|ready\s+to)\s+push\b|push(?:ing)?\s+(?:to\s+)?(?:origin|remote|upstream|main|master|branch|github|gitlab|it|them|this|these|changes|commits?|now)|push\s+(?:the\s+|your\s+|these\s+)?(?:local\s+)?commits?)\b/i.test(
      text,
    );

  const wantsStashOrDiscard =
    /\b(?:git\s+(?:stash|checkout\s+--|restore|reset\s+--hard|clean)|stash\s+(?:these|those|the|your|my|local|uncommitted)?\s*(?:changes|files)?|discard\s+(?:these|those|the|your|my|local|uncommitted)?\s*(?:changes|files|edits))\b/i.test(
      text,
    );

  const wantsConflictResolution =
    /\b(?:merge\s+conflicts?|rebase\s+conflicts?|resolve\s+(?:the\s+)?conflicts?|git\s+(?:merge|rebase|cherry-pick)\s+--continue)\b/i.test(
      text,
    );

  const branchDelMatch = text.match(/\bgit\s+branch\s+-[dD]\s+([A-Za-z0-9._/-]+)/);
  const branchToDelete = branchDelMatch?.[1];

  return {
    wantsCommit,
    wantsPush,
    wantsStashOrDiscard,
    wantsConflictResolution,
    branchToDelete,
  };
}

/**
 * Detects whether a pending prompt/task/confirmation is asking about a git operation
 * (commit, push, stash/discard, conflict resolution, branch delete).
 * Checks primary text first so secondary options like "Commit & push" don't override a
 * commit-only question, while falling back to the recommended option for generic questions.
 */
export function detectGitQuestionIntent(
  primaryText: string,
  options?: { recommendedOptionText?: string; allTextForFiles?: string },
): GitQuestionIntent {
  let detected = matchGitKeywords(primaryText);
  const hasAny =
    detected.wantsCommit ||
    detected.wantsPush ||
    detected.wantsStashOrDiscard ||
    detected.wantsConflictResolution ||
    Boolean(detected.branchToDelete);

  if (!hasAny && options?.recommendedOptionText) {
    detected = matchGitKeywords(options.recommendedOptionText);
  }

  return {
    ...detected,
    mentionedPaths: extractMentionedFiles(options?.allTextForFiles ?? primaryText),
  };
}

export function isGitIntent(intent: GitQuestionIntent): boolean {
  return (
    intent.wantsCommit ||
    intent.wantsPush ||
    intent.wantsStashOrDiscard ||
    intent.wantsConflictResolution ||
    Boolean(intent.branchToDelete)
  );
}

export function isUserCompletionReply(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned || cleaned.length > 240) return false;
  return /\b(?:done|all\s+done|all\s+set|already\s+(?:did|done|handled|committed|pushed|fixed|finished|resolved|merged|closed|took\s+care)|i\s+(?:already\s+)?(?:did|handled|committed|pushed|fixed|finished|resolved|merged|closed)\s*(?:it|that|this|them|myself|by\s+hand)?|handled\s+(?:it|that|this|myself)|took\s+care\s+of\s+(?:it|that|this)|never\s*mind|nvm|skip\s+(?:this|it)|ignore\s+(?:this|it)|no\s+longer\s+needed)\b/i.test(
    cleaned,
  );
}

function isWindowWaitingPromptText(text: string, appName?: string): boolean {
  if (
    /\b(?:waiting\s+(?:for|on)\s+(?:your\s+)?(?:input|reply|approval|permission|confirmation|response|you)|needs?\s+(?:your\s+)?(?:approval|permission|input|confirmation)|approve\s+(?:the\s+)?(?:command|tool|action|prompt)|stuck|errored|error\s+in|modal|dialog|permission\s+prompt|window\s+is\s+waiting)\b/i.test(
      text,
    )
  ) {
    return true;
  }
  if (appName && appName.length >= 3) {
    const escaped = appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b${escaped}\\b.{0,40}\\b(?:waiting|prompt|approval|blocked|stuck|asking)\\b`, 'i');
    if (re.test(text)) return true;
  }
  return false;
}

function extractKeywords(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 4 && !STOPWORDS.has(t)),
    ),
  );
}

const NON_COMPLETION_COMMIT_RE = /\b(?:wip|work\s+in\s+progress|draft|partial|todo|tmp|temp|revert(?:ed|ing)?|broken|checkpoint|savepoint)\b/i;

export function findMatchingCompletionCommit(
  commits: Array<{ sha: string; subject: string }>,
  referenceText: string,
): { sha: string; subject: string } | null {
  if (commits.length === 0) return null;
  const keywords = extractKeywords(referenceText);
  if (keywords.length === 0) return null;
  const threshold = keywords.length >= 2 ? 2 : 1;
  for (const c of commits) {
    if (NON_COMPLETION_COMMIT_RE.test(c.subject)) continue;
    const lower = c.subject.toLowerCase();
    let hits = 0;
    for (const kw of keywords) {
      if (lower.includes(kw)) hits += 1;
    }
    if (hits >= threshold) return c;
  }
  return null;
}

function commitsMatchTaskKeywords(
  commits: Array<{ sha: string; subject: string }>,
  referenceText: string,
): boolean {
  return Boolean(findMatchingCompletionCommit(commits, referenceText));
}

async function execGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

export async function gitBranchExists(repoDir: string, branchName: string): Promise<boolean | null> {
  const root = await execGit(repoDir, ['rev-parse', '--show-toplevel']);
  if (!root?.trim()) return null;
  try {
    await execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
      cwd: root.trim(),
      timeout: GIT_TIMEOUT_MS,
    });
    return true;
  } catch (err) {
    const code = (err as { code?: number | string } | null)?.code;
    if (code === 1) return false;
    return null;
  }
}

/**
 * Runs fast local-only git inspection (no network roundtrips) to check working tree cleanliness,
 * upstream/origin sync status, merge/rebase state, and commits made after `sinceIso`.
 */
export async function inspectGitRepo(
  dir: string,
  sinceIso?: string,
  mentionedPaths: string[] = [],
): Promise<GitRepoSnapshot | null> {
  let cwd = dir;
  try {
    const st = await fs.stat(cwd);
    if (!st.isDirectory()) cwd = path.dirname(cwd);
  } catch {
    return null;
  }

  const rootOut = await execGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!rootOut?.trim()) return null;
  const rootDir = rootOut.trim();

  const [branchOut, headOut, gitDirOut, statusOut, logOut] = await Promise.all([
    execGit(rootDir, ['rev-parse', '--abbrev-ref', 'HEAD']),
    execGit(rootDir, ['rev-parse', 'HEAD']),
    execGit(rootDir, ['rev-parse', '--git-dir']),
    execGit(rootDir, ['status', '--porcelain=v1']),
    execGit(rootDir, ['log', '-n', '12', '--pretty=format:%ct\t%h\t%s']),
  ]);

  const branch = branchOut?.trim() || 'HEAD';
  const headSha = headOut?.trim() || null;

  // Resolve upstream ref locally (never runs git fetch — git push updates local origin/<branch>)
  let upstreamRef: string | null = null;
  const trackingOut = await execGit(rootDir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (trackingOut?.trim()) {
    upstreamRef = trackingOut.trim();
  } else if (branch && branch !== 'HEAD') {
    const originCheck = await execGit(rootDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
    if (originCheck?.trim()) {
      upstreamRef = `refs/remotes/origin/${branch}`;
    }
  }

  let aheadCount: number | null = null;
  let behindCount: number | null = null;
  if (upstreamRef && headSha) {
    const countOut = await execGit(rootDir, ['rev-list', '--left-right', '--count', `${upstreamRef}...HEAD`]);
    if (countOut?.trim()) {
      const parts = countOut.trim().split(/\s+/);
      const behind = Number.parseInt(parts[0] ?? '', 10);
      const ahead = Number.parseInt(parts[1] ?? '', 10);
      if (Number.isFinite(behind) && Number.isFinite(ahead)) {
        behindCount = behind;
        aheadCount = ahead;
      }
    }
  }

  const headMatchesOrigin = Boolean(upstreamRef && aheadCount === 0);

  const dirtyFiles: GitDirtyEntry[] = [];
  const unmergedFiles: GitDirtyEntry[] = [];
  if (statusOut) {
    for (const rawLine of statusOut.split('\n')) {
      if (!rawLine || rawLine.length < 3) continue;
      const code = rawLine.slice(0, 2);
      let filePath = rawLine.slice(3).trim();
      if (filePath.includes(' -> ')) {
        filePath = filePath.split(' -> ').pop()!.trim();
      }
      filePath = filePath.replace(/^"|"$/g, '');
      const entry: GitDirtyEntry = { status: code, path: filePath };
      dirtyFiles.push(entry);
      if (UNMERGED_CODES.has(code)) {
        unmergedFiles.push(entry);
      }
    }
  }

  let mentionedFilesMatched = 0;
  let mentionedFilesClean: boolean | null = null;
  if (mentionedPaths.length > 0) {
    let anyMentionedDirty = false;
    for (const mp of mentionedPaths) {
      const norm = mp.replace(/\\/g, '/').replace(/^\.\//, '');
      const absCandidate = path.isAbsolute(norm) ? norm : path.join(rootDir, norm);
      const rel = path.isAbsolute(norm) ? path.relative(rootDir, norm).replace(/\\/g, '/') : norm;
      const inDirty = dirtyFiles.some(
        (d) =>
          d.path === rel ||
          d.path.endsWith(`/${rel}`) ||
          (rel.indexOf('/') === -1 && path.basename(d.path) === rel),
      );
      if (inDirty) {
        mentionedFilesMatched += 1;
        anyMentionedDirty = true;
        continue;
      }
      const existsInRepo = await pathExists(absCandidate);
      if (existsInRepo) {
        mentionedFilesMatched += 1;
      } else {
        // Also check if tracked in git history (e.g. file was committed/deleted)
        const tracked = await execGit(rootDir, ['ls-files', '--', rel]);
        if (tracked?.trim()) {
          mentionedFilesMatched += 1;
        }
      }
    }
    if (mentionedFilesMatched > 0) {
      mentionedFilesClean = !anyMentionedDirty;
    }
  }

  let mergeOrRebaseInProgress = false;
  if (gitDirOut?.trim()) {
    const gitDirAbs = path.isAbsolute(gitDirOut.trim())
      ? gitDirOut.trim()
      : path.resolve(rootDir, gitDirOut.trim());
    const markers = await Promise.all([
      pathExists(path.join(gitDirAbs, 'MERGE_HEAD')),
      pathExists(path.join(gitDirAbs, 'REBASE_HEAD')),
      pathExists(path.join(gitDirAbs, 'CHERRY_PICK_HEAD')),
      pathExists(path.join(gitDirAbs, 'rebase-merge')),
      pathExists(path.join(gitDirAbs, 'rebase-apply')),
    ]);
    mergeOrRebaseInProgress = markers.some(Boolean);
  }

  const sinceEpochSec = sinceIso ? Math.floor(new Date(sinceIso).getTime() / 1000) : null;
  const recentCommitsSinceAsked: Array<{ sha: string; subject: string; epochSec: number }> = [];
  if (logOut) {
    for (const line of logOut.split('\n')) {
      if (!line.trim()) continue;
      const [epochStr, sha, ...subjectParts] = line.split('\t');
      const epochSec = Number.parseInt(epochStr ?? '', 10);
      if (!Number.isFinite(epochSec) || !sha) continue;
      if (sinceEpochSec !== null && Number.isFinite(sinceEpochSec) && epochSec < sinceEpochSec) {
        continue;
      }
      recentCommitsSinceAsked.push({ sha, subject: subjectParts.join('\t').trim(), epochSec });
    }
  }

  return {
    rootDir,
    branch,
    headSha,
    upstreamRef,
    aheadCount,
    behindCount,
    headMatchesOrigin,
    dirtyFiles,
    unmergedFiles,
    isClean: dirtyFiles.length === 0,
    mentionedFilesMatched,
    mentionedFilesClean,
    mergeOrRebaseInProgress,
    recentCommitsSinceAsked,
  };
}

export function evaluateGitResolution(
  intent: GitQuestionIntent,
  snap: GitRepoSnapshot,
): { satisfied: boolean; note: string; detail: string } {
  const filesClean = snap.mentionedFilesClean !== null ? snap.mentionedFilesClean : snap.isClean;

  if (intent.wantsConflictResolution) {
    const ok = !snap.mergeOrRebaseInProgress && snap.unmergedFiles.length === 0;
    return {
      satisfied: ok,
      note: 'Done by you',
      detail: `Conflicts resolved on ${snap.branch} (${snap.dirtyFiles.length} dirty files remaining).`,
    };
  }

  if (intent.wantsCommit && intent.wantsPush) {
    const ok = filesClean && snap.headMatchesOrigin;
    return {
      satisfied: ok,
      note: 'Done by you — committed & pushed',
      detail: `Working tree clean on ${snap.branch} and HEAD matches ${snap.upstreamRef ?? 'origin'}.`,
    };
  }

  if (intent.wantsCommit) {
    const ok = filesClean;
    const pushedSuffix = snap.headMatchesOrigin ? 'committed & pushed' : 'already committed';
    return {
      satisfied: ok,
      note: `Done by you — ${pushedSuffix}`,
      detail:
        snap.mentionedFilesClean !== null
          ? `Referenced file(s) are clean on ${snap.branch}.`
          : `Working tree is clean on ${snap.branch}.`,
    };
  }

  if (intent.wantsPush) {
    const ok = snap.headMatchesOrigin;
    return {
      satisfied: ok,
      note: 'Done by you — already pushed',
      detail: `HEAD on ${snap.branch} matches ${snap.upstreamRef ?? 'origin'} (0 commits ahead).`,
    };
  }

  if (intent.wantsStashOrDiscard) {
    const ok = filesClean;
    return {
      satisfied: ok,
      note: 'Done by you — working tree clean',
      detail: `No uncommitted changes left on ${snap.branch}.`,
    };
  }

  return { satisfied: false, note: '', detail: '' };
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export class PendingRecheckEngine {
  private readonly deps: PendingRecheckDeps;
  private readonly cooldownMs: number;
  private readonly windowRefreshCooldownMs: number;
  private readonly lastCheckedAt = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<PendingRecheckResolution | null>>();
  private lastWindowRefreshAt = 0;
  private cachedProjectsMemory: { loadedAt: number; entries: Array<{ name: string; path: string }> } | null = null;

  constructor(
    deps: PendingRecheckDeps,
    options?: { cooldownMs?: number; windowRefreshCooldownMs?: number },
  ) {
    this.deps = deps;
    this.cooldownMs = options?.cooldownMs ?? DEFAULT_PENDING_RECHECK_COOLDOWN_MS;
    this.windowRefreshCooldownMs = options?.windowRefreshCooldownMs ?? DEFAULT_WINDOW_REFRESH_COOLDOWN_MS;
  }

  public clearCooldowns(): void {
    this.lastCheckedAt.clear();
    this.lastWindowRefreshAt = 0;
  }

  private pruneCooldownCache(now: number): void {
    if (this.lastCheckedAt.size <= 500) return;
    const cutoff = now - Math.max(this.cooldownMs * 5, 10 * 60_000);
    for (const [k, ts] of this.lastCheckedAt.entries()) {
      if (ts < cutoff) this.lastCheckedAt.delete(k);
    }
  }

  private async ensureFreshWindows(force: boolean): Promise<WindowEntry[]> {
    const now = Date.now();
    if (force || now - this.lastWindowRefreshAt >= this.windowRefreshCooldownMs) {
      this.lastWindowRefreshAt = now;
      await this.deps.inventory.refresh(false).catch(() => undefined);
    }
    return this.deps.inventory.getWindows();
  }

  private async loadKnownProjects(): Promise<Array<{ name: string; path: string }>> {
    const now = Date.now();
    if (this.cachedProjectsMemory && now - this.cachedProjectsMemory.loadedAt < 30_000) {
      return this.cachedProjectsMemory.entries;
    }

    const entries: Array<{ name: string; path: string }> = [];
    const seen = new Set<string>();
    const add = (name: string, dirPath: string) => {
      const resolved = path.resolve(expandHome(dirPath));
      if (seen.has(resolved)) return;
      seen.add(resolved);
      entries.push({ name: name.toLowerCase(), path: resolved });
    };

    // 1. Open windows
    for (const w of this.deps.inventory.getWindows()) {
      if (w.projectPath) {
        add(w.projectName || path.basename(w.projectPath), w.projectPath);
      }
    }

    // 2. Steward repo itself
    if (this.deps.paths.repoRoot) {
      add(path.basename(this.deps.paths.repoRoot), this.deps.paths.repoRoot);
      add('steward', this.deps.paths.repoRoot);
    }

    // 3. Persisted memory/projects.md
    try {
      const raw = await fs.readFile(this.deps.paths.projectsMemoryPath, 'utf8');
      for (const line of raw.split('\n')) {
        const m = line.match(/^-\s+([^:]+):\s+(\/[^|]+)\s*\|/);
        if (m) {
          add(m[1].trim(), m[2].trim());
        }
      }
    } catch {
      // ignore
    }

    this.cachedProjectsMemory = { loadedAt: now, entries };
    return entries;
  }

  private async resolveRepoDir(options: {
    explicitPath?: string;
    boundWindow?: WindowEntry | null;
    textBlocks: string[];
    mentionedFiles?: string[];
  }): Promise<string | null> {
    // 1. Explicit projectPath on task/metadata
    if (options.explicitPath) {
      const p = expandHome(options.explicitPath);
      if (await pathExists(p)) return p;
    }

    // 2. Bound window projectPath
    if (options.boundWindow?.projectPath && (await pathExists(options.boundWindow.projectPath))) {
      return options.boundWindow.projectPath;
    }

    const combined = options.textBlocks.filter(Boolean).join('\n');

    // 3. Explicit absolute or ~/ paths in text
    for (const candidate of extractAbsolutePaths(combined)) {
      try {
        const st = await fs.stat(candidate);
        const probeDir = st.isDirectory() ? candidate : path.dirname(candidate);
        const root = await execGit(probeDir, ['rev-parse', '--show-toplevel']);
        if (root?.trim()) return root.trim();
      } catch {
        // Path doesn't exist; try its parent dir in case a deleted file path was mentioned inside a repo
        const parentDir = path.dirname(candidate);
        if (parentDir && parentDir !== candidate && (await pathExists(parentDir))) {
          const root = await execGit(parentDir, ['rev-parse', '--show-toplevel']);
          if (root?.trim()) return root.trim();
        }
      }
    }

    // 4. Match known project names mentioned in text
    const known = await this.loadKnownProjects();
    const lower = combined.toLowerCase();
    for (const proj of known) {
      if (proj.name.length < 3) continue;
      const escaped = proj.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(lower) && (await pathExists(proj.path))) {
        return proj.path;
      }
    }

    // 5. Match mentioned files uniquely against open window project directories
    const openRepoPaths = Array.from(
      new Set(
        this.deps.inventory
          .getWindows()
          .map((w) => w.projectPath)
          .filter((p): p is string => Boolean(p)),
      ),
    );
    if (options.mentionedFiles && options.mentionedFiles.length > 0 && openRepoPaths.length > 0) {
      const matchingRepos: string[] = [];
      for (const repo of openRepoPaths) {
        for (const f of options.mentionedFiles) {
          if (await pathExists(path.join(repo, f))) {
            matchingRepos.push(repo);
            break;
          }
        }
      }
      if (matchingRepos.length === 1) {
        return matchingRepos[0];
      }
    }

    // 6. Unambiguous single open agent repo fallback (only if strictly 1 repo is open)
    if (openRepoPaths.length === 1 && (await pathExists(openRepoPaths[0]))) {
      return openRepoPaths[0];
    }

    return null;
  }

  private markTaskThreadPromptsAnswered(taskId: string, customAnswer: string): ChatMessage[] {
    const updated: ChatMessage[] = [];
    const taskCh = `task:${taskId}`;
    for (const m of this.deps.agent.getChatHistory(taskCh)) {
      if (m.interactivePrompt && !m.interactivePrompt.answered) {
        const patched = this.deps.agent.markInteractivePromptAnswered(m.id, { customAnswer });
        if (patched) {
          updated.push(patched);
          this.deps.onMessageUpdated?.(patched);
        }
      }
    }
    return updated;
  }

  private async evaluatePendingTask(
    task: AgentTask,
    outTasks: AgentTask[],
    outMessages: ChatMessage[],
  ): Promise<PendingRecheckResolution | null> {
    // Re-read current task in case it was already updated concurrently
    const freshTask = this.deps.tasks.get(task.id);
    if (!freshTask || (freshTask.status !== 'waiting_user' && freshTask.status !== 'blocked')) {
      return null;
    }
    if (freshTask.isChecking) return null;

    const askedAt = freshTask.pendingQuestion?.askedAt || freshTask.schedule.lastCheckAt || freshTask.updatedAt;
    const askedAtMs = new Date(askedAt).getTime();

    // 1. Check task chat history for a user message after askedAt confirming completion
    const threadMsgs = this.deps.agent.getChatHistory(`task:${freshTask.id}`);
    const laterUserCompletion = threadMsgs.find((m) => {
      if (m.role !== 'user') return false;
      const ts = new Date(m.timestamp).getTime();
      return Number.isFinite(ts) && ts > askedAtMs + 500 && isUserCompletionReply(m.markdown);
    });
    if (laterUserCompletion) {
      const note = 'Done by you';
      const updated = await this.deps.tasks.autoResolvePendingTask(freshTask.id, {
        mode: 'complete',
        note,
        detail: `Auto-resolved from your chat message: "${laterUserCompletion.markdown.slice(0, 120)}"`,
      });
      if (updated) {
        outTasks.push(updated);
        outMessages.push(...this.markTaskThreadPromptsAnswered(freshTask.id, note));
        await this.logAutoResolve('task', freshTask.shortId, note, 'User confirmed done in task thread');
        return {
          kind: 'task',
          id: freshTask.id,
          action: 'completed',
          note,
          reason: 'chat_reply_done',
        };
      }
    }

    const boundWin = this.deps.tasks.resolveTaskWindow(freshTask);

    // 2. Check Git live state when the pending question/blocker/task is about git commit/push/stash/conflicts
    const primaryQuestionText = [
      freshTask.pendingQuestion?.question,
      freshTask.pendingQuestion?.context,
      freshTask.currentBlocker,
      !freshTask.pendingQuestion ? `${freshTask.title}\n${freshTask.objective}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const recommendedOpt =
      freshTask.pendingQuestion?.options.find((o) => o.recommended)?.label ??
      freshTask.pendingQuestion?.options[0]?.label;

    const gitIntent = detectGitQuestionIntent(primaryQuestionText, {
      recommendedOptionText: recommendedOpt,
      allTextForFiles: [
        primaryQuestionText,
        freshTask.title,
        freshTask.objective,
        freshTask.lastSummary,
        ...threadMsgs.slice(-4).map((m) => m.markdown),
      ]
        .filter(Boolean)
        .join('\n'),
    });

    const repoDir = await this.resolveRepoDir({
      explicitPath: freshTask.projectPath,
      boundWindow: boundWin,
      textBlocks: [
        freshTask.title,
        freshTask.objective,
        freshTask.instructions,
        freshTask.pendingQuestion?.question ?? '',
        freshTask.pendingQuestion?.context ?? '',
        freshTask.currentBlocker ?? '',
        ...threadMsgs.slice(-4).map((m) => m.markdown),
      ],
      mentionedFiles: gitIntent.mentionedPaths,
    });

    let gitSnap: GitRepoSnapshot | null = null;
    if (repoDir) {
      gitSnap = await inspectGitRepo(repoDir, askedAt, gitIntent.mentionedPaths);
    }

    const pendingQuestionTextForGuard = [
      freshTask.pendingQuestion?.question,
      freshTask.pendingQuestion?.context,
      freshTask.currentBlocker,
      freshTask.lastSummary,
    ]
      .filter(Boolean)
      .join('\n');
    const isChatBindingPrompt =
      /\b(?:which\s+chat|bind(?:ing)?\s+(?:a\s+)?chat|no\s+bound\s+chat|unbound\s+chat|shared\s+.*window)\b/i.test(
        pendingQuestionTextForGuard,
      );

    if (!isChatBindingPrompt && isGitIntent(gitIntent) && gitSnap) {
      let satisfied = false;
      let note = 'Done by you';
      let detail = '';

      if (gitIntent.branchToDelete) {
        const exists = await gitBranchExists(gitSnap.rootDir, gitIntent.branchToDelete);
        if (exists === false) {
          satisfied = true;
          note = `Done by you — branch ${gitIntent.branchToDelete} deleted`;
          detail = `Local branch ${gitIntent.branchToDelete} no longer exists.`;
        }
      } else {
        const evalRes = evaluateGitResolution(gitIntent, gitSnap);
        satisfied = evalRes.satisfied;
        note = evalRes.note;
        detail = evalRes.detail;
      }

      if (satisfied) {
        const taskItselfIsGit = isGitIntent(
          detectGitQuestionIntent(`${freshTask.title}\n${freshTask.objective}`),
        );
        const hasRemainingMilestones = freshTask.milestones.some((m) => !m.done);
        const mode: 'complete' | 'resume' =
          taskItselfIsGit || !hasRemainingMilestones || freshTask.progress >= 90 ? 'complete' : 'resume';

        const updated = await this.deps.tasks.autoResolvePendingTask(freshTask.id, {
          mode,
          note,
          detail,
        });
        if (updated) {
          outTasks.push(updated);
          outMessages.push(...this.markTaskThreadPromptsAnswered(freshTask.id, note));
          await this.logAutoResolve('task', freshTask.shortId, note, detail);
          return {
            kind: 'task',
            id: freshTask.id,
            action: mode === 'complete' ? 'completed' : 'resumed',
            note,
            reason: 'git_state_clean',
          };
        }
      }
    }

    // 3. Check bound window live state (zero-OCR, read-only)
    if (boundWin) {
      const prevCachedOutput = this.deps.inventory.getCachedOutput(boundWin.id);
      const prevWinStatus = boundWin.status;
      const liveOutput: StructuredOutput | null = await this.deps.inventory
        .readWindowOutput(boundWin.id, { allowOcr: false })
        .catch(() => prevCachedOutput ?? null);
      const freshWin = this.deps.inventory.getWindow(boundWin.id) ?? boundWin;
      const observedChat = sanitizeBoundChatTitle(
        liveOutput?.chatTitle ?? liveOutput?.conversation?.chatTitle ?? freshWin.activeChatTitle,
      );
      const isCrossWorkspace = Boolean(liveOutput?.workspaceMismatch || freshWin.workspaceMismatch);
      const sharedWindowSiblings = this.deps.tasks
        .list()
        .filter(
          (t) =>
            t.id !== freshTask.id &&
            t.windowId === freshWin.id &&
            t.status !== 'completed' &&
            t.status !== 'failed' &&
            t.status !== 'stale',
        );
      const isUnboundOnSharedWindow =
        !freshTask.chatTitle && isIdeQuickActionKind(freshWin.agentKind) && sharedWindowSiblings.length > 0;
      const pendingQuestionText = pendingQuestionTextForGuard;
      const isChatMismatch = Boolean(
        isUnboundOnSharedWindow ||
          isChatBindingPrompt ||
          (freshTask.chatTitle &&
            ((observedChat && !chatTitlesMatch(freshTask.chatTitle, observedChat)) ||
              (!observedChat && isIdeQuickActionKind(freshWin.agentKind)))),
      );

      // Never auto-resolve a task using a cross-workspace conversation, an unbound shared window,
      // a chat-binding disambiguation question, or a different chat on screen!
      const liveStatus = isCrossWorkspace || isChatMismatch ? null : (liveOutput?.status ?? freshWin.status);

      // 3a. Bound coding agent window is actively working again -> user unblocked/answered it directly!
      // Only fire when the pending item was actually blocked/waiting on this window (not an unrelated question)
      // and we observed a real working state (not an initial discovery artifact).
      const wasWindowWaitingOrBlockedForWorking =
        freshTask.status === 'blocked' ||
        isWindowWaitingPromptText(pendingQuestionText, freshWin.app);
      if (liveStatus === 'working' && wasWindowWaitingOrBlockedForWorking) {
        const note = `Done by you — ${freshWin.app} is working again`;
        const detail = `Live check saw ${freshWin.app} actively running (${liveOutput?.oneLineStatus || freshWin.oneLineStatus || 'working'}).`;
        const updated = await this.deps.tasks.autoResolvePendingTask(freshTask.id, {
          mode: 'resume',
          note,
          detail,
        });
        if (updated) {
          outTasks.push(updated);
          outMessages.push(...this.markTaskThreadPromptsAnswered(freshTask.id, 'Done by you'));
          await this.logAutoResolve('task', freshTask.shortId, note, detail);
          return {
            kind: 'task',
            id: freshTask.id,
            action: 'resumed',
            note,
            reason: 'window_working',
          };
        }
      }

      // 3b. Window is now clean idle (no waitingPrompt, no errorSummary) and genuinely progressed after askedAt
      const winChangedMs = new Date(freshWin.lastChangedAt).getTime();
      const transitionedFromAttention =
        prevWinStatus === 'waiting_for_input' || prevWinStatus === 'error';
      const contentHashChanged = Boolean(
        prevCachedOutput && liveOutput && prevCachedOutput.contentHash !== liveOutput.contentHash,
      );
      const hadPriorEvidenceOfChange =
        transitionedFromAttention ||
        contentHashChanged ||
        Boolean(prevCachedOutput && Number.isFinite(winChangedMs) && winChangedMs > askedAtMs + 2000);
      const windowCleanIdle =
        liveStatus === 'idle' &&
        !liveOutput?.waitingPrompt &&
        !liveOutput?.errorSummary;

      if (windowCleanIdle && hadPriorEvidenceOfChange) {
        const wasWindowWaitingOrBlocked =
          freshTask.status === 'blocked' ||
          isWindowWaitingPromptText(
            [
              freshTask.pendingQuestion?.question,
              freshTask.pendingQuestion?.context,
              freshTask.currentBlocker,
              freshTask.lastSummary,
            ]
              .filter(Boolean)
              .join('\n'),
            freshWin.app,
          );

        if (wasWindowWaitingOrBlocked) {
          const committedAfter = Boolean(
            gitSnap && gitSnap.isClean && gitSnap.recentCommitsSinceAsked.length > 0,
          );
          const hasRemainingMilestones = freshTask.milestones.some((m) => !m.done);
          const mode: 'complete' | 'resume' =
            committedAfter && !hasRemainingMilestones ? 'complete' : 'resume';
          const note =
            mode === 'complete'
              ? 'Done by you'
              : `Done by you — ${freshWin.app} is no longer waiting`;
          const detail = `Live window state for ${freshWin.app} is now idle with updated output after prompt time.`;
          const updated = await this.deps.tasks.autoResolvePendingTask(freshTask.id, {
            mode,
            note,
            detail,
          });
          if (updated) {
            outTasks.push(updated);
            outMessages.push(...this.markTaskThreadPromptsAnswered(freshTask.id, 'Done by you'));
            await this.logAutoResolve('task', freshTask.shortId, note, detail);
            return {
              kind: 'task',
              id: freshTask.id,
              action: mode === 'complete' ? 'completed' : 'resumed',
              note,
              reason: 'window_cleared_waiting',
            };
          }
        }
      }
    }

    // 4. Non-git task where user made matching commit(s) directly after askedAt and tree is clean
    if (
      gitSnap &&
      gitSnap.isClean &&
      gitSnap.recentCommitsSinceAsked.length > 0 &&
      commitsMatchTaskKeywords(
        gitSnap.recentCommitsSinceAsked,
        `${freshTask.title} ${freshTask.objective} ${freshTask.pendingQuestion?.question ?? ''}`,
      )
    ) {
      const latest = gitSnap.recentCommitsSinceAsked[0];
      const note = 'Done by you';
      const detail = `Detected matching commit ${latest.sha} ("${latest.subject}") with clean working tree.`;
      const updated = await this.deps.tasks.autoResolvePendingTask(freshTask.id, {
        mode: 'complete',
        note,
        detail,
      });
      if (updated) {
        outTasks.push(updated);
        outMessages.push(...this.markTaskThreadPromptsAnswered(freshTask.id, note));
        await this.logAutoResolve('task', freshTask.shortId, note, detail);
        return {
          kind: 'task',
          id: freshTask.id,
          action: 'completed',
          note,
          reason: 'matching_commit_found',
        };
      }
    }

    return null;
  }

  private async evaluatePendingConfirmation(
    conf: ConfirmationRequest,
    outConfirmations: ConfirmationRequest[],
  ): Promise<PendingRecheckResolution | null> {
    const fresh = this.deps.store.getConfirmation(conf.id);
    if (!fresh || fresh.status !== 'pending') return null;

    const text = [fresh.title, fresh.description, fresh.commandOrTarget].filter(Boolean).join('\n');

    // 1. File deletion confirmation: if all explicitly targeted absolute paths no longer exist -> already done
    const rmMatch = fresh.commandOrTarget.match(/\brm\s+(?:-[rfiv]+\s+)*((?:~\/|\/)[^\s;&|]+)/);
    if (rmMatch?.[1]) {
      const targetPath = expandHome(rmMatch[1]);
      if (!(await pathExists(targetPath))) {
        const note = 'Done by you — target already removed';
        const resolved = this.deps.store.autoResolveConfirmation(fresh.id, note);
        if (resolved) {
          outConfirmations.push(resolved);
          await this.logAutoResolve('confirmation', fresh.title, note, `Path ${targetPath} no longer exists.`);
          return {
            kind: 'confirmation',
            id: fresh.id,
            action: 'expired',
            note,
            reason: 'target_already_removed',
          };
        }
      }
    }

    // 2. Git-related confirmation (commit / push / reset / clean / branch delete)
    const gitIntent = detectGitQuestionIntent(text);
    if (isGitIntent(gitIntent)) {
      const metaProjectPath =
        typeof fresh.metadata?.projectPath === 'string' ? fresh.metadata.projectPath : undefined;
      const repoDir = await this.resolveRepoDir({
        explicitPath: metaProjectPath,
        textBlocks: [text],
        mentionedFiles: gitIntent.mentionedPaths,
      });
      if (repoDir) {
        if (gitIntent.branchToDelete) {
          const exists = await gitBranchExists(repoDir, gitIntent.branchToDelete);
          if (exists === false) {
            const note = `Done by you — branch ${gitIntent.branchToDelete} already deleted`;
            const resolved = this.deps.store.autoResolveConfirmation(fresh.id, note);
            if (resolved) {
              outConfirmations.push(resolved);
              await this.logAutoResolve('confirmation', fresh.title, note, `Branch ${gitIntent.branchToDelete} deleted.`);
              return {
                kind: 'confirmation',
                id: fresh.id,
                action: 'expired',
                note,
                reason: 'git_branch_deleted',
              };
            }
          }
        } else {
          const snap = await inspectGitRepo(repoDir, fresh.createdAt, gitIntent.mentionedPaths);
          if (snap) {
            const evalRes = evaluateGitResolution(gitIntent, snap);
            if (evalRes.satisfied) {
              const resolved = this.deps.store.autoResolveConfirmation(fresh.id, evalRes.note);
              if (resolved) {
                outConfirmations.push(resolved);
                await this.logAutoResolve('confirmation', fresh.title, evalRes.note, evalRes.detail);
                return {
                  kind: 'confirmation',
                  id: fresh.id,
                  action: 'expired',
                  note: evalRes.note,
                  reason: 'git_state_clean',
                };
              }
            }
          }
        }
      }
    }

    return null;
  }

  private async evaluateChatPrompt(
    channel: string,
    msg: ChatMessage,
    channelHistory: ChatMessage[],
    outMessages: ChatMessage[],
  ): Promise<PendingRecheckResolution | null> {
    const prompt: InteractivePrompt | undefined = msg.interactivePrompt;
    if (!prompt || prompt.answered) return null;

    const msgIdx = channelHistory.findIndex((m) => m.id === msg.id);
    const askedAt = prompt.askedAt || msg.timestamp;

    // 1. If linked to a task that is already completed or no longer waiting on this prompt
    const linkedTaskId = prompt.taskId ?? (channel.startsWith('task:') ? channel.slice(5) : undefined);
    if (linkedTaskId) {
      const linkedTask = this.deps.tasks.get(linkedTaskId);
      if (
        linkedTask &&
        (linkedTask.status === 'completed' ||
          linkedTask.status === 'failed' ||
          linkedTask.status === 'stale' ||
          (linkedTask.status === 'active' && !linkedTask.pendingQuestion))
      ) {
        const note = linkedTask.lastSummary?.startsWith('Done by you')
          ? linkedTask.lastSummary
          : linkedTask.status === 'completed'
            ? 'Done by you'
            : linkedTask.status === 'stale'
              ? 'Moved to stale'
              : 'Already handled';
        const patched = this.deps.agent.markInteractivePromptAnswered(msg.id, { customAnswer: note });
        if (patched) {
          outMessages.push(patched);
          this.deps.onMessageUpdated?.(patched);
          return {
            kind: 'prompt',
            id: msg.id,
            channel,
            action: 'answered',
            note,
            reason: 'linked_task_resolved',
          };
        }
      }
    }

    // 2. Check subsequent messages in the same chat channel
    if (msgIdx !== -1 && msgIdx < channelHistory.length - 1) {
      const after = channelHistory.slice(msgIdx + 1);
      const userDoneMsg = after.find((m) => m.role === 'user' && isUserCompletionReply(m.markdown));
      if (userDoneMsg) {
        const note = 'Done by you';
        const patched = this.deps.agent.markInteractivePromptAnswered(msg.id, { customAnswer: note });
        if (patched) {
          outMessages.push(patched);
          this.deps.onMessageUpdated?.(patched);
          await this.logAutoResolve('prompt', prompt.question, note, 'User replied done in chat');
          return {
            kind: 'prompt',
            id: msg.id,
            channel,
            action: 'answered',
            note,
            reason: 'chat_reply_done',
          };
        }
      }

      // If user sent a follow-up message AND Steward already responded after this prompt, conversation moved on
      const firstUserAfterIdx = after.findIndex((m) => m.role === 'user');
      const hasStewardReplyAfterUser =
        firstUserAfterIdx !== -1 &&
        after.slice(firstUserAfterIdx + 1).some((m) => m.role === 'steward');
      if (hasStewardReplyAfterUser) {
        const note = 'Handled in chat';
        const patched = this.deps.agent.markInteractivePromptAnswered(msg.id, { customAnswer: note });
        if (patched) {
          outMessages.push(patched);
          this.deps.onMessageUpdated?.(patched);
          return {
            kind: 'prompt',
            id: msg.id,
            channel,
            action: 'answered',
            note,
            reason: 'conversation_moved_on',
          };
        }
      }
    }

    // 3. Git state verification for commit/push/stash/conflict questions in chat
    const primaryText = [prompt.question, prompt.context].filter(Boolean).join('\n');
    const recommendedOpt =
      prompt.options.find((o) => o.recommended)?.label ?? prompt.options[0]?.label;
    const precedingContext =
      msgIdx > 0
        ? channelHistory.slice(Math.max(0, msgIdx - 4), msgIdx).map((m) => m.markdown)
        : [];
    const gitIntent = detectGitQuestionIntent(primaryText, {
      recommendedOptionText: recommendedOpt,
      allTextForFiles: [primaryText, msg.markdown, ...precedingContext].filter(Boolean).join('\n'),
    });

    if (isGitIntent(gitIntent)) {
      const linkedTask = linkedTaskId ? this.deps.tasks.get(linkedTaskId) : undefined;
      const boundWin = linkedTask ? this.deps.tasks.resolveTaskWindow(linkedTask) : null;
      const repoDir = await this.resolveRepoDir({
        explicitPath: linkedTask?.projectPath,
        boundWindow: boundWin,
        textBlocks: [primaryText, msg.markdown, ...precedingContext],
        mentionedFiles: gitIntent.mentionedPaths,
      });
      if (repoDir) {
        const snap = await inspectGitRepo(repoDir, askedAt, gitIntent.mentionedPaths);
        if (snap) {
          const evalRes = evaluateGitResolution(gitIntent, snap);
          if (evalRes.satisfied) {
            const patched = this.deps.agent.markInteractivePromptAnswered(msg.id, {
              customAnswer: evalRes.note,
            });
            if (patched) {
              outMessages.push(patched);
              this.deps.onMessageUpdated?.(patched);
              await this.logAutoResolve('prompt', prompt.question, evalRes.note, evalRes.detail);
              return {
                kind: 'prompt',
                id: msg.id,
                channel,
                action: 'answered',
                note: evalRes.note,
                reason: 'git_state_clean',
              };
            }
          }
        }
      }
    }

    return null;
  }

  private async logAutoResolve(
    kind: 'task' | 'confirmation' | 'prompt',
    target: string,
    note: string,
    detail: string,
  ): Promise<void> {
    await this.deps.store
      .logAudit({
        actor: 'host',
        action: 'pending_auto_resolved',
        target: `${kind}: ${target.slice(0, 100)}`,
        summary: `${note}${detail ? ` (${detail.slice(0, 140)})` : ''}`,
        outcome: 'ok',
        controlState: this.deps.control.getState(),
      })
      .catch(() => undefined);
  }

  public async recheck(req: PendingRecheckRequest = {}): Promise<PendingRecheckResult> {
    const now = Date.now();
    this.pruneCooldownCache(now);

    const scope = req.scope ?? 'all';
    const force = Boolean(req.force);
    const includeTasks = scope === 'all' || scope === 'tasks';
    const includeConfirmations = scope === 'all' || scope === 'confirmations';
    const includePrompts = scope === 'all' || scope === 'prompts' || scope === 'tasks';

    const taskFilter = req.taskIds && req.taskIds.length > 0 ? new Set(req.taskIds) : null;
    const allTasks = this.deps.tasks.list();
    const pendingTasks = includeTasks
      ? allTasks.filter(
          (t) =>
            (t.status === 'waiting_user' || t.status === 'blocked') &&
            (!taskFilter || taskFilter.has(t.id)),
        )
      : [];

    const pendingConfirmations = includeConfirmations ? this.deps.store.listConfirmations(true) : [];

    // Build set of chat channels to scan for unanswered interactivePrompts
    const channelSet = new Set<string>();
    if (includePrompts) {
      if (req.channels && req.channels.length > 0) {
        for (const ch of req.channels) {
          if (ch.trim()) channelSet.add(ch.trim());
        }
      } else {
        if (scope === 'all' || scope === 'prompts') {
          channelSet.add('general');
        }
        for (const t of pendingTasks) {
          channelSet.add(`task:${t.id}`);
        }
      }
    }

    const sweepCandidateTasks = includeTasks
      ? allTasks.filter(
          (t) =>
            (t.status === 'active' ||
              t.status === 'paused' ||
              t.status === 'waiting_user' ||
              t.status === 'blocked') &&
            (!taskFilter || taskFilter.has(t.id)),
        )
      : [];

    // Refresh window inventory once if we have pending items or an explicit forced task sweep
    const shouldRefreshWindows =
      pendingTasks.length > 0 ||
      pendingConfirmations.length > 0 ||
      channelSet.size > 0 ||
      (force && sweepCandidateTasks.length > 0);
    if (shouldRefreshWindows) {
      await this.ensureFreshWindows(force);
    }

    let checkedCount = 0;
    let skippedCooldownCount = 0;
    const resolved: PendingRecheckResolution[] = [];
    const updatedTasks: AgentTask[] = [];
    const updatedConfirmations: ConfirmationRequest[] = [];
    const updatedMessages: ChatMessage[] = [];

    const runGated = async (
      key: string,
      fn: () => Promise<PendingRecheckResolution | null>,
    ): Promise<void> => {
      const existing = this.inFlight.get(key);
      if (existing) {
        const res = await existing;
        if (res) resolved.push(res);
        return;
      }
      const prevTs = this.lastCheckedAt.get(key) ?? 0;
      const currentNow = Date.now();
      if (!force && currentNow - prevTs < this.cooldownMs) {
        skippedCooldownCount += 1;
        return;
      }
      this.lastCheckedAt.set(key, currentNow);
      checkedCount += 1;
      const promise = fn().finally(() => {
        this.inFlight.delete(key);
      });
      this.inFlight.set(key, promise);
      const res = await promise;
      if (res) resolved.push(res);
    };

    // 1. Recheck pending tasks (concurrently, bounded)
    await runWithConcurrency(pendingTasks, MAX_CONCURRENT_CHECKS, async (task) => {
      await runGated(`task:${task.id}`, () =>
        this.evaluatePendingTask(task, updatedTasks, updatedMessages),
      );
    });

    // 1b. Sweep stale / abandoned / idle-completed tasks (active, paused, blocked, waiting_user)
    if (includeTasks && sweepCandidateTasks.length > 0) {
      const sweepKey = taskFilter
        ? `tasks:stale_sweep:${Array.from(taskFilter).sort().join(',')}`
        : 'tasks:stale_sweep';
      await runGated(sweepKey, async () => {
        const sweepRes = await this.deps.tasks.sweepStaleTasks({
          force,
          taskIds: taskFilter ? Array.from(taskFilter) : undefined,
        });
        const seenIds = new Set(updatedTasks.map((t) => t.id));
        for (const outcome of sweepRes.outcomes) {
          if (!seenIds.has(outcome.task.id)) {
            updatedTasks.push(outcome.task);
            seenIds.add(outcome.task.id);
          }
          if (outcome.action === 'completed' || outcome.action === 'marked_stale') {
            updatedMessages.push(...this.markTaskThreadPromptsAnswered(outcome.task.id, outcome.note));
            resolved.push({
              kind: 'task',
              id: outcome.task.id,
              action: outcome.action === 'completed' ? 'completed' : 'stale',
              note: outcome.note,
              reason: outcome.reason,
            });
          }
        }
        return null;
      });
    }

    // 2. Recheck pending confirmations
    await runWithConcurrency(pendingConfirmations, MAX_CONCURRENT_CHECKS, async (conf) => {
      await runGated(`confirmation:${conf.id}`, () =>
        this.evaluatePendingConfirmation(conf, updatedConfirmations),
      );
    });

    // 3. Recheck unanswered interactivePrompt cards in chat channels
    if (channelSet.size > 0) {
      const promptItems: Array<{ channel: string; msg: ChatMessage; history: ChatMessage[] }> = [];
      for (const ch of channelSet) {
        const history = this.deps.agent.getChatHistory(ch);
        const recent = history.slice(-25);
        for (const msg of recent) {
          if (msg.interactivePrompt && !msg.interactivePrompt.answered) {
            promptItems.push({ channel: ch, msg, history });
          }
        }
      }
      await runWithConcurrency(promptItems, MAX_CONCURRENT_CHECKS, async (item) => {
        await runGated(`prompt:${item.channel}:${item.msg.id}`, () =>
          this.evaluateChatPrompt(item.channel, item.msg, item.history, updatedMessages),
        );
      });
    }

    // 4. On Glance ('all'), also refresh live output for any window currently flagged waiting_for_input/error
    if (scope === 'all') {
      const attentionWindows = this.deps.inventory
        .getWindows()
        .filter((w) => w.status === 'waiting_for_input' || w.status === 'error' || w.needsAttention);
      await runWithConcurrency(attentionWindows, MAX_CONCURRENT_CHECKS, async (win) => {
        await runGated(`window:${win.id}`, async () => {
          await this.deps.inventory.readWindowOutput(win.id, { allowOcr: false }).catch(() => null);
          return null;
        });
      });
    }

    return {
      checkedAt: new Date().toISOString(),
      checkedCount,
      skippedCooldownCount,
      resolved,
      updatedTasks,
      updatedConfirmations,
      updatedMessages,
    };
  }
}
