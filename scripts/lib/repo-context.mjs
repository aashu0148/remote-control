#!/usr/bin/env node
/**
 * Context-first repo target resolution and workspace-match verification for Steward OS scripts.
 *
 * Ensures Steward NEVER sends a prompt into the wrong app (e.g. "Antigravity" instead of
 * "Antigravity IDE") or a window open on the wrong folder (e.g. /Users/.../carbon instead of
 * /Users/.../remote-control).
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PROJECT_MARKERS = ['.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'];

const APP_SYNONYM_GROUPS = [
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

export function expandHomePath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return s;
}

export function normalizeRepoPath(rawPath) {
  const expanded = expandHomePath(rawPath);
  if (!expanded) return '';
  const resolved = path.resolve(expanded).replace(/\/+$/, '') || '/';
  try {
    return fs.realpathSync(resolved).replace(/\/+$/, '') || '/';
  } catch {
    return resolved;
  }
}

export function canonicalizeAppName(appName) {
  const norm = String(appName || '')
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
 * - "Antigravity IDE" !== "Antigravity" (distinct macOS apps!)
 * - "Code" !== "Code - Insiders"
 * - "VS Code" === "Code" === "Visual Studio Code"
 */
export function appsMatch(expectedApp, actualApp) {
  const exp = canonicalizeAppName(expectedApp);
  const act = canonicalizeAppName(actualApp);
  if (!exp || !act) return false;
  return exp === act;
}

export function isDedicatedIdeApp(appName) {
  const s = String(appName || '').trim();
  return Boolean(s && DEDICATED_IDE_APP_RE.test(s) && !TERMINAL_APP_RE.test(s));
}

export function isSameAppFamily(expectedApp, actualApp) {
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

export function resolveGitCommonDirSync(projectPath) {
  if (!projectPath) return null;
  try {
    const resolved = path.resolve(expandHomePath(projectPath));
    const dotGit = path.join(resolved, '.git');
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return normalizeRepoPath(dotGit);
    if (st.isFile()) {
      const pointer = fs.readFileSync(dotGit, 'utf8').trim();
      const m = pointer.match(/^gitdir:\s*(.+)$/i);
      if (m) {
        const gitDir = path.isAbsolute(m[1].trim()) ? m[1].trim() : path.resolve(resolved, m[1].trim());
        const commonFile = path.join(gitDir, 'commondir');
        if (fs.existsSync(commonFile)) {
          const rel = fs.readFileSync(commonFile, 'utf8').trim();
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

export function pathsMatchRepo(actualPath, expectedRepoPath) {
  const act = normalizeRepoPath(actualPath);
  const exp = normalizeRepoPath(expectedRepoPath);
  if (!act || !exp) return false;
  if (act === exp) return true;
  // Allow a window opened inside a subfolder of the intended repo, never a parent or sibling dir
  if (act.startsWith(exp + path.sep)) return true;
  // Recognize git worktrees that share the same git common dir
  const actCommon = resolveGitCommonDirSync(act);
  const expCommon = resolveGitCommonDirSync(exp);
  if (actCommon && expCommon && actCommon === expCommon) return true;
  return false;
}

export function isMeaningfulProjectDir(dir) {
  const home = os.homedir();
  const normalized = path.resolve(expandHomePath(dir));
  if (normalized === '/' || normalized === home) return false;
  if (
    normalized.startsWith('/System') ||
    normalized.startsWith('/Applications') ||
    normalized.startsWith('/usr') ||
    normalized.startsWith('/bin') ||
    normalized.startsWith('/private/var') ||
    normalized.startsWith('/tmp') ||
    normalized.startsWith('/private/tmp')
  ) {
    return false;
  }
  if (normalized.startsWith(path.join(home, 'Library'))) return false;
  return true;
}

export function findNearestProjectRootSync(candidatePath) {
  if (!candidatePath) return null;
  let cur = path.resolve(expandHomePath(candidatePath));
  let directory = false;
  try {
    const st = fs.statSync(cur);
    directory = st.isDirectory();
    if (st.isFile()) cur = path.dirname(cur);
  } catch {
    return null;
  }

  const home = os.homedir();
  let firstNonGitRoot = null;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!isMeaningfulProjectDir(cur)) break;
    // Prefer the enclosing git root over inner monorepo sub-package manifests (e.g. packages/host/package.json)
    try {
      fs.accessSync(path.join(cur, '.git'));
      return normalizeRepoPath(cur);
    } catch {
      // continue searching upward for .git
    }
    if (!firstNonGitRoot) {
      for (const marker of PROJECT_MARKERS) {
        if (marker === '.git') continue;
        try {
          fs.accessSync(path.join(cur, marker));
          firstNonGitRoot = normalizeRepoPath(cur);
          break;
        } catch {
          // continue
        }
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur || parent === home || parent === '/') break;
    cur = parent;
  }
  if (firstNonGitRoot) return firstNonGitRoot;
  return directory && isMeaningfulProjectDir(candidatePath) ? normalizeRepoPath(candidatePath) : null;
}

export function readGitBranchSync(projectPath) {
  if (!projectPath) return undefined;
  try {
    const resolved = path.resolve(expandHomePath(projectPath));
    const dotGit = path.join(resolved, '.git');
    const st = fs.statSync(dotGit);
    let headPath = path.join(dotGit, 'HEAD');
    if (st.isFile()) {
      const pointer = fs.readFileSync(dotGit, 'utf8').trim();
      const m = pointer.match(/^gitdir:\s*(.+)$/i);
      if (m) {
        const target = path.isAbsolute(m[1].trim()) ? m[1].trim() : path.resolve(resolved, m[1].trim());
        headPath = path.join(target, 'HEAD');
      }
    }
    const head = fs.readFileSync(headPath, 'utf8').trim();
    const refMatch = head.match(/^ref:\s*refs\/heads\/(.+)$/);
    if (refMatch) return refMatch[1].trim();
    if (/^[0-9a-f]{7,40}$/i.test(head)) return `detached@${head.slice(0, 7)}`;
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Parses `$STEWARD_HOME/memory/projects.md` into structured project records.
 * Keeps the newest entry per normalized projectPath.
 */
export function parseKnownProjectsMarkdown(markdown) {
  const byPath = new Map();
  for (const rawLine of String(markdown || '').split('\n')) {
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

/**
 * Loads Known Projects (`memory/projects.md`) and past tasks (`tasks.json`) from `$STEWARD_HOME`
 * (or accepts in-memory arrays for deterministic unit tests).
 */
export function loadRepoHistory({ stewardHome, knownProjects, tasks } = {}) {
  const home = path.resolve(stewardHome || process.env.STEWARD_HOME || path.join(os.homedir(), '.steward'));
  let parsedProjects = Array.isArray(knownProjects) ? knownProjects : null;
  if (!parsedProjects) {
    try {
      const md = fs.readFileSync(path.join(home, 'memory', 'projects.md'), 'utf8');
      parsedProjects = parseKnownProjectsMarkdown(md);
    } catch {
      parsedProjects = [];
    }
  }

  let parsedTasks = Array.isArray(tasks) ? tasks : null;
  if (!parsedTasks) {
    try {
      const raw = fs.readFileSync(path.join(home, 'tasks.json'), 'utf8');
      const json = JSON.parse(raw);
      parsedTasks = Array.isArray(json?.tasks) ? json.tasks : [];
    } catch {
      parsedTasks = [];
    }
  }

  return { knownProjects: parsedProjects, tasks: parsedTasks };
}

function normalizeNameToken(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/**
 * Resolves a repo path or repo name against Known Projects and past tasks to determine
 * its canonical path and remembered preferred app.
 */
export function resolveRepoPreference(repoQueryOrPath, history = { knownProjects: [], tasks: [] }) {
  const raw = String(repoQueryOrPath || '').trim();
  if (!raw) return null;

  const knownProjects = Array.isArray(history.knownProjects) ? history.knownProjects : [];
  const tasks = Array.isArray(history.tasks) ? history.tasks : [];

  const looksLikePath = raw.startsWith('/') || raw.startsWith('~/') || raw === '~' || raw.includes(path.sep);
  const candidateNormPath = looksLikePath ? normalizeRepoPath(raw) : '';
  const queryLower = raw.toLowerCase();
  const queryToken = normalizeNameToken(raw);

  // 1. Match Known Projects
  let matchedProject = null;
  if (candidateNormPath) {
    matchedProject =
      knownProjects.find((p) => normalizeRepoPath(p.projectPath) === candidateNormPath) || null;
  }
  if (!matchedProject) {
    matchedProject =
      knownProjects.find(
        (p) =>
          p.name.toLowerCase() === queryLower ||
          path.basename(p.projectPath).toLowerCase() === queryLower,
      ) || null;
  }
  if (!matchedProject && queryToken.length >= 3) {
    const tokenMatches = knownProjects.filter(
      (p) =>
        normalizeNameToken(p.name) === queryToken ||
        normalizeNameToken(path.basename(p.projectPath)) === queryToken,
    );
    if (tokenMatches.length === 1) {
      matchedProject = tokenMatches[0];
    }
  }

  // 2. Match past tasks
  const matchingTasks = tasks.filter((t) => {
    if (!t?.projectPath) return false;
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

  // Aggregate app votes from past tasks
  const appStats = new Map();
  let lastWindowId;
  let lastWindowTitle;
  let latestTaskMs = 0;

  for (const t of matchingTasks) {
    const appName = String(t.windowApp || '').trim();
    const ts = new Date(t.updatedAt || t.createdAt || 0).getTime() || 0;
    if (ts >= latestTaskMs && t.windowId) {
      latestTaskMs = ts;
      lastWindowId = t.windowId;
      lastWindowTitle = t.windowTitle;
    }
    if (!appName) continue;
    const key = canonicalizeAppName(appName);
    const cur = appStats.get(key) || { app: appName, count: 0, latestMs: 0 };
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

  const sources = [];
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
      // Never let a generic terminal entry in projects.md override a dedicated IDE used by past tasks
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
    branch: matchedProject?.branch || readGitBranchSync(resolvedRepoPath),
  };
}

function decodeFileUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return null;
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return null;
  }
}

/**
 * Reads IDE opened folders keyed by EXACT lowercase app name so "Antigravity" and
 * "Antigravity IDE" never cross-contaminate each other's workspace lists.
 */
function resolveCodeWorkspaceFolderSync(filePath) {
  if (!filePath || !filePath.endsWith('.code-workspace')) return filePath;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const first = Array.isArray(parsed?.folders) ? parsed.folders[0]?.path : null;
    if (typeof first === 'string' && first.trim()) {
      return path.resolve(path.dirname(filePath), first.trim());
    }
  } catch {
    // fall back to workspace file's parent directory
  }
  return path.dirname(filePath);
}

export function getIdeOpenedFoldersByAppSync() {
  const map = new Map();
  const home = os.homedir();
  const candidates =
    process.platform === 'darwin'
      ? [
          { appKey: 'code', storagePath: path.join(home, 'Library/Application Support/Code/User/globalStorage/storage.json') },
          { appKey: 'code - insiders', storagePath: path.join(home, 'Library/Application Support/Code - Insiders/User/globalStorage/storage.json') },
          { appKey: 'antigravity', storagePath: path.join(home, 'Library/Application Support/Antigravity/User/globalStorage/storage.json') },
          { appKey: 'antigravity ide', storagePath: path.join(home, 'Library/Application Support/Antigravity IDE/User/globalStorage/storage.json') },
          { appKey: 'cursor', storagePath: path.join(home, 'Library/Application Support/Cursor/User/globalStorage/storage.json') },
          { appKey: 'windsurf', storagePath: path.join(home, 'Library/Application Support/Windsurf/User/globalStorage/storage.json') },
        ]
      : [
          { appKey: 'code', storagePath: path.join(home, '.config/Code/User/globalStorage/storage.json') },
          { appKey: 'cursor', storagePath: path.join(home, '.config/Cursor/User/globalStorage/storage.json') },
        ];

  for (const c of candidates) {
    try {
      const raw = fs.readFileSync(c.storagePath, 'utf8');
      const parsed = JSON.parse(raw);
      const ws = parsed?.windowsState;
      const uris = [];
      if (ws?.lastActiveWindow?.folder) uris.push(ws.lastActiveWindow.folder);
      if (ws?.lastActiveWindow?.workspaceIdentifier?.configURIPath) {
        uris.push(ws.lastActiveWindow.workspaceIdentifier.configURIPath);
      }
      for (const ow of ws?.openedWindows ?? []) {
        if (ow?.folder) uris.push(ow.folder);
        if (ow?.workspaceIdentifier?.configURIPath) uris.push(ow.workspaceIdentifier.configURIPath);
      }
      const folders = map.get(c.appKey) || [];
      for (const u of uris) {
        const decoded = decodeFileUri(u);
        const p = decoded ? resolveCodeWorkspaceFolderSync(decoded) : null;
        if (p && isMeaningfulProjectDir(p)) {
          const norm = normalizeRepoPath(p);
          if (!folders.includes(norm)) folders.push(norm);
        }
      }
      map.set(c.appKey, folders);
    } catch {
      // Storage file absent or unreadable
    }
  }
  return map;
}

export async function getProcessTreeCwdsForPid(pid) {
  const numPid = Number(pid);
  if (!Number.isFinite(numPid) || numPid <= 0) return [];
  try {
    const { stdout: psOut } = await execFileAsync('ps', ['-axo', 'pid=,ppid='], { timeout: 2500 });
    const childrenByParent = new Map();
    for (const line of psOut.split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) continue;
      const p = Number(parts[0]);
      const pp = Number(parts[1]);
      if (!Number.isFinite(p) || !Number.isFinite(pp)) continue;
      const arr = childrenByParent.get(pp) || [];
      arr.push(p);
      childrenByParent.set(pp, arr);
    }

    const allPids = [];
    const queue = [{ pid: numPid, depth: 0 }];
    const visited = new Set();
    while (queue.length > 0 && visited.size < 40) {
      const cur = queue.shift();
      if (visited.has(cur.pid)) continue;
      visited.add(cur.pid);
      allPids.push(cur.pid);
      if (cur.depth < 4) {
        for (const ch of childrenByParent.get(cur.pid) || []) {
          queue.push({ pid: ch, depth: cur.depth + 1 });
        }
      }
    }

    if (allPids.length === 0) return [];
    const { stdout: lsofOut } = await execFileAsync(
      'lsof',
      ['-a', '-d', 'cwd', '-Fn', '-p', allPids.slice(0, 120).join(',')],
      { timeout: 3000, maxBuffer: 2 * 1024 * 1024 },
    ).catch(() => ({ stdout: '' }));

    const dirs = [];
    for (const line of lsofOut.split('\n')) {
      if (!line.startsWith('n')) continue;
      const dir = line.slice(1).trim();
      if (dir && isMeaningfulProjectDir(dir)) {
        const root = findNearestProjectRootSync(dir) || normalizeRepoPath(dir);
        if (root && !dirs.includes(root)) dirs.push(root);
      }
    }
    return dirs;
  } catch {
    return [];
  }
}

export function matchTitleSegmentToPath(title, candidates) {
  if (!title || !Array.isArray(candidates) || candidates.length === 0) return null;
  const segments = String(title)
    .split(/\s+[—–-]\s+|\s*\|\s*|\s+\(\s*|\s*\)\s*/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);

  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const segLower = segments[i].toLowerCase().replace(/\s*\[.*\]$/, '').trim();
    const exact = new Set(candidates.filter(p => path.basename(p).toLowerCase() === segLower).map(normalizeRepoPath));
    if (exact.size > 1) return null;
    if (exact.size === 1) return [...exact][0];
  }
  return null;
}

/**
 * Resolves the real workspace folder open in a window without guessing across sibling windows
 * or across distinct apps (e.g. "Antigravity" vs "Antigravity IDE").
 */
export async function resolveWindowWorkspacePath(win, options = {}) {
  if (!win) {
    return { projectPath: null, source: 'none', branch: undefined, confident: false };
  }

  if (win.projectPath && String(win.projectPath).trim()) {
    const norm = normalizeRepoPath(win.projectPath);
    return {
      projectPath: norm,
      source: 'window_project_path',
      branch: win.gitBranch || readGitBranchSync(norm),
      confident: true,
    };
  }

  if (win.documentPath && String(win.documentPath).trim()) {
    // AXDocument can be a loose file (for example an image preview) outside
    // the workspace. Only accept a real directory or an enclosing project.
    let root = findNearestProjectRootSync(win.documentPath);
    if (!root) {
      try {
        if (fs.statSync(win.documentPath).isDirectory()) root = normalizeRepoPath(win.documentPath);
      } catch { /* An inaccessible document is not workspace evidence. */ }
    }
    if (root) {
      return {
        projectPath: root,
        source: 'ax_document',
        branch: readGitBranchSync(root),
        confident: true,
      };
    }
  }

  const allWindows = Array.isArray(options.windows) ? options.windows : [win];
  const samePidCount =
    Number(win.pid) > 0
      ? allWindows.filter((w) => Number(w.pid) === Number(win.pid)).length
      : 1;
  const sameAppCount = allWindows.filter(
    (w) => canonicalizeAppName(w.app) === canonicalizeAppName(win.app),
  ).length;

  const ideFoldersByApp = options.ideFoldersByApp || (options.skipDiskInspection ? new Map() : getIdeOpenedFoldersByAppSync());
  const appKey = canonicalizeAppName(win.app);
  const ideDirs = ideFoldersByApp.get(appKey) || [];

  const knownPaths = Array.isArray(options.knownProjects)
    ? options.knownProjects.map((p) => normalizeRepoPath(p.projectPath)).filter(Boolean)
    : [];
  const extraCandidates = Array.isArray(options.candidatePaths)
    ? options.candidatePaths.map((p) => normalizeRepoPath(p)).filter(Boolean)
    : [];

  const title = String(win.title || options.windowTitle || '').trim();

  // 1. Exact window-title segment match against exact-app IDE storage -> PID CWDs -> Known Projects
  const fromIdeTitle = matchTitleSegmentToPath(title, ideDirs);
  if (fromIdeTitle) {
    return { projectPath: fromIdeTitle, source: 'ide_storage_title', branch: readGitBranchSync(fromIdeTitle), confident: true };
  }
  let pidDirs = Array.isArray(options.pidCwds) ? options.pidCwds.map((p) => normalizeRepoPath(p)).filter(Boolean) : null;
  if (!pidDirs && !options.skipDiskInspection && Number(win.pid) > 0) {
    pidDirs = await getProcessTreeCwdsForPid(win.pid);
  }
  pidDirs = pidDirs || [];

  const fromPidTitle = matchTitleSegmentToPath(title, pidDirs);
  if (fromPidTitle) {
    return { projectPath: fromPidTitle, source: 'pid_cwd_title', branch: readGitBranchSync(fromPidTitle), confident: true };
  }
  const fromKnownTitle = matchTitleSegmentToPath(title, [...knownPaths, ...extraCandidates]);
  if (fromKnownTitle) {
    return { projectPath: fromKnownTitle, source: 'known_project_title', branch: readGitBranchSync(fromKnownTitle), confident: true };
  }

  // 2. Single-window PID / single-window IDE storage fallback (NEVER across multi-window siblings!)
  if (samePidCount <= 1 && pidDirs.length === 1) {
    return { projectPath: pidDirs[0], source: 'pid_cwd_single', branch: readGitBranchSync(pidDirs[0]), confident: true };
  }
  if (sameAppCount <= 1 && ideDirs.length === 1) {
    return { projectPath: ideDirs[0], source: 'ide_storage_single', branch: readGitBranchSync(ideDirs[0]), confident: true };
  }

  return { projectPath: null, source: 'unverified', branch: undefined, confident: false };
}

/**
 * Verifies that a target window matches the expected app and/or intended repo workspace folder.
 * Refuses by default on mismatch unless `allowProjectMismatch === true`.
 */
export async function verifyWindowMatchesRepo(win, expected = {}, options = {}) {
  const expectedRepo = expected.expectedRepo || expected.expectedProjectPath
    ? normalizeRepoPath(expected.expectedRepo || expected.expectedProjectPath)
    : '';
  const expectedApp = String(expected.expectedApp || '').trim();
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

  const ws = await resolveWindowWorkspacePath(win, options);
  const appOk = !expectedApp || appsMatch(expectedApp, win.app);
  const folderOk = !expectedRepo || (Boolean(ws.projectPath) && pathsMatchRepo(ws.projectPath, expectedRepo));

  if (appOk && folderOk) {
    return {
      ok: true,
      refused: false,
      expectedRepo: expectedRepo || undefined,
      expectedApp: expectedApp || undefined,
      actualApp: win.app,
      actualProjectPath: ws.projectPath,
      actualProjectSource: ws.source,
      actualBranch: ws.branch,
      detail: `Verified ${win.app}${ws.projectPath ? ` on ${ws.projectPath}` : ''}${ws.branch ? ` (branch ${ws.branch})` : ''}.`,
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
      actualProjectPath: ws.projectPath,
      actualProjectSource: ws.source,
      actualBranch: ws.branch,
      detail: `Override enabled: sending to ${win.app} (${ws.projectPath || 'unknown folder'}) despite mismatch with ${expectedApp || ''}${expectedRepo ? ` ${expectedRepo}` : ''}.`,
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
      actualProjectPath: ws.projectPath,
      actualProjectSource: ws.source,
      actualBranch: ws.branch,
      detail:
        `Refused to send: target window "${win.title || win.id}" is in "${win.app}"` +
        `${ws.projectPath ? ` (workspace: ${ws.projectPath})` : ''}, ` +
        `but the requested app is "${expectedApp}"` +
        `${expectedRepo ? ` (${expectedRepo})` : ''}. ` +
        `Open "${expectedApp}" on "${expectedRepo || 'the repo'}" first, or pass an explicit override to force sending anyway.`,
    };
  }

  if (!ws.projectPath) {
    return {
      ok: false,
      refused: true,
      reason: 'project_unverified',
      expectedRepo,
      expectedApp: expectedApp || undefined,
      actualApp: win.app,
      actualProjectPath: null,
      actualProjectSource: ws.source,
      actualBranch: ws.branch,
      detail:
        `Refused to send: could not verify the workspace folder open in "${win.app}" ("${win.title || win.id}") ` +
        `against intended repo "${expectedRepo}". Open "${expectedApp || win.app}" on "${expectedRepo}" or pass an explicit override.`,
    };
  }

  return {
    ok: false,
    refused: true,
    reason: 'wrong_folder',
    expectedRepo,
    expectedApp: expectedApp || undefined,
    actualApp: win.app,
    actualProjectPath: ws.projectPath,
    actualProjectSource: ws.source,
    actualBranch: ws.branch,
    detail:
      `Refused to send: window "${win.app}" ("${win.title || win.id}") is open on "${ws.projectPath}", ` +
      `which does not match intended repo "${expectedRepo}". ` +
      `Open "${expectedApp || win.app}" on "${expectedRepo}" first, or pass an explicit override.`,
  };
}

/**
 * Pre-handoff target resolver:
 * Resolves the intended repo and its remembered app from Known Projects + past tasks,
 * inspects every live window's real workspace folder, and returns either the verified
 * matching window or a clear refusal (`wrong_app` | `wrong_folder` | `no_window` | `ambiguous`).
 */
export async function resolveRepoHandoffTarget({
  repoQuery,
  explicitApp,
  windows = [],
  history,
  stewardHome,
  resolveWorkspace,
  skipDiskInspection = false,
} = {}) {
  const loadedHistory = history || loadRepoHistory({ stewardHome });
  const pref = resolveRepoPreference(repoQuery, loadedHistory);
  const expectedRepo = pref?.repoPath || (repoQuery && (repoQuery.startsWith('/') || repoQuery.startsWith('~')) ? normalizeRepoPath(repoQuery) : '');
  const expectedApp = String(explicitApp || pref?.preferredApp || '').trim() || undefined;
  const appSource = explicitApp ? 'explicit' : pref?.sources?.join('+') || undefined;

  if (!expectedRepo) {
    return {
      status: 'no_repo',
      expectedRepo: undefined,
      expectedApp,
      appSource,
      mismatchedWindows: [],
      recommendedAction: 'ask_user',
      detail: `Could not resolve repo "${repoQuery || ''}".`,
    };
  }

  const ideFoldersByApp = skipDiskInspection ? new Map() : getIdeOpenedFoldersByAppSync();
  const inspected = [];
  for (const w of windows) {
    const ws = resolveWorkspace
      ? await resolveWorkspace(w)
      : await resolveWindowWorkspacePath(w, {
          windows,
          knownProjects: loadedHistory.knownProjects,
          candidatePaths: [expectedRepo],
          ideFoldersByApp,
          skipDiskInspection,
        });
    inspected.push({
      win: w,
      projectPath: ws?.projectPath || null,
      source: ws?.source || 'unverified',
      branch: ws?.branch,
      appMatches: !expectedApp || appsMatch(expectedApp, w.app),
      folderMatches: Boolean(ws?.projectPath) && pathsMatchRepo(ws.projectPath, expectedRepo),
    });
  }

  // History can suggest what to launch, but cannot veto a verified live editor.
  const requested = explicitApp?.trim();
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
      actualProjectPath: m.projectPath,
      actualBranch: m.branch || pref?.branch,
      workspaceSource: m.source,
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

  const summarizeMismatch = (item) => ({
    id: item.win.id,
    app: item.win.app,
    title: item.win.title,
    projectPath: item.projectPath,
    branch: item.branch,
  });

  // Check if the right app IS open, just on the wrong (or unverified) folder
  const rightAppWindows = expectedApp ? inspected.filter((item) => item.appMatches) : [];
  if (rightAppWindows.length > 0) {
    const openApp = expectedApp ? { app: expectedApp, folder: expectedRepo } : undefined;
    const actualSummary = rightAppWindows
      .map((item) => `${item.win.app} (${item.projectPath || 'unknown folder'})`)
      .join(', ');
    return {
      status: 'wrong_folder',
      expectedRepo,
      expectedApp,
      appSource,
      actualProjectPath: rightAppWindows[0].projectPath,
      mismatchedWindows: rightAppWindows.map(summarizeMismatch),
      openApp,
      recommendedAction: openApp ? 'open_app' : 'ask_user',
      detail: `${expectedApp} is open on ${actualSummary}, not ${expectedRepo}.`,
    };
  }

  // Check if a WRONG app is open (either same family like plain "Antigravity" vs "Antigravity IDE",
  // or any other coding app open on this repo or another repo when expectedApp was known)
  if (expectedApp) {
    const wrongAppWindows = inspected.filter(
      (item) =>
        isSameAppFamily(expectedApp, item.win.app) ||
        item.folderMatches ||
        isDedicatedIdeApp(item.win.app),
    );
    if (wrongAppWindows.length > 0) {
      const actualSummary = wrongAppWindows
        .map((item) => `${item.win.app} (${item.projectPath || 'unknown folder'})`)
        .join(', ');
      return {
        status: 'wrong_app',
        expectedRepo,
        expectedApp,
        appSource,
        actualApp: wrongAppWindows[0].win.app,
        actualProjectPath: wrongAppWindows[0].projectPath,
        mismatchedWindows: wrongAppWindows.map(summarizeMismatch),
        openApp: { app: expectedApp, folder: expectedRepo },
        recommendedAction: 'open_app',
        detail: `No window of "${expectedApp}" (${appSource || 'history'}) is open for ${expectedRepo}. Found ${actualSummary}.`,
      };
    }
  } else {
    // No preferred app remembered yet, check if any coding app is open on another folder
    const otherIdeWindows = inspected.filter((item) => isDedicatedIdeApp(item.win.app));
    if (otherIdeWindows.length > 0) {
      const actualSummary = otherIdeWindows
        .map((item) => `${item.win.app} (${item.projectPath || 'unknown folder'})`)
        .join(', ');
      return {
        status: 'wrong_folder',
        expectedRepo,
        expectedApp: undefined,
        appSource: undefined,
        actualProjectPath: otherIdeWindows[0].projectPath,
        mismatchedWindows: otherIdeWindows.map(summarizeMismatch),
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
