import fs from 'node:fs';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentTask, WindowEntry } from '@steward/shared';

export interface KnownProjectEntry {
  name: string;
  projectPath: string;
  app: string;
  branch?: string;
  state?: string;
  updatedAt?: string;
}

export interface RepoPreference {
  repoPath: string;
  repoName: string;
  preferredApp?: string;
  sources: Array<'known_projects' | 'past_tasks'>;
  taskCount: number;
  lastWindowId?: string;
  lastWindowTitle?: string;
  branch?: string;
}

export interface WindowWorkspaceCheck {
  ok: boolean;
  refused: boolean;
  overridden?: boolean;
  reason?: 'wrong_app' | 'wrong_folder' | 'project_unverified' | 'no_window';
  expectedRepo?: string;
  expectedApp?: string;
  actualApp?: string;
  actualProjectPath?: string | null;
  actualBranch?: string;
  detail: string;
}

export interface MismatchedWindowSummary {
  id: string;
  app: string;
  title: string;
  projectPath?: string | null;
  branch?: string;
}

export interface RepoHandoffResolution {
  status: 'matched' | 'wrong_app' | 'wrong_folder' | 'no_window' | 'ambiguous' | 'no_repo';
  window?: WindowEntry;
  matches?: WindowEntry[];
  expectedRepo?: string;
  expectedApp?: string;
  appSource?: string;
  actualApp?: string;
  actualProjectPath?: string | null;
  actualBranch?: string;
  mismatchedWindows: MismatchedWindowSummary[];
  openApp?: { app: string; folder: string };
  recommendedAction: 'send' | 'open_app' | 'ask_user';
  detail: string;
}

const APP_SYNONYM_GROUPS: string[][] = [
  ['code', 'vs code', 'vscode', 'visual studio code'],
  ['code - insiders', 'vscode insiders', 'vs code insiders', 'visual studio code - insiders'],
  ['antigravity ide', 'agy ide'],
  ['antigravity', 'agy'],
  ['cursor'],
  ['conductor'],
  ['windsurf'],
  ['zed'],
  ['claude', 'claude code'],
  ['codex'],
  ['chatgpt'],
  ['iterm', 'iterm2'],
  ['terminal'],
  ['ghostty'],
  ['warp'],
  ['kitty'],
  ['alacritty'],
  ['wezterm'],
];

const DEDICATED_IDE_APP_RE = /\b(?:antigravity|cursor|conductor|code|visual studio code|windsurf|zed|claude|codex|chatgpt)\b/i;
const TERMINAL_APP_RE = /\b(?:terminal|iterm2?|ghostty|warp|kitty|alacritty|wezterm)\b/i;

export function expandHomePath(rawPath: string): string {
  const s = rawPath.trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return s;
}

export function normalizeRepoPath(rawPath: string): string {
  const expanded = expandHomePath(rawPath);
  if (!expanded) return '';
  const resolved = path.resolve(expanded).replace(/\/+$/, '') || '/';
  try {
    return fs.realpathSync(resolved).replace(/\/+$/, '') || '/';
  } catch {
    return resolved;
  }
}

export function canonicalizeAppName(appName: string): string {
  const norm = appName
    .trim()
    .toLowerCase()
    .replace(/\.app$/i, '')
    .replace(/\s+/g, ' ');
  if (!norm) return '';
  for (const group of APP_SYNONYM_GROUPS) {
    if (group.includes(norm)) return group[0];
  }
  return norm;
}

/**
 * Strict app identity comparison:
 * - "Antigravity IDE" !== "Antigravity" (distinct installed apps!)
 * - "Code" !== "Code - Insiders"
 * - "VS Code" === "Code" === "Visual Studio Code"
 */
export function appsMatch(expectedApp: string, actualApp: string): boolean {
  const exp = canonicalizeAppName(expectedApp);
  const act = canonicalizeAppName(actualApp);
  if (!exp || !act) return false;
  return exp === act;
}

export function isDedicatedIdeApp(appName: string): boolean {
  const s = appName.trim();
  return Boolean(s && DEDICATED_IDE_APP_RE.test(s) && !TERMINAL_APP_RE.test(s));
}

export function isSameAppFamily(expectedApp: string, actualApp: string): boolean {
  const exp = canonicalizeAppName(expectedApp);
  const act = canonicalizeAppName(actualApp);
  if (!exp || !act) return false;
  if (exp === act) return true;
  if ((exp === 'antigravity ide' && act === 'antigravity') || (exp === 'antigravity' && act === 'antigravity ide')) {
    return true;
  }
  if ((exp === 'code' && act === 'code - insiders') || (exp === 'code - insiders' && act === 'code')) {
    return true;
  }
  return false;
}

function resolveGitCommonDirSync(projectPath: string): string | null {
  try {
    const dotGit = path.join(projectPath, '.git');
    const st = fsSync.statSync(dotGit);
    if (st.isDirectory()) return normalizeRepoPath(dotGit);
    if (st.isFile()) {
      const pointer = fsSync.readFileSync(dotGit, 'utf8').trim();
      const m = pointer.match(/^gitdir:\s*(.+)$/i);
      if (m) {
        const gitDir = path.isAbsolute(m[1].trim()) ? m[1].trim() : path.resolve(projectPath, m[1].trim());
        const commonFile = path.join(gitDir, 'commondir');
        if (fsSync.existsSync(commonFile)) {
          const rel = fsSync.readFileSync(commonFile, 'utf8').trim();
          return normalizeRepoPath(path.isAbsolute(rel) ? rel : path.resolve(gitDir, rel));
        }
        return normalizeRepoPath(gitDir);
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export function pathsMatchRepo(actualPath: string, expectedRepoPath: string): boolean {
  const act = normalizeRepoPath(actualPath);
  const exp = normalizeRepoPath(expectedRepoPath);
  if (!act || !exp) return false;
  if (act === exp) return true;
  if (act.startsWith(exp + path.sep)) return true;
  // Recognize git worktrees sharing the same git common dir
  const actCommon = resolveGitCommonDirSync(act);
  const expCommon = resolveGitCommonDirSync(exp);
  if (actCommon && expCommon && actCommon === expCommon) return true;
  return false;
}

export function parseKnownProjectsMarkdown(markdown: string): KnownProjectEntry[] {
  const byPath = new Map<string, KnownProjectEntry>();
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('- ')) continue;
    const m = line.match(/^- ([^:]+):\s*([^|]+)\|([^|]+)\|([^|]+)(?:\|\s*updated:\s*(.+))?$/);
    if (!m) continue;
    const name = m[1].trim();
    const rawPath = m[2].trim();
    const app = m[3].trim();
    const state = m[4].trim();
    const updatedAt = m[5]?.trim();
    const projectPath = normalizeRepoPath(rawPath);
    if (!projectPath) continue;
    const branchMatch = state.match(/\bbranch=([^;,\s]+)/i);
    byPath.set(projectPath, {
      name: name || path.basename(projectPath),
      projectPath,
      app,
      branch: branchMatch ? branchMatch[1] : undefined,
      state,
      updatedAt,
    });
  }
  return Array.from(byPath.values());
}

function normalizeNameToken(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function resolveRepoPreference(
  repoQueryOrPath: string,
  history: {
    knownProjects: KnownProjectEntry[];
    tasks: Array<Pick<AgentTask, 'projectPath' | 'windowApp' | 'windowId' | 'windowTitle' | 'updatedAt' | 'createdAt'>>;
  },
): RepoPreference | null {
  const raw = repoQueryOrPath.trim();
  if (!raw) return null;

  const looksLikePath = raw.startsWith('/') || raw.startsWith('~/') || raw === '~' || raw.includes(path.sep);
  const candidateNormPath = looksLikePath ? normalizeRepoPath(raw) : '';
  const queryLower = raw.toLowerCase();
  const queryToken = normalizeNameToken(raw);

  let matchedProject: KnownProjectEntry | null = null;
  if (candidateNormPath) {
    matchedProject =
      history.knownProjects.find((p) => normalizeRepoPath(p.projectPath) === candidateNormPath) ?? null;
  }
  if (!matchedProject) {
    matchedProject =
      history.knownProjects.find(
        (p) =>
          p.name.toLowerCase() === queryLower ||
          path.basename(p.projectPath).toLowerCase() === queryLower,
      ) ?? null;
  }
  if (!matchedProject && queryToken.length >= 3) {
    const tokenMatches = history.knownProjects.filter(
      (p) =>
        normalizeNameToken(p.name) === queryToken ||
        normalizeNameToken(path.basename(p.projectPath)) === queryToken,
    );
    if (tokenMatches.length === 1) {
      matchedProject = tokenMatches[0];
    }
  }

  const matchingTasks = history.tasks.filter((t) => {
    if (!t.projectPath) return false;
    const tp = normalizeRepoPath(t.projectPath);
    if (matchedProject && tp === normalizeRepoPath(matchedProject.projectPath)) return true;
    if (candidateNormPath && tp === candidateNormPath) return true;
    const base = path.basename(tp).toLowerCase();
    if (base === queryLower) return true;
    if (queryToken.length >= 3 && normalizeNameToken(base) === queryToken) return true;
    return false;
  });

  const resolvedRepoPath =
    matchedProject?.projectPath ||
    (matchingTasks[0]?.projectPath ? normalizeRepoPath(matchingTasks[0].projectPath) : '') ||
    candidateNormPath;

  if (!resolvedRepoPath) return null;

  const appStats = new Map<string, { app: string; count: number; latestMs: number }>();
  let lastWindowId: string | undefined;
  let lastWindowTitle: string | undefined;
  let latestTaskMs = 0;

  for (const t of matchingTasks) {
    const appName = (t.windowApp ?? '').trim();
    const ts = new Date(t.updatedAt || t.createdAt || 0).getTime() || 0;
    if (ts >= latestTaskMs && t.windowId) {
      latestTaskMs = ts;
      lastWindowId = t.windowId;
      lastWindowTitle = t.windowTitle;
    }
    if (!appName) continue;
    const key = canonicalizeAppName(appName);
    const cur = appStats.get(key) ?? { app: appName, count: 0, latestMs: 0 };
    cur.count += 1;
    if (ts >= cur.latestMs) {
      cur.latestMs = ts;
      cur.app = appName;
    }
    appStats.set(key, cur);
  }

  const rankedTaskApps = Array.from(appStats.values()).sort((a, b) => {
    const aIde = isDedicatedIdeApp(a.app) ? 1 : 0;
    const bIde = isDedicatedIdeApp(b.app) ? 1 : 0;
    if (aIde !== bIde) return bIde - aIde;
    if (b.count !== a.count) return b.count - a.count;
    return b.latestMs - a.latestMs;
  });

  const sources: Array<'known_projects' | 'past_tasks'> = [];
  let preferredApp = '';
  const topTaskApp = rankedTaskApps[0];

  if (matchedProject?.app) {
    sources.push('known_projects');
    preferredApp = matchedProject.app;
  }
  if (topTaskApp) {
    sources.push('past_tasks');
    if (!preferredApp) {
      preferredApp = topTaskApp.app;
    } else if (!isDedicatedIdeApp(preferredApp) && isDedicatedIdeApp(topTaskApp.app)) {
      preferredApp = topTaskApp.app;
    }
  }

  return {
    repoPath: resolvedRepoPath,
    repoName: matchedProject?.name || path.basename(resolvedRepoPath),
    preferredApp: preferredApp || undefined,
    sources,
    taskCount: matchingTasks.length,
    lastWindowId,
    lastWindowTitle,
    branch: matchedProject?.branch,
  };
}

/**
 * Extracts a repo reference from a user's target query or prompt text using Known Projects,
 * past tasks, explicit filesystem paths, or "this repo" (resolved to currentRepoPath).
 */
export function extractRepoReferenceFromText(
  text: string,
  options: {
    knownProjects: KnownProjectEntry[];
    tasks?: Array<Pick<AgentTask, 'projectPath'>>;
    currentRepoPath?: string;
  },
): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 1. Explicit absolute or ~/ filesystem path
  const pathMatch = trimmed.match(/(?:^|[\s("'`])((?:~\/|\/)[A-Za-z0-9._/@-]+)(?:$|[\s)"'`,.:;!?])/);
  if (pathMatch && pathMatch[1]) {
    const candidate = normalizeRepoPath(pathMatch[1]);
    if (candidate && candidate !== '/' && candidate !== os.homedir()) {
      return candidate;
    }
  }

  // 2. "this repo" / "current repo" / "this project"
  if (
    options.currentRepoPath &&
    /\b(?:this|the\s+current|current)\s+(?:repo|repository|project|codebase)\b/i.test(trimmed)
  ) {
    return normalizeRepoPath(options.currentRepoPath);
  }

  // 3. Known project names or past task repo basenames (longest first so "remote-control" beats "control")
  const candidates: Array<{ token: string; repoPath: string }> = [];
  const seen = new Set<string>();
  for (const kp of options.knownProjects) {
    const normPath = normalizeRepoPath(kp.projectPath);
    const names = [kp.name, path.basename(normPath)].filter((n) => n && n.length >= 3);
    for (const n of names) {
      const key = `${n.toLowerCase()}::${normPath}`;
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push({ token: n, repoPath: normPath });
      }
    }
  }
  for (const t of options.tasks ?? []) {
    if (!t.projectPath) continue;
    const normPath = normalizeRepoPath(t.projectPath);
    const base = path.basename(normPath);
    if (base.length >= 3) {
      const key = `${base.toLowerCase()}::${normPath}`;
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push({ token: base, repoPath: normPath });
      }
    }
  }

  candidates.sort((a, b) => b.token.length - a.token.length);
  for (const c of candidates) {
    const escaped = c.token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[\s_-]+/g, '[\\s_-]+');
    const re = new RegExp(`(?:^|[^a-zA-Z0-9])${escaped}(?:$|[^a-zA-Z0-9])`, 'i');
    if (re.test(trimmed)) {
      return c.repoPath;
    }
  }

  return null;
}

/**
 * Verifies a single live WindowEntry against expected app and/or intended repo workspace folder.
 * Refuses by default when mismatched unless `allowProjectMismatch === true`.
 */
export function verifyWindowForRepo(
  win: WindowEntry | undefined | null,
  expected: {
    expectedProjectPath?: string;
    expectedApp?: string;
    allowProjectMismatch?: boolean;
  },
): WindowWorkspaceCheck {
  const expectedRepo = expected.expectedProjectPath ? normalizeRepoPath(expected.expectedProjectPath) : '';
  const expectedApp = (expected.expectedApp ?? '').trim();
  const allowProjectMismatch = Boolean(expected.allowProjectMismatch);

  if (!win) {
    return {
      ok: false,
      refused: true,
      reason: 'no_window',
      expectedRepo: expectedRepo || undefined,
      expectedApp: expectedApp || undefined,
      detail: expectedRepo
        ? `No open window found for ${expectedApp ? `${expectedApp} on ` : ''}${expectedRepo}.`
        : 'No target window found.',
    };
  }

  const actualProjectPath = win.projectPath ? normalizeRepoPath(win.projectPath) : null;
  const appOk = !expectedApp || appsMatch(expectedApp, win.app);
  const folderOk = !expectedRepo || (Boolean(actualProjectPath) && pathsMatchRepo(actualProjectPath!, expectedRepo));

  if (appOk && folderOk) {
    return {
      ok: true,
      refused: false,
      expectedRepo: expectedRepo || undefined,
      expectedApp: expectedApp || undefined,
      actualApp: win.app,
      actualProjectPath,
      actualBranch: win.gitBranch,
      detail: `Verified ${win.app}${actualProjectPath ? ` on ${actualProjectPath}` : ''}${win.gitBranch ? ` (branch ${win.gitBranch})` : ''}.`,
    };
  }

  if (allowProjectMismatch) {
    return {
      ok: true,
      refused: false,
      overridden: true,
      expectedRepo: expectedRepo || undefined,
      expectedApp: expectedApp || undefined,
      actualApp: win.app,
      actualProjectPath,
      actualBranch: win.gitBranch,
      detail: `Override enabled: sending to ${win.app} (${actualProjectPath ?? 'unknown folder'}) despite mismatch.`,
    };
  }

  if (!appOk) {
    return {
      ok: false,
      refused: true,
      reason: 'wrong_app',
      expectedRepo: expectedRepo || undefined,
      expectedApp,
      actualApp: win.app,
      actualProjectPath,
      actualBranch: win.gitBranch,
      detail:
        `Refused to send: target window "${win.title || win.id}" is in "${win.app}"` +
        `${actualProjectPath ? ` (workspace: ${actualProjectPath})` : ''}, ` +
        `but the requested app is "${expectedApp}"${expectedRepo ? ` (${expectedRepo})` : ''}.`,
    };
  }

  if (!actualProjectPath) {
    return {
      ok: false,
      refused: true,
      reason: 'project_unverified',
      expectedRepo,
      expectedApp: expectedApp || undefined,
      actualApp: win.app,
      actualProjectPath: null,
      actualBranch: win.gitBranch,
      detail:
        `Refused to send: could not verify the workspace folder open in "${win.app}" ("${win.title || win.id}") ` +
        `against intended repo "${expectedRepo}".`,
    };
  }

  return {
    ok: false,
    refused: true,
    reason: 'wrong_folder',
    expectedRepo,
    expectedApp: expectedApp || undefined,
    actualApp: win.app,
    actualProjectPath,
    actualBranch: win.gitBranch,
    detail:
      `Refused to send: "${win.app}" ("${win.title || win.id}") is open on "${actualProjectPath}", ` +
      `which does not match intended repo "${expectedRepo}".`,
  };
}

/**
 * Resolves the target app and live window for a repo before any hand-off using Known Projects,
 * past tasks, and live window workspace verification. Never selects a mismatched window.
 */
export function resolveRepoHandoffTarget(input: {
  repoQuery: string;
  explicitApp?: string;
  windows: WindowEntry[];
  knownProjects: KnownProjectEntry[];
  tasks: Array<Pick<AgentTask, 'projectPath' | 'windowApp' | 'windowId' | 'windowTitle' | 'updatedAt' | 'createdAt'>>;
}): RepoHandoffResolution {
  const pref = resolveRepoPreference(input.repoQuery, {
    knownProjects: input.knownProjects,
    tasks: input.tasks,
  });
  const looksLikePath =
    input.repoQuery.startsWith('/') || input.repoQuery.startsWith('~/') || input.repoQuery === '~';
  const expectedRepo = pref?.repoPath || (looksLikePath ? normalizeRepoPath(input.repoQuery) : '');
  const expectedApp = (input.explicitApp || pref?.preferredApp || '').trim() || undefined;
  const appSource = input.explicitApp ? 'explicit' : pref?.sources.join('+') || undefined;

  if (!expectedRepo) {
    return {
      status: 'no_repo',
      expectedApp,
      appSource,
      mismatchedWindows: [],
      recommendedAction: 'ask_user',
      detail: `Could not resolve repo "${input.repoQuery}".`,
    };
  }

  const inspected = input.windows.map((win) => {
    const projectPath = win.projectPath ? normalizeRepoPath(win.projectPath) : null;
    return {
      win,
      projectPath,
      branch: win.gitBranch,
      appMatches: !expectedApp || appsMatch(expectedApp, win.app),
      folderMatches: Boolean(projectPath) && pathsMatchRepo(projectPath!, expectedRepo),
    };
  });

  // History can suggest what to launch, but cannot veto a verified live editor.
  const requested = input.explicitApp?.trim();
  const exactMatches = inspected.filter(item => item.folderMatches &&
    (requested ? item.appMatches : isDedicatedIdeApp(item.win.app)));
  if (exactMatches.length === 1) {
    const m = exactMatches[0];
    return {
      status: 'matched',
      window: m.win,
      expectedRepo,
      expectedApp: m.win.app,
      appSource: requested ? 'explicit' : 'live_window',
      actualApp: m.win.app,
      actualProjectPath: m.projectPath,
      actualBranch: m.branch || pref?.branch,
      mismatchedWindows: [],
      recommendedAction: 'send',
      detail: `Verified ${m.win.app} on ${m.projectPath}${m.branch ? ` (branch ${m.branch})` : ''}.`,
    };
  }
  if (exactMatches.length > 1) {
    return {
      status: 'ambiguous',
      matches: exactMatches.map((m) => m.win),
      expectedRepo,
      expectedApp: requested || undefined,
      appSource: requested ? 'explicit' : 'live_window',
      mismatchedWindows: [],
      recommendedAction: 'ask_user',
      detail: `Multiple open ${requested || 'agent'} windows match ${expectedRepo}.`,
    };
  }

  const toSummary = (item: (typeof inspected)[number]): MismatchedWindowSummary => ({
    id: item.win.id,
    app: item.win.app,
    title: item.win.title,
    projectPath: item.projectPath,
    branch: item.branch,
  });

  const rightAppWindows = expectedApp ? inspected.filter((item) => item.appMatches) : [];
  if (rightAppWindows.length > 0) {
    const openApp = expectedApp ? { app: expectedApp, folder: expectedRepo } : undefined;
    const actualSummary = rightAppWindows
      .map((item) => `${item.win.app} (${item.projectPath ?? 'unknown folder'})`)
      .join(', ');
    return {
      status: 'wrong_folder',
      expectedRepo,
      expectedApp,
      appSource,
      actualApp: rightAppWindows[0].win.app,
      actualProjectPath: rightAppWindows[0].projectPath,
      mismatchedWindows: rightAppWindows.map(toSummary),
      openApp,
      recommendedAction: openApp ? 'open_app' : 'ask_user',
      detail: `${expectedApp} is open on ${actualSummary}, not ${expectedRepo}.`,
    };
  }

  if (expectedApp) {
    const wrongAppWindows = inspected.filter(
      (item) =>
        isSameAppFamily(expectedApp, item.win.app) ||
        item.folderMatches ||
        item.win.isAgentApp ||
        isDedicatedIdeApp(item.win.app),
    );
    if (wrongAppWindows.length > 0) {
      const actualSummary = wrongAppWindows
        .map((item) => `${item.win.app} (${item.projectPath ?? 'unknown folder'})`)
        .join(', ');
      return {
        status: 'wrong_app',
        expectedRepo,
        expectedApp,
        appSource,
        actualApp: wrongAppWindows[0].win.app,
        actualProjectPath: wrongAppWindows[0].projectPath,
        mismatchedWindows: wrongAppWindows.map(toSummary),
        openApp: { app: expectedApp, folder: expectedRepo },
        recommendedAction: 'open_app',
        detail: `No window of "${expectedApp}" (${appSource || 'history'}) is open for ${expectedRepo}. Found ${actualSummary}.`,
      };
    }
  } else {
    const otherIdeWindows = inspected.filter((item) => item.win.isAgentApp || isDedicatedIdeApp(item.win.app));
    if (otherIdeWindows.length > 0) {
      const actualSummary = otherIdeWindows
        .map((item) => `${item.win.app} (${item.projectPath ?? 'unknown folder'})`)
        .join(', ');
      return {
        status: 'wrong_folder',
        expectedRepo,
        mismatchedWindows: otherIdeWindows.map(toSummary),
        recommendedAction: 'ask_user',
        detail: `No open window has ${expectedRepo} open (open windows: ${actualSummary}).`,
      };
    }
  }

  return {
    status: 'no_window',
    expectedRepo,
    expectedApp,
    appSource,
    mismatchedWindows: [],
    openApp: expectedApp ? { app: expectedApp, folder: expectedRepo } : undefined,
    recommendedAction: expectedApp ? 'open_app' : 'ask_user',
    detail: expectedApp
      ? `No ${expectedApp} window is open for ${expectedRepo}.`
      : `No open coding window found for ${expectedRepo}.`,
  };
}
