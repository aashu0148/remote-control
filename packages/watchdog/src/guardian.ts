import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import type { GuardianLevel, HostHealth, ProcessMemInfo, StewardConfig } from '@steward/shared';
import { toHostHealth, type RawSystemSample } from './sampler.js';

const execFileAsync = promisify(execFile);

export type GuardianActionEvent = {
  level: GuardianLevel;
  action: 'watch_noted' | 'warn_agent_session' | 'act_stopped_nonessential' | 'protect_killed_process' | 'restarted_process';
  processName?: string;
  pid?: number;
  memoryFreedMb?: number;
  reason: string;
  timestamp: string;
  health: HostHealth;
};

export interface StoppedProcessRecord {
  name: string;
  command: string;
  cwd?: string;
  stoppedAt: number;
  rssMb: number;
  category: ProcessMemInfo['category'];
}

export interface ProcessController {
  getCwd?(pid: number): Promise<string | undefined>;
  terminate(pid: number, force?: boolean): Promise<boolean>;
  restart(command: string, cwd?: string): Promise<boolean>;
}

export const defaultProcessController: ProcessController = {
  async getCwd(pid: number): Promise<string | undefined> {
    if (process.platform === 'linux') {
      try {
        return await fs.readlink(`/proc/${pid}/cwd`);
      } catch {
        return undefined;
      }
    }
    try {
      const { stdout } = await execFileAsync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: 1500 });
      const line = stdout.split('\n').find((l) => l.startsWith('n/'));
      return line ? line.slice(1).trim() : undefined;
    } catch {
      return undefined;
    }
  },
  async terminate(pid: number, force = false): Promise<boolean> {
    try {
      process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
      if (!force) {
        await new Promise((r) => setTimeout(r, 1500));
        try {
          process.kill(pid, 0);
          process.kill(pid, 'SIGKILL');
        } catch {
          // exited cleanly
        }
      }
      return true;
    } catch {
      return false;
    }
  },
  async restart(command: string, cwd?: string): Promise<boolean> {
    try {
      const child = spawn('sh', ['-c', command], {
        cwd: cwd || undefined,
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return true;
    } catch {
      return false;
    }
  },
};

export class MemoryGuardianEngine {
  private cfg: StewardConfig['guardian'];
  private readonly controller: ProcessController;
  private readonly stateFilePath?: string;
  private readonly prevRssByPid = new Map<number, number>();
  private readonly growthCountByPid = new Map<number, number>();
  private readonly stoppedForRestart: StoppedProcessRecord[] = [];
  private lastWarnAt = -Infinity;
  private lastActAt = -Infinity;
  private lastProtectAt = -Infinity;
  private recoverySince: number | null = null;

  constructor(
    guardianConfig: StewardConfig['guardian'],
    controller: ProcessController = defaultProcessController,
    stateFilePath?: string,
  ) {
    this.cfg = guardianConfig;
    this.controller = controller;
    this.stateFilePath = stateFilePath;
  }

  public updateConfig(next: StewardConfig['guardian']): void {
    this.cfg = next;
  }

  public async loadPersistedState(): Promise<void> {
    if (!this.stateFilePath) return;
    try {
      const raw = await fs.readFile(this.stateFilePath, 'utf8');
      const items = JSON.parse(raw) as StoppedProcessRecord[];
      if (Array.isArray(items)) {
        this.stoppedForRestart.splice(0, this.stoppedForRestart.length, ...items);
      }
    } catch {
      // no persisted state yet
    }
  }

  private async persistState(): Promise<void> {
    if (!this.stateFilePath) return;
    try {
      await fs.writeFile(this.stateFilePath, JSON.stringify(this.stoppedForRestart, null, 2) + '\n', 'utf8');
    } catch {
      // ignore disk write issues under emergency OOM
    }
  }

  public getStoppedProcesses(): StoppedProcessRecord[] {
    return [...this.stoppedForRestart];
  }

  public evaluateLevel(sample: RawSystemSample): GuardianLevel {
    if (sample.memoryFreePercent < this.cfg.protectFreePercent || sample.swapThrashing) {
      return 'protect';
    }
    if (
      sample.memoryFreePercent < this.cfg.actFreePercent ||
      (sample.memoryPressure === 'red' && sample.memoryFreePercent < this.cfg.warnFreePercent)
    ) {
      return 'act';
    }
    if (sample.memoryFreePercent < this.cfg.warnFreePercent) {
      return 'warn';
    }
    const hasHugeProc = sample.processes.some((p) => !p.protected && p.rssMb >= this.cfg.watchProcessMb);
    if (sample.memoryFreePercent < this.cfg.watchFreePercent || hasHugeProc) {
      return 'watch';
    }
    return 'normal';
  }

  private trackProcessGrowth(processes: ProcessMemInfo[]): ProcessMemInfo | undefined {
    let fastestGrowing: ProcessMemInfo | undefined;
    let maxGrowthStreak = 0;
    const seen = new Set<number>();

    for (const p of processes) {
      if (p.protected) continue;
      seen.add(p.pid);
      const prev = this.prevRssByPid.get(p.pid);
      if (prev !== undefined && p.rssMb > prev + 16) {
        const streak = (this.growthCountByPid.get(p.pid) ?? 0) + 1;
        this.growthCountByPid.set(p.pid, streak);
        if (streak > maxGrowthStreak) {
          maxGrowthStreak = streak;
          fastestGrowing = p;
        }
      } else {
        this.growthCountByPid.set(p.pid, 0);
      }
      this.prevRssByPid.set(p.pid, p.rssMb);
    }

    for (const pid of this.prevRssByPid.keys()) {
      if (!seen.has(pid)) {
        this.prevRssByPid.delete(pid);
        this.growthCountByPid.delete(pid);
      }
    }

    return fastestGrowing;
  }

  private pickOffender(
    processes: ProcessMemInfo[],
    preferCategories: ProcessMemInfo['category'][],
  ): ProcessMemInfo | undefined {
    const eligible = processes.filter((p) => !p.protected && p.pid > 1);
    for (const cat of preferCategories) {
      const candidate = eligible.find((p) => p.category === cat);
      if (candidate) return candidate;
    }
    return eligible[0];
  }

  public async processSample(
    sample: RawSystemSample,
    now = Date.now(),
  ): Promise<{ health: HostHealth; events: GuardianActionEvent[] }> {
    const level = this.evaluateLevel(sample);
    const growing = this.trackProcessGrowth(sample.processes);
    const events: GuardianActionEvent[] = [];
    let note: string | undefined;

    if (level === 'watch') {
      const top = growing ?? sample.processes.find((p) => !p.protected);
      note = top
        ? `Watch: ${sample.memoryFreePercent}% free · tracking ${top.name} (${Math.round(top.rssMb)} MB)`
        : `Watch: ${sample.memoryFreePercent}% free`;
      const health = toHostHealth(sample, level, note);
      events.push({
        level,
        action: 'watch_noted',
        processName: top?.name,
        pid: top?.pid,
        reason: note,
        timestamp: sample.timestamp,
        health,
      });
      return { health, events };
    }

    if (level === 'warn') {
      const target = this.pickOffender(sample.processes, ['agent', 'build', 'dev-server', 'browser', 'other']);
      note = target
        ? `Warn: ${sample.memoryFreePercent}% free · asking ${target.name} (${Math.round(target.rssMb)} MB) to reduce memory`
        : `Warn: ${sample.memoryFreePercent}% free`;
      const health = toHostHealth(sample, level, note);
      if (now - this.lastWarnAt > 300_000) {
        this.lastWarnAt = now;
        events.push({
          level,
          action: 'warn_agent_session',
          processName: target?.name,
          pid: target?.pid,
          reason: note,
          timestamp: sample.timestamp,
          health,
        });
      }
      return { health, events };
    }

    if (level === 'act') {
      const target = this.pickOffender(sample.processes, ['dev-server', 'browser', 'build', 'other']);
      note = target
        ? `Act: stopping non-essential ${target.name} (${Math.round(target.rssMb)} MB) to protect host`
        : `Act: memory critical (${sample.memoryFreePercent}% free), no non-essential target found`;
      const health = toHostHealth(sample, level, note);
      if (target && now - this.lastActAt > 15_000) {
        this.lastActAt = now;
        const cwd = this.controller.getCwd ? await this.controller.getCwd(target.pid).catch(() => undefined) : undefined;
        const ok = await this.controller.terminate(target.pid, false);
        if (ok) {
          if (target.category === 'dev-server' && target.command.trim().length > 0) {
            this.stoppedForRestart.push({
              name: target.name,
              command: target.command,
              cwd,
              stoppedAt: now,
              rssMb: target.rssMb,
              category: target.category,
            });
            await this.persistState();
          }
          events.push({
            level,
            action: 'act_stopped_nonessential',
            processName: target.name,
            pid: target.pid,
            memoryFreedMb: Math.round(target.rssMb),
            reason: cwd ? `${note} (saved cwd: ${cwd})` : note,
            timestamp: sample.timestamp,
            health,
          });
        }
      }
      return { health, events };
    }

    if (level === 'protect') {
      const target = sample.processes.find((p) => !p.protected && p.pid > 1);
      note = target
        ? `Protect: force-killing ${target.name} (${Math.round(target.rssMb)} MB) to prevent freeze`
        : `Protect: critical memory (${sample.memoryFreePercent}% free), only protected processes remain`;
      const health = toHostHealth(sample, level, note);
      if (target && now - this.lastProtectAt > 5_000) {
        this.lastProtectAt = now;
        const ok = await this.controller.terminate(target.pid, true);
        if (ok) {
          events.push({
            level,
            action: 'protect_killed_process',
            processName: target.name,
            pid: target.pid,
            memoryFreedMb: Math.round(target.rssMb),
            reason: note,
            timestamp: sample.timestamp,
            health,
          });
        }
      }
      return { health, events };
    }

    if (this.stoppedForRestart.length > 0) {
      if (sample.memoryFreePercent >= this.cfg.recoveryFreePercent) {
        if (this.recoverySince === null) {
          this.recoverySince = now;
        } else if (now - this.recoverySince >= this.cfg.recoveryStableMs) {
          const toRestart = this.stoppedForRestart.splice(0, this.stoppedForRestart.length);
          await this.persistState();
          const health = toHostHealth(sample, 'normal', 'Memory recovered; restarting paused services');
          for (const rec of toRestart) {
            await this.controller.restart(rec.command, rec.cwd);
            events.push({
              level: 'normal',
              action: 'restarted_process',
              processName: rec.name,
              reason: `Memory recovered (${sample.memoryFreePercent}% free); restarted ${rec.name}${rec.cwd ? ` in ${rec.cwd}` : ''}`,
              timestamp: sample.timestamp,
              health,
            });
          }
          this.recoverySince = null;
          return { health, events };
        }
      } else {
        this.recoverySince = null;
      }
    }

    return { health: toHostHealth(sample, 'normal'), events };
  }
}
