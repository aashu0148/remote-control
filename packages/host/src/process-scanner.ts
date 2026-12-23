import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ActiveProcessInfo } from '@steward/shared';

const execFileAsync = promisify(execFile);

export interface ProcessScanSnapshot {
  capturedAt: number;
  byProjectPath: Map<string, ActiveProcessInfo[]>;
  standaloneAgents: ActiveProcessInfo[];
  allActive: ActiveProcessInfo[];
}

const AGENT_CMD_RE =
  /(?:^|\/)(?:claude|codex|agy|aider|goose|opencode)\b|\b(?:claude-code|@anthropic-ai\/claude-code|@openai\/codex)\b/i;
const TEST_RUNNER_CMD_RE =
  /\b(?:vitest|jest|pytest|mocha|phpunit|rspec|gate\.sh|godot_run\.sh|godot\b.*--script|cargo\s+test|go\s+test|npm\s+(?:run\s+)?test|pnpm\s+test|yarn\s+test|swift\s+test)\b/i;
const BUILD_CMD_RE =
  /\b(?:tsc\b|esbuild|webpack|rollup|vite\s+build|cargo\s+build|swift\s+build|xcodebuild|gradle|mvn\s+|make\b|ninja\b)\b/i;
const DEV_SERVER_CMD_RE =
  /\b(?:vite\b(?!\s+build)|next\s+dev|nuxt\s+dev|tsx\s+watch|nodemon|uvicorn|flask\s+run|rails\s+server)\b/i;

const IGNORE_CMD_RE =
  /\b(?:steward-host|steward-watchdog|steward-stt|steward-sleep-guard|Steward(?:\s+Dev)?\.app|claude\s+auth\s+status|--append-system-prompt\s+You\s+are\s+Steward)\b/i;

function classifyCommand(cmd: string): ActiveProcessInfo['kind'] | null {
  if (!cmd || IGNORE_CMD_RE.test(cmd)) return null;
  if (TEST_RUNNER_CMD_RE.test(cmd)) return 'test_runner';
  if (AGENT_CMD_RE.test(cmd)) return 'agent';
  if (BUILD_CMD_RE.test(cmd)) return 'build';
  if (DEV_SERVER_CMD_RE.test(cmd)) return 'dev_server';
  return null;
}

function summarizeProcessName(cmd: string, kind: ActiveProcessInfo['kind']): string {
  const lower = cmd.toLowerCase();
  if (lower.includes('godot')) {
    const scriptM = cmd.match(/--script\s+(?:res:\/\/)?([^\s]+)/);
    return scriptM ? `godot(${path.basename(scriptM[1])})` : 'godot';
  }
  if (lower.includes('gate.sh')) return 'gate.sh';
  if (lower.includes('vitest')) return 'vitest';
  if (lower.includes('jest')) return 'jest';
  if (lower.includes('pytest')) return 'pytest';
  if (/\bagy\b/.test(lower)) return 'agy';
  if (/\bclaude\b/.test(lower)) return 'claude-cli';
  if (/\bcodex\b/.test(lower)) return 'codex-cli';
  const first = cmd.trim().split(/\s+/)[0] || kind;
  return path.basename(first).slice(0, 32);
}

function extractPathHintFromCommand(cmd: string, knownRepos: string[]): string | undefined {
  // Check explicit --add-dir= or absolute path tokens against known repos first
  const addDir = cmd.match(/--add-dir=(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const explicit = addDir?.[1] || addDir?.[2] || addDir?.[3];
  if (explicit) {
    const resolved = path.resolve(explicit);
    const matched = knownRepos.find((r) => resolved === r || resolved.startsWith(r + path.sep));
    if (matched) return matched;
    return resolved;
  }

  for (const repo of knownRepos) {
    if (cmd.includes(repo)) return repo;
  }
  return undefined;
}

/**
 * Lightweight background process & CLI coding-agent scanner (5s TTL).
 * Surfaces active test runners (godot/vitest/pytest/gate.sh), builds, and headless CLI coding agents
 * mapped to their git repos so Steward never calls an actively testing repo "idle".
 */
export class ActiveProcessScanner {
  private cache: ProcessScanSnapshot | null = null;
  private readonly ttlMs: number;
  private readonly ownPids = new Set<number>();

  constructor(ttlMs = 5_000) {
    this.ttlMs = ttlMs;
    this.ownPids.add(process.pid);
  }

  public registerOwnedPid(pid?: number): void {
    if (typeof pid === 'number' && pid > 0) this.ownPids.add(pid);
  }

  public unregisterOwnedPid(pid?: number): void {
    if (typeof pid === 'number' && pid > 0) this.ownPids.delete(pid);
  }

  public getCached(): ProcessScanSnapshot | null {
    return this.cache;
  }

  public async scan(knownRepos: string[] = [], force = false): Promise<ProcessScanSnapshot> {
    const now = Date.now();
    if (!force && this.cache && now - this.cache.capturedAt < this.ttlMs) {
      return this.cache;
    }

    const normalizedRepos = Array.from(new Set(knownRepos.map((r) => path.resolve(r)))).sort(
      (a, b) => b.length - a.length,
    );
    const byProjectPath = new Map<string, ActiveProcessInfo[]>();
    const allActive: ActiveProcessInfo[] = [];

    try {
      const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,pcpu=,etime=,command='], {
        timeout: 2500,
        maxBuffer: 2 * 1024 * 1024,
      });

      const candidates: Array<{
        pid: number;
        ppid: number;
        cpuPercent: number;
        elapsed: string;
        command: string;
        kind: ActiveProcessInfo['kind'];
        projectPath?: string;
      }> = [];

      for (const rawLine of stdout.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        const m = line.match(/^(\d+)\s+(\d+)\s+([0-9.]+)\s+([^\s]+)\s+([\s\S]+)$/);
        if (!m) continue;
        const pid = Number(m[1]);
        const ppid = Number(m[2]);
        const cpuPercent = Number(m[3]);
        const elapsed = m[4];
        const command = m[5].trim();
        if (!Number.isFinite(pid) || this.ownPids.has(pid) || this.ownPids.has(ppid)) continue;

        const kind = classifyCommand(command);
        if (!kind) continue;

        // Skip idle agy hubs or long-lived shells unless actively using CPU or matched to a repo
        const projectPath = extractPathHintFromCommand(command, normalizedRepos);
        candidates.push({ pid, ppid, cpuPercent, elapsed, command, kind, projectPath });
      }

      // Resolve CWDs via a single batched lsof call for candidates without a command-line path hint
      const needCwdPids = candidates
        .filter((c) => !c.projectPath)
        .slice(0, 30)
        .map((c) => c.pid);
      const cwdByPid = new Map<number, string>();
      if (needCwdPids.length > 0) {
        const { stdout: lsofOut } = await execFileAsync(
          'lsof',
          ['-a', '-d', 'cwd', '-Fn', '-p', needCwdPids.join(',')],
          { timeout: 2500, maxBuffer: 1024 * 1024 },
        ).catch(() => ({ stdout: '' }));
        let curPid: number | null = null;
        const home = os.homedir();
        for (const l of lsofOut.split('\n')) {
          if (l.startsWith('p')) {
            curPid = Number(l.slice(1));
          } else if (l.startsWith('n') && curPid !== null) {
            const dir = l.slice(1).trim();
            if (dir && dir !== '/' && dir !== home) {
              const resolved = path.resolve(dir);
              const matched = normalizedRepos.find((r) => resolved === r || resolved.startsWith(r + path.sep));
              cwdByPid.set(curPid, matched ?? resolved);
            }
          }
        }
      }

      for (const c of candidates) {
        const proj = c.projectPath ?? cwdByPid.get(c.pid);
        const info: ActiveProcessInfo = {
          pid: c.pid,
          name: summarizeProcessName(c.command, c.kind),
          command: c.command.slice(0, 180),
          projectPath: proj,
          cpuPercent: Number.isFinite(c.cpuPercent) ? Math.round(c.cpuPercent * 10) / 10 : undefined,
          elapsed: c.elapsed,
          kind: c.kind,
        };
        allActive.push(info);
        if (proj) {
          const key = path.resolve(proj);
          const list = byProjectPath.get(key) ?? [];
          if (!list.some((x) => x.pid === info.pid)) {
            list.push(info);
            byProjectPath.set(key, list);
          }
        }
      }
    } catch {
      // ps/lsof unavailable in minimal test environments
    }

    // Deduplicate wrapper shells when child test runner is already listed in the same repo
    for (const [proj, list] of byProjectPath.entries()) {
      list.sort((a, b) => (b.cpuPercent ?? 0) - (a.cpuPercent ?? 0));
      byProjectPath.set(proj, list.slice(0, 6));
    }

    const standaloneAgents = allActive.filter((p) => p.kind === 'agent' || (p.kind === 'test_runner' && (p.cpuPercent ?? 0) >= 1));
    const snap: ProcessScanSnapshot = {
      capturedAt: now,
      byProjectPath,
      standaloneAgents: standaloneAgents.slice(0, 12),
      allActive: allActive.slice(0, 24),
    };
    this.cache = snap;
    return snap;
  }

  public async hasRecentCliTranscript(projectPath: string, excludeSessionIds: Set<string>): Promise<boolean> {
    try {
      const encoded = path.resolve(projectPath).replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase();
      const projectsDir = path.join(os.homedir(), '.claude', 'projects');
      const dirs = await fs.readdir(projectsDir, { withFileTypes: true }).catch(() => []);
      for (const d of dirs) {
        if (!d.isDirectory() || d.name.toLowerCase() !== encoded) continue;
        const sub = path.join(projectsDir, d.name);
        const files = await fs.readdir(sub).catch(() => []);
        for (const f of files) {
          if (!f.endsWith('.jsonl')) continue;
          const sid = f.slice(0, -6);
          if (excludeSessionIds.has(sid)) continue;
          const st = await fs.stat(path.join(sub, f)).catch(() => null);
          if (st && Date.now() - st.mtimeMs < 60_000) return true;
        }
      }
    } catch {
      // ignore
    }
    return false;
  }
}
