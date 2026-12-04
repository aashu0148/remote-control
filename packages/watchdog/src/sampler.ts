import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';
import type { HostHealth, ProcessMemInfo } from '@steward/shared';

const execFileAsync = promisify(execFile);

export interface RawSystemSample {
  timestamp: string;
  platform: 'darwin' | 'linux';
  hostname: string;
  memoryTotalMb: number;
  memoryFreeMb: number;
  memoryFreePercent: number;
  memoryPressure: 'green' | 'yellow' | 'red';
  swapUsedMb: number;
  swapTotalMb: number;
  swapThrashing: boolean;
  cpuPercent: number;
  powerSource: 'ac' | 'battery' | 'unknown';
  batteryPercent: number | null;
  processes: ProcessMemInfo[];
  stewardRssMb: number;
  watchdogRssMb: number;
}

export function classifyProcessCategory(
  name: string,
  command: string,
  protectedPatterns: string[],
): { protected: boolean; category: ProcessMemInfo['category'] } {
  const hay = `${name} ${command}`.toLowerCase();

  for (const pat of protectedPatterns) {
    if (hay.includes(pat.toLowerCase())) {
      const isSteward = hay.includes('steward');
      return { protected: true, category: isSteward ? 'steward' : 'system' };
    }
  }

  if (/\b(kernel_task|launchd|systemd|init|windowserver|loginwindow|xorg|tailscaled|dbus-daemon|screensharingd|x11vnc)\b/i.test(hay)) {
    return { protected: true, category: 'system' };
  }
  if (/\b(claude|codex|antigravity|chatgpt|cursor)\b/i.test(hay)) {
    return { protected: false, category: 'agent' };
  }
  if (/\b(vite|next-server|webpack|esbuild|turbopack|nodemon|uvicorn|gunicorn|rails server|flask|ng serve|dev-server)\b/i.test(hay)) {
    return { protected: false, category: 'dev-server' };
  }
  if (/\b(chrome|chromium|google chrome|safari|firefox|arc|brave|webkit|electron helper \(renderer\))\b/i.test(hay)) {
    return { protected: false, category: 'browser' };
  }
  if (/\b(xcodebuild|swift-frontend|clang|rustc|cargo|gradle|mvn|tsc|docker|qemu|podman)\b/i.test(hay)) {
    return { protected: false, category: 'build' };
  }
  return { protected: false, category: 'other' };
}

async function execQuiet(bin: string, args: string[], timeoutMs = 2500): Promise<string> {
  try {
    const { stdout } = await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 });
    return stdout;
  } catch {
    return '';
  }
}

async function sampleMacMemory(): Promise<{
  totalMb: number;
  freeMb: number;
  pressure: 'green' | 'yellow' | 'red';
  swapUsedMb: number;
  swapTotalMb: number;
  swapThrashing: boolean;
}> {
  const totalBytes = os.totalmem();
  const totalMb = Math.round(totalBytes / (1024 * 1024));
  const [vmStatOut, swapOut, pressureOut] = await Promise.all([
    execQuiet('vm_stat', []),
    execQuiet('sysctl', ['vm.swapusage']),
    execQuiet('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']),
  ]);

  let pageSize = 16384;
  const pageMatch = vmStatOut.match(/page size of (\d+) bytes/i);
  if (pageMatch) pageSize = Number(pageMatch[1]);

  const parsePages = (label: string): number => {
    const m = vmStatOut.match(new RegExp(`${label}:\\s+(\\d+)\\.`, 'i'));
    return m ? Number(m[1]) : 0;
  };

  const pagesFree = parsePages('Pages free');
  const pagesInactive = parsePages('Pages inactive');
  const pagesSpeculative = parsePages('Pages speculative');
  const pagesPurgeable = parsePages('Pages purgeable');
  const availableBytes = (pagesFree + pagesInactive + pagesSpeculative + pagesPurgeable) * pageSize;
  const freeMb = Math.min(totalMb, Math.max(0, Math.round(availableBytes / (1024 * 1024)) || Math.round(os.freemem() / (1024 * 1024))));

  let swapTotalMb = 0;
  let swapUsedMb = 0;
  const swapTotalMatch = swapOut.match(/total\s*=\s*([\d.]+)([MG])/i);
  const swapUsedMatch = swapOut.match(/used\s*=\s*([\d.]+)([MG])/i);
  if (swapTotalMatch) {
    swapTotalMb = Math.round(Number(swapTotalMatch[1]) * (swapTotalMatch[2].toUpperCase() === 'G' ? 1024 : 1));
  }
  if (swapUsedMatch) {
    swapUsedMb = Math.round(Number(swapUsedMatch[1]) * (swapUsedMatch[2].toUpperCase() === 'G' ? 1024 : 1));
  }

  const levelNum = Number(pressureOut.trim());
  const freePct = totalMb > 0 ? (freeMb / totalMb) * 100 : 100;
  let pressure: 'green' | 'yellow' | 'red' = 'green';
  if (levelNum >= 4 || freePct < 8) pressure = 'red';
  else if (levelNum >= 2 || freePct < 15) pressure = 'yellow';

  const swapThrashing = swapTotalMb > 1024 && swapUsedMb / Math.max(1, swapTotalMb) > 0.85 && freePct < 10;
  return { totalMb, freeMb, pressure, swapUsedMb, swapTotalMb, swapThrashing };
}

async function sampleLinuxMemory(): Promise<{
  totalMb: number;
  freeMb: number;
  pressure: 'green' | 'yellow' | 'red';
  swapUsedMb: number;
  swapTotalMb: number;
  swapThrashing: boolean;
}> {
  let meminfo = '';
  try {
    meminfo = await fs.readFile('/proc/meminfo', 'utf8');
  } catch {
    const totalMb = Math.round(os.totalmem() / (1024 * 1024));
    const freeMb = Math.round(os.freemem() / (1024 * 1024));
    return { totalMb, freeMb, pressure: 'green', swapUsedMb: 0, swapTotalMb: 0, swapThrashing: false };
  }

  const kb = (key: string): number => {
    const m = meminfo.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, 'm'));
    return m ? Number(m[1]) : 0;
  };
  const totalMb = Math.round(kb('MemTotal') / 1024);
  const availKb = kb('MemAvailable') || kb('MemFree') + kb('Buffers') + kb('Cached');
  const freeMb = Math.round(availKb / 1024);
  const swapTotalMb = Math.round(kb('SwapTotal') / 1024);
  const swapFreeMb = Math.round(kb('SwapFree') / 1024);
  const swapUsedMb = Math.max(0, swapTotalMb - swapFreeMb);

  let pressure: 'green' | 'yellow' | 'red' = 'green';
  try {
    const psi = await fs.readFile('/proc/pressure/memory', 'utf8');
    const some10 = Number(psi.match(/some.*avg10=([\d.]+)/)?.[1] ?? 0);
    const full10 = Number(psi.match(/full.*avg10=([\d.]+)/)?.[1] ?? 0);
    if (full10 > 20 || some10 > 40) pressure = 'red';
    else if (full10 > 5 || some10 > 15) pressure = 'yellow';
  } catch {
    const freePct = totalMb > 0 ? (freeMb / totalMb) * 100 : 100;
    if (freePct < 8) pressure = 'red';
    else if (freePct < 15) pressure = 'yellow';
  }

  const freePct = totalMb > 0 ? (freeMb / totalMb) * 100 : 100;
  const swapThrashing = swapTotalMb > 1024 && swapUsedMb / Math.max(1, swapTotalMb) > 0.85 && freePct < 10;
  return { totalMb, freeMb, pressure, swapUsedMb, swapTotalMb, swapThrashing };
}

async function sampleProcesses(protectedPatterns: string[]): Promise<ProcessMemInfo[]> {
  const out = await execQuiet('ps', ['-axo', 'pid=,ppid=,rss=,pcpu=,comm=,args=']);
  const procs: ProcessMemInfo[] = [];

  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s*(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const rssMb = Math.round((Number(m[3]) / 1024) * 10) / 10;
    const cpuPercent = Number(m[4]);
    const rawComm = m[5];
    const name = rawComm.split('/').pop() || rawComm;
    const command = m[6] || rawComm;
    const cls = classifyProcessCategory(name, command, protectedPatterns);
    const isSelf = pid === process.pid;

    procs.push({
      pid,
      ppid,
      name,
      command: command.slice(0, 260),
      rssMb,
      cpuPercent,
      protected: isSelf || pid <= 1 || cls.protected,
      category: isSelf ? 'steward' : cls.category,
    });
  }

  return procs.sort((a, b) => b.rssMb - a.rssMb);
}

async function samplePower(): Promise<{ powerSource: 'ac' | 'battery' | 'unknown'; batteryPercent: number | null }> {
  if (process.platform === 'darwin') {
    const pm = await execQuiet('pmset', ['-g', 'batt'], 1500);
    const source = /AC Power/i.test(pm) ? 'ac' : /Battery Power/i.test(pm) ? 'battery' : 'unknown';
    const pctMatch = pm.match(/(\d+)%/);
    return { powerSource: source, batteryPercent: pctMatch ? Number(pctMatch[1]) : null };
  }
  try {
    const entries = await fs.readdir('/sys/class/power_supply');
    const bat = entries.find((e) => e.startsWith('BAT'));
    if (bat) {
      const cap = await fs.readFile(`/sys/class/power_supply/${bat}/capacity`, 'utf8').catch(() => '');
      const st = await fs.readFile(`/sys/class/power_supply/${bat}/status`, 'utf8').catch(() => '');
      return {
        powerSource: /discharging/i.test(st) ? 'battery' : 'ac',
        batteryPercent: cap.trim() ? Number(cap.trim()) : null,
      };
    }
  } catch {
    // desktop Linux without battery
  }
  return { powerSource: 'ac', batteryPercent: null };
}

export async function sampleSystemMetrics(protectedPatterns: string[]): Promise<RawSystemSample> {
  const platform: 'darwin' | 'linux' = process.platform === 'darwin' ? 'darwin' : 'linux';
  const [mem, processes, power] = await Promise.all([
    platform === 'darwin' ? sampleMacMemory() : sampleLinuxMemory(),
    sampleProcesses(protectedPatterns),
    samplePower(),
  ]);

  const cpuCount = Math.max(1, os.cpus().length);
  const load1 = os.loadavg()[0] ?? 0;
  const cpuPercent = Math.min(100, Math.round((load1 / cpuCount) * 100));

  const stewardRssMb = Math.round(
    processes
      .filter((p) => p.category === 'steward' && !p.command.includes('watchdog'))
      .reduce((acc, p) => acc + p.rssMb, 0),
  );
  const watchdogRssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));

  const memoryFreePercent = mem.totalMb > 0 ? Math.round((mem.freeMb / mem.totalMb) * 1000) / 10 : 100;

  return {
    timestamp: new Date().toISOString(),
    platform,
    hostname: os.hostname(),
    memoryTotalMb: mem.totalMb,
    memoryFreeMb: mem.freeMb,
    memoryFreePercent,
    memoryPressure: mem.pressure,
    swapUsedMb: mem.swapUsedMb,
    swapTotalMb: mem.swapTotalMb,
    swapThrashing: mem.swapThrashing,
    cpuPercent,
    powerSource: power.powerSource,
    batteryPercent: power.batteryPercent,
    processes,
    stewardRssMb,
    watchdogRssMb,
  };
}

export function toHostHealth(
  sample: RawSystemSample,
  guardianLevel: HostHealth['guardianLevel'],
  guardianNote?: string,
): HostHealth {
  return {
    timestamp: sample.timestamp,
    platform: sample.platform,
    hostname: sample.hostname,
    memoryTotalMb: sample.memoryTotalMb,
    memoryFreeMb: sample.memoryFreeMb,
    memoryFreePercent: sample.memoryFreePercent,
    memoryPressure: sample.memoryPressure,
    swapUsedMb: sample.swapUsedMb,
    swapTotalMb: sample.swapTotalMb,
    swapThrashing: sample.swapThrashing,
    cpuPercent: sample.cpuPercent,
    powerSource: sample.powerSource,
    batteryPercent: sample.batteryPercent,
    guardianLevel,
    guardianNote,
    topProcesses: sample.processes.slice(0, 12),
    stewardRssMb: sample.stewardRssMb,
    watchdogRssMb: sample.watchdogRssMb,
  };
}
