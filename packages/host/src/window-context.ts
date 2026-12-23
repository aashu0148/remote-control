import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome, type WindowEntry } from '@steward/shared';

const execFileAsync = promisify(execFile);

export interface ProjectSummary {
  projectPath: string;
  projectName: string;
  gitBranch?: string;
  gitDirtyCount?: number;
  rootEntries: string[];
}

interface CachedEntry<T> {
  value: T;
  expiresAt: number;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.DS_Store',
]);

function decodeFileUri(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return null;
  }
}

function isMeaningfulProjectDir(dir: string, allowedRoots: string[] = []): boolean {
  const home = os.homedir();
  const normalized = path.resolve(dir);
  if (normalized === '/' || normalized === home) return false;
  // Always allow paths explicitly inside configured projectRoots (including temp test roots)
  for (const root of allowedRoots) {
    const resolvedRoot = path.resolve(expandHome(root));
    if (normalized === resolvedRoot || normalized.startsWith(resolvedRoot + path.sep)) {
      return true;
    }
    try {
      const realRoot = path.resolve(resolvedRoot.replace(/^\/var\//, '/private/var/'));
      if (normalized === realRoot || normalized.startsWith(realRoot + path.sep)) {
        return true;
      }
    } catch {
      // ignore
    }
  }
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
  // Never treat macOS TCC library/system folders as coding projects
  if (normalized.startsWith(path.join(home, 'Library'))) return false;
  return true;
}

/**
 * Reads current git branch directly from `.git/HEAD` (including git worktree `.git` pointer files)
 * without spawning a subprocess (<0.2ms).
 */
export async function readGitBranchFast(projectPath: string): Promise<string | undefined> {
  try {
    const dotGit = path.join(projectPath, '.git');
    const st = await fs.stat(dotGit);
    let headPath = path.join(dotGit, 'HEAD');
    if (st.isFile()) {
      const pointer = (await fs.readFile(dotGit, 'utf8')).trim();
      const m = pointer.match(/^gitdir:\s*(.+)$/i);
      if (m) {
        const resolved = path.isAbsolute(m[1].trim())
          ? m[1].trim()
          : path.resolve(projectPath, m[1].trim());
        headPath = path.join(resolved, 'HEAD');
      }
    }
    const head = (await fs.readFile(headPath, 'utf8')).trim();
    const refMatch = head.match(/^ref:\s*refs\/heads\/(.+)$/);
    if (refMatch) return refMatch[1].trim();
    if (/^[0-9a-f]{7,40}$/i.test(head)) return `detached@${head.slice(0, 7)}`;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Lists top-level folders and key files at a project's root so Steward immediately understands
 * monorepo/frontend/backend layout without running shell commands.
 */
export async function readRootEntriesFast(projectPath: string, limit = 18): Promise<string[]> {
  try {
    const entries = await fs.readdir(projectPath, { withFileTypes: true });
    const dirs: string[] = [];
    const files: string[] = [];
    for (const ent of entries) {
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      if (ent.isDirectory()) {
        dirs.push(`${ent.name}/`);
      } else if (ent.isFile()) {
        files.push(ent.name);
      }
    }
    dirs.sort((a, b) => a.localeCompare(b));
    files.sort((a, b) => a.localeCompare(b));
    return [...dirs, ...files].slice(0, limit);
  } catch {
    return [];
  }
}

export async function readGitDirtyCountFast(projectPath: string): Promise<number | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', projectPath, 'status', '--porcelain'], {
      timeout: 650,
      maxBuffer: 512 * 1024,
    });
    const lines = stdout.split('\n').filter((l) => l.trim().length > 0);
    return lines.length;
  } catch {
    return undefined;
  }
}

async function resolveCodeWorkspaceFolder(filePath: string): Promise<string> {
  if (!filePath.endsWith('.code-workspace')) return filePath;
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as { folders?: Array<{ path?: string }> };
    const first = parsed.folders?.[0]?.path;
    if (typeof first === 'string' && first.trim()) {
      return path.resolve(path.dirname(filePath), first.trim());
    }
  } catch {
    // fall back to workspace file's directory
  }
  return path.dirname(filePath);
}

const GENERIC_SUBSTRING_STOPWORDS = new Set([
  'app', 'api', 'web', 'log', 'doc', 'docs', 'bot', 'dev', 'cli', 'test', 'tests',
  'code', 'chat', 'src', 'lib', 'bin', 'run', 'new', 'main', 'home', 'work', 'data',
]);

const DEV_PREVIEW_NON_AGENT_RE = /\b(?:godot|blender|xcode|simulator|unity|unreal|electron|figma)\b/i;

export async function findNearestProjectRoot(candidatePath: string, allowedRoots: string[] = []): Promise<string | null> {
  let cur = path.resolve(candidatePath);
  let directory = false;
  try {
    const st = await fs.stat(cur);
    directory = st.isDirectory();
    if (st.isFile()) cur = path.dirname(cur);
  } catch {
    return null;
  }

  const home = os.homedir();
  let firstNonGitRoot: string | null = null;
  for (let depth = 0; depth < 8; depth++) {
    if (!isMeaningfulProjectDir(cur, allowedRoots)) break;
    // Prefer enclosing .git root over inner monorepo package.json/Cargo.toml manifests
    try {
      await fs.access(path.join(cur, '.git'));
      return cur;
    } catch {
      // keep walking upward for .git
    }
    if (!firstNonGitRoot) {
      for (const marker of ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod']) {
        try {
          await fs.access(path.join(cur, marker));
          firstNonGitRoot = cur;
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
  return directory && isMeaningfulProjectDir(candidatePath, allowedRoots) ? path.resolve(candidatePath) : null;
}

/**
 * Enriches open windows (across all macOS Spaces / Linux desktops) with their exact
 * project root path, current git branch, root-level folders/files, and active workspaces.
 */
export class WindowContextEnricher {
  private readonly getProjectRoots: () => string[];
  private repoIndexCache: CachedEntry<string[]> | null = null;
  private ideStorageCache: CachedEntry<Map<string, string[]>> | null = null;
  private procCwdCache: { key: string; value: Map<number, string[]>; expiresAt: number } | null = null;
  private tmuxCwdsCache: CachedEntry<string[]> | null = null;
  private readonly projectSummaryCache = new Map<string, CachedEntry<ProjectSummary>>();

  constructor(getProjectRoots: () => string[]) {
    this.getProjectRoots = getProjectRoots;
  }

  public async getDiscoveredRepos(force = false): Promise<string[]> {
    const now = Date.now();
    if (!force && this.repoIndexCache && this.repoIndexCache.expiresAt > now) {
      return this.repoIndexCache.value;
    }

    const found: string[] = [];
    const seen = new Set<string>();
    const maxRepos = 100;

    const hasMarker = async (dir: string): Promise<boolean> => {
      for (const m of ['.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod']) {
        try {
          await fs.access(path.join(dir, m));
          return true;
        } catch {
          // continue
        }
      }
      return false;
    };

    const scan = async (dir: string, depth: number, maxDepth: number): Promise<void> => {
      if (depth > maxDepth || found.length >= maxRepos) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (found.length >= maxRepos) break;
        if (!ent.isDirectory() || ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (seen.has(full)) continue;
        if (await hasMarker(full)) {
          seen.add(full);
          found.push(full);
          continue;
        }
        if (depth < maxDepth) {
          await scan(full, depth + 1, maxDepth);
        }
      }
    };

    const roots = [...this.getProjectRoots(), '~/conductor/workspaces', '~/.conductor/workspaces'];
    for (const rawRoot of roots) {
      const expanded = expandHome(rawRoot);
      const isConductor = expanded.includes('conductor');
      await scan(expanded, 0, isConductor ? 3 : 2);
    }

    this.repoIndexCache = { value: found, expiresAt: now + 30_000 };
    return found;
  }

  private async getIdeOpenedFolders(): Promise<Map<string, string[]>> {
    const now = Date.now();
    if (this.ideStorageCache && this.ideStorageCache.expiresAt > now) {
      return this.ideStorageCache.value;
    }

    const map = new Map<string, string[]>();
    const home = os.homedir();
    // Key by EXACT lowercase app name so distinct apps (e.g. "Antigravity" vs "Antigravity IDE",
    // "Code" vs "Code - Insiders") never cross-contaminate each other's workspace lists.
    const candidates: Array<{ appKey: string; storagePath: string }> =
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
        const raw = await fs.readFile(c.storagePath, 'utf8');
        const parsed = JSON.parse(raw) as {
          windowsState?: {
            lastActiveWindow?: { folder?: string; workspaceIdentifier?: { configURIPath?: string } };
            openedWindows?: Array<{ folder?: string; workspaceIdentifier?: { configURIPath?: string } }>;
          };
        };
        const uris: string[] = [];
        const ws = parsed.windowsState;
        if (ws?.lastActiveWindow?.folder) uris.push(ws.lastActiveWindow.folder);
        if (ws?.lastActiveWindow?.workspaceIdentifier?.configURIPath) {
          uris.push(ws.lastActiveWindow.workspaceIdentifier.configURIPath);
        }
        for (const ow of ws?.openedWindows ?? []) {
          if (ow.folder) uris.push(ow.folder);
          if (ow.workspaceIdentifier?.configURIPath) uris.push(ow.workspaceIdentifier.configURIPath);
        }
        const folders = map.get(c.appKey) ?? [];
        const allowedRoots = this.getProjectRoots();
        for (const u of uris) {
          const decoded = decodeFileUri(u);
          const p = decoded ? await resolveCodeWorkspaceFolder(decoded) : null;
          if (p && isMeaningfulProjectDir(p, allowedRoots) && !folders.includes(p)) {
            folders.push(p);
          }
        }
        map.set(c.appKey, folders);
      } catch {
        // Storage file absent or unreadable
      }
    }

    this.ideStorageCache = { value: map, expiresAt: now + 15_000 };
    return map;
  }

  private async getTmuxPaneCwds(): Promise<string[]> {
    const now = Date.now();
    if (this.tmuxCwdsCache && this.tmuxCwdsCache.expiresAt > now) {
      return this.tmuxCwdsCache.value;
    }
    const allowedRoots = this.getProjectRoots();
    const cwds: string[] = [];
    try {
      const { stdout } = await execFileAsync('tmux', ['list-panes', '-a', '-F', '#{pane_current_path}'], {
        timeout: 1200,
      });
      for (const line of stdout.split('\n')) {
        const dir = line.trim();
        if (dir && isMeaningfulProjectDir(dir, allowedRoots) && !cwds.includes(dir)) {
          cwds.push(dir);
        }
      }
    } catch {
      // tmux not installed or no running server
    }
    this.tmuxCwdsCache = { value: cwds, expiresAt: now + 15_000 };
    return cwds;
  }

  /**
   * Inspects child process working directories for open IDE / Conductor / Terminal PIDs.
   * Partitions lsof PID budgets per root PID (so Electron IDEs never starve Terminal PIDs)
   * and keys the 15s cache by the sorted set of root PIDs.
   */
  private async getProcessTreeCwds(rootPids: number[], terminalPids = new Set<number>()): Promise<Map<number, string[]>> {
    const sortedKey = [...rootPids].sort((a, b) => a - b).join(',');
    const now = Date.now();
    if (this.procCwdCache && this.procCwdCache.key === sortedKey && this.procCwdCache.expiresAt > now) {
      return this.procCwdCache.value;
    }

    const result = new Map<number, string[]>();
    if (rootPids.length === 0) return result;
    const allowedRoots = this.getProjectRoots();

    try {
      const { stdout: psOut } = await execFileAsync('ps', ['-axo', 'pid=,ppid='], { timeout: 2500 });
      const childrenByParent = new Map<number, number[]>();
      for (const line of psOut.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 2) continue;
        const pid = Number(parts[0]);
        const ppid = Number(parts[1]);
        if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
        const arr = childrenByParent.get(ppid) ?? [];
        arr.push(pid);
        childrenByParent.set(ppid, arr);
      }

      // Prioritize terminal PIDs first and cap per-root PID budget fairly so 1 Electron IDE cannot starve terminals
      const orderedRoots = [...rootPids].sort((a, b) => {
        const at = terminalPids.has(a) ? 0 : 1;
        const bt = terminalPids.has(b) ? 0 : 1;
        return at - bt || a - b;
      });
      const perRootCap = Math.max(12, Math.min(30, Math.floor(180 / Math.max(1, orderedRoots.length))));
      const pidToRoot = new Map<number, number>();
      const allPids: number[] = [];
      for (const root of orderedRoots) {
        const queue: Array<{ pid: number; depth: number }> = [{ pid: root, depth: 0 }];
        const visited = new Set<number>();
        while (queue.length > 0 && visited.size < perRootCap) {
          const cur = queue.shift()!;
          if (visited.has(cur.pid)) continue;
          visited.add(cur.pid);
          pidToRoot.set(cur.pid, root);
          allPids.push(cur.pid);
          if (cur.depth < 4) {
            for (const ch of childrenByParent.get(cur.pid) ?? []) {
              queue.push({ pid: ch, depth: cur.depth + 1 });
            }
          }
        }
      }

      if (allPids.length > 0) {
        const { stdout: lsofOut } = await execFileAsync(
          'lsof',
          ['-a', '-d', 'cwd', '-Fn', '-p', allPids.slice(0, 180).join(',')],
          { timeout: 3000, maxBuffer: 2 * 1024 * 1024 },
        ).catch(() => ({ stdout: '' }));

        let curPid: number | null = null;
        for (const line of lsofOut.split('\n')) {
          if (line.startsWith('p')) {
            curPid = Number(line.slice(1));
          } else if (line.startsWith('n') && curPid !== null) {
            const dir = line.slice(1).trim();
            const root = pidToRoot.get(curPid);
            if (root !== undefined && dir && isMeaningfulProjectDir(dir, allowedRoots)) {
              const list = result.get(root) ?? [];
              if (!list.includes(dir)) {
                list.push(dir);
                result.set(root, list);
              }
            }
          }
        }
      }
    } catch {
      // lsof/ps unavailable in restricted environments
    }

    this.procCwdCache = { key: sortedKey, value: result, expiresAt: now + 15_000 };
    return result;
  }

  public async getProjectSummary(projectPath: string): Promise<ProjectSummary> {
    const resolved = path.resolve(projectPath);
    const now = Date.now();
    const cached = this.projectSummaryCache.get(resolved);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }

    const [gitBranch, rootEntries] = await Promise.all([
      readGitBranchFast(resolved),
      readRootEntriesFast(resolved, 18),
    ]);
    const gitDirtyCount = gitBranch ? await readGitDirtyCountFast(resolved) : undefined;
    const summary: ProjectSummary = {
      projectPath: resolved,
      projectName: path.basename(resolved) || resolved,
      gitBranch,
      gitDirtyCount,
      rootEntries,
    };
    this.projectSummaryCache.set(resolved, { value: summary, expiresAt: now + 15_000 });
    // Evict stale entries if cache grows large
    if (this.projectSummaryCache.size > 120) {
      for (const [k, v] of this.projectSummaryCache.entries()) {
        if (v.expiresAt <= now) this.projectSummaryCache.delete(k);
      }
    }
    return summary;
  }

  private matchTitleExactSegment(title: string, candidates: string[]): string | null {
    if (!title || candidates.length === 0) return null;
    const segments = title
      .split(/\s+[—–-]\s+|\s*\|\s*|\s+\(\s*|\s*\)\s*/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2);

    // Exact basename match against any title segment (prefer rightmost workspace segment in VS Code / Antigravity)
    for (let i = segments.length - 1; i >= 0; i--) {
      const segLower = segments[i].toLowerCase().replace(/\s*\[.*\]$/, '').trim();
      const exact = candidates.filter(p => path.basename(p).toLowerCase() === segLower);
      if (exact.length > 1) return null;
      if (exact.length === 1) return exact[0];
    }
    return null;
  }

  private matchTitleSubstring(title: string, candidates: string[]): string | null {
    if (!title || candidates.length === 0) return null;
    const titleLower = title.toLowerCase();
    // Word-boundary containment in title (longest repo basename wins; skip generic short names like "app"/"api"/"log"/"code")
    const sorted = [...candidates].sort((a, b) => path.basename(b).length - path.basename(a).length);
    for (const p of sorted) {
      const base = path.basename(p).toLowerCase();
      if (base.length < 4 || GENERIC_SUBSTRING_STOPWORDS.has(base)) continue;
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const boundaryRe = new RegExp(`(?:^|[\\s\\-—–|/:()\\[\\]])${escaped}(?:$|[\\s\\-—–|/:()\\[\\]])`, 'i');
      if (boundaryRe.test(titleLower)) {
        if (candidates.some(other => other !== p && path.basename(other).toLowerCase() === base)) return null;
        return p;
      }
    }
    return null;
  }

  private matchTitleToFolder(title: string, candidates: string[]): string | null {
    return this.matchTitleExactSegment(title, candidates) ?? this.matchTitleSubstring(title, candidates);
  }

  public async enrichWindows(windows: WindowEntry[]): Promise<WindowEntry[]> {
    const isEnrichableWindow = (w: WindowEntry): boolean =>
      w.isAgentApp || Boolean(w.documentPath) || DEV_PREVIEW_NON_AGENT_RE.test(w.app);

    const terminalPids = new Set(
      windows.filter((w) => w.agentKind === 'terminal' && w.pid > 0).map((w) => w.pid),
    );
    const targetPids = Array.from(
      new Set(windows.filter((w) => isEnrichableWindow(w) && w.pid > 0).map((w) => w.pid)),
    );
    const pidWindowCount = new Map<number, number>();
    for (const w of windows) {
      if (w.pid > 0) {
        pidWindowCount.set(w.pid, (pidWindowCount.get(w.pid) ?? 0) + 1);
      }
    }

    const [repos, ideFolders, procCwds, tmuxCwds] = await Promise.all([
      this.getDiscoveredRepos(),
      this.getIdeOpenedFolders(),
      this.getProcessTreeCwds(targetPids, terminalPids),
      terminalPids.size > 0 ? this.getTmuxPaneCwds() : Promise.resolve([]),
    ]);

    const getIdeDirsForWindow = (win: WindowEntry): string[] => {
      const exactApp = win.app.trim().toLowerCase();
      if (ideFolders.has(exactApp)) return ideFolders.get(exactApp) ?? [];
      if (exactApp === 'visual studio code') return ideFolders.get('code') ?? [];
      if (exactApp === 'visual studio code - insiders') return ideFolders.get('code - insiders') ?? [];
      return [];
    };

    // Pass 1: strictly per-window resolution via AXDocument or window title matching
    const allowedRoots = this.getProjectRoots();
    const pass1Roots = await Promise.all(
      windows.map(async (win): Promise<string | null> => {
        if (!isEnrichableWindow(win)) return null;
        const basePidDirs = procCwds.get(win.pid) ?? [];
        const pidDirs = win.agentKind === 'terminal' && tmuxCwds.length > 0
          ? Array.from(new Set([...basePidDirs, ...tmuxCwds]))
          : basePidDirs;
        const ideDirs = getIdeDirsForWindow(win);
        const allCandidates = Array.from(new Set([...ideDirs, ...pidDirs, ...repos]));

        if (win.documentPath) {
          const fromDoc = await findNearestProjectRoot(win.documentPath, allowedRoots);
          if (fromDoc) return fromDoc;
        }
        return (
          this.matchTitleExactSegment(win.title, ideDirs) ??
          this.matchTitleExactSegment(win.title, pidDirs) ??
          this.matchTitleExactSegment(win.title, allCandidates) ??
          this.matchTitleSubstring(win.title, ideDirs) ??
          this.matchTitleSubstring(win.title, pidDirs) ??
          this.matchTitleSubstring(win.title, allCandidates)
        );
      }),
    );

    const claimedRootsByPid = new Map<number, Set<string>>();
    windows.forEach((win, i) => {
      const root = pass1Roots[i];
      if (root && win.pid > 0) {
        const set = claimedRootsByPid.get(win.pid) ?? new Set<string>();
        set.add(path.resolve(root));
        claimedRootsByPid.set(win.pid, set);
      }
    });

    return Promise.all(
      windows.map(async (win, idx): Promise<WindowEntry> => {
        if (!isEnrichableWindow(win)) {
          return win;
        }

        const basePidDirs = procCwds.get(win.pid) ?? [];
        const pidDirs = win.agentKind === 'terminal' && tmuxCwds.length > 0
          ? Array.from(new Set([...basePidDirs, ...tmuxCwds]))
          : basePidDirs;
        const ideDirs = getIdeDirsForWindow(win);
        const isMultiWindowPid = win.pid > 0 && (pidWindowCount.get(win.pid) ?? 0) > 1;

        let resolvedRoot: string | null = pass1Roots[idx];

        // Pass 2: PID-level fallback ONLY for single-window processes (e.g. Conductor, single Terminal, Godot preview).
        // For multi-window PIDs (e.g. VS Code with 2 windows), never blindly copy pidDirs[0] from a sibling window!
        if (!resolvedRoot && !isMultiWindowPid) {
          if (pidDirs.length === 1) {
            resolvedRoot = await findNearestProjectRoot(pidDirs[0], allowedRoots);
          } else if (pidDirs.length > 1) {
            // Multiple tabs/CWDs inside one terminal: only bind if all CWDs share one project root
            const distinctRoots = new Set<string>();
            for (const d of pidDirs.slice(0, 6)) {
              const r = await findNearestProjectRoot(d, allowedRoots);
              if (r) distinctRoots.add(r);
            }
            if (distinctRoots.size === 1) {
              resolvedRoot = Array.from(distinctRoots)[0];
            } else if (win.agentKind !== 'terminal') {
              resolvedRoot = await findNearestProjectRoot(pidDirs[0], allowedRoots);
            }
          }
          if (!resolvedRoot && ideDirs.length === 1) {
            resolvedRoot = await findNearestProjectRoot(ideDirs[0], allowedRoots);
          }
        } else if (!resolvedRoot && isMultiWindowPid && pidDirs.length > 0) {
          // Only if a single unclaimed PID cwd remains after subtracting sibling windows' matched roots
          const claimed = claimedRootsByPid.get(win.pid) ?? new Set<string>();
          const unclaimedRoots: string[] = [];
          for (const d of pidDirs) {
            const candidate = await findNearestProjectRoot(d, allowedRoots);
            if (candidate && !claimed.has(path.resolve(candidate)) && !unclaimedRoots.includes(candidate)) {
              unclaimedRoots.push(candidate);
            }
          }
          const unresolvedSiblings = windows.filter((w, i) => w.pid === win.pid && pass1Roots[i] === null).length;
          if (unclaimedRoots.length === 1 && unresolvedSiblings === 1) {
            resolvedRoot = unclaimedRoots[0];
          }
        }

        const workspaceSet = new Set<string>();
        if (resolvedRoot) workspaceSet.add(resolvedRoot);
        if (win.agentKind === 'conductor') {
          for (const d of pidDirs) {
            const root = await findNearestProjectRoot(d, allowedRoots);
            if (root) workspaceSet.add(root);
          }
          for (const r of repos) {
            if (r.includes('conductor')) workspaceSet.add(r);
          }
        }

        let summary: ProjectSummary | null = null;
        if (resolvedRoot) {
          summary = await this.getProjectSummary(resolvedRoot);
        }

        return {
          ...win,
          projectPath: summary?.projectPath ?? win.projectPath,
          projectName: summary?.projectName ?? win.projectName,
          gitBranch: summary?.gitBranch ?? win.gitBranch,
          gitDirtyCount: summary?.gitDirtyCount ?? win.gitDirtyCount,
          rootEntries: summary && summary.rootEntries.length > 0 ? summary.rootEntries : win.rootEntries,
          activeWorkspaces: workspaceSet.size > 1 ? Array.from(workspaceSet).slice(0, 8) : win.activeWorkspaces,
        };
      }),
    );
  }
}
