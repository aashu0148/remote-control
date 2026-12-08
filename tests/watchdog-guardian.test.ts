import { describe, expect, it, vi } from 'vitest';
import { StewardConfigSchema, type ProcessMemInfo } from '../packages/shared/src/index.js';
import {
  MemoryGuardianEngine,
  sampleSystemMetrics,
  type ProcessController,
  type RawSystemSample,
} from '../packages/watchdog/src/index.js';

function makeSample(overrides: Partial<RawSystemSample> & { processes?: ProcessMemInfo[] }): RawSystemSample {
  return {
    timestamp: new Date().toISOString(),
    platform: 'darwin',
    hostname: 'steward-mac',
    memoryTotalMb: 16384,
    memoryFreeMb: 8192,
    memoryFreePercent: 50,
    memoryPressure: 'green',
    swapUsedMb: 200,
    swapTotalMb: 2048,
    swapThrashing: false,
    cpuPercent: 18,
    powerSource: 'ac',
    batteryPercent: 100,
    processes: [],
    stewardRssMb: 90,
    watchdogRssMb: 30,
    ...overrides,
  };
}

describe('Memory Guardian 4-tier Escalation Ladder (G1)', () => {
  const cfg = StewardConfigSchema.parse({}).guardian;

  it('triggers Watch when free memory < 15% or one process > 4 GB', async () => {
    const engine = new MemoryGuardianEngine(cfg);
    const res = await engine.processSample(
      makeSample({
        memoryFreePercent: 12,
        processes: [
          { pid: 400, name: 'vite', command: 'node vite', rssMb: 4200, cpuPercent: 10, protected: false, category: 'dev-server' },
        ],
      }),
    );
    expect(res.health.guardianLevel).toBe('watch');
    expect(res.events[0]?.action).toBe('watch_noted');
    expect(res.health.guardianNote).toContain('vite');
  });

  it('does NOT trigger Warn at 20% free memory even when macOS reports yellow pressure', async () => {
    const engine = new MemoryGuardianEngine(cfg);
    const res = await engine.processSample(
      makeSample({
        memoryFreePercent: 20,
        memoryPressure: 'yellow',
        processes: [
          { pid: 501, name: 'Claude', command: 'claude --session', rssMb: 1800, cpuPercent: 15, protected: false, category: 'agent' },
        ],
      }),
    );
    expect(res.health.guardianLevel).toBe('normal');
    expect(res.events).toHaveLength(0);
  });

  it('triggers Warn only when free memory drops below 8%', async () => {
    const engine = new MemoryGuardianEngine(cfg);
    const res = await engine.processSample(
      makeSample({
        memoryFreePercent: 7.5,
        memoryPressure: 'yellow',
        processes: [
          { pid: 501, name: 'Claude', command: 'claude --session', rssMb: 2600, cpuPercent: 25, protected: false, category: 'agent' },
        ],
      }),
    );
    expect(res.health.guardianLevel).toBe('warn');
    expect(res.events[0]?.action).toBe('warn_agent_session');
    expect(res.events[0]?.processName).toBe('Claude');
  });

  it('triggers Act (< 5% or red below warn threshold): stops worst non-essential process first, spares agent, and restarts after recovery', async () => {
    const terminate = vi.fn().mockResolvedValue(true);
    const restart = vi.fn().mockResolvedValue(true);
    const controller: ProcessController = { terminate, restart };
    const engine = new MemoryGuardianEngine({ ...cfg, recoveryStableMs: 1000 }, controller);

    const t0 = 1_000_000;
    const actRes = await engine.processSample(
      makeSample({
        memoryFreePercent: 4.5,
        memoryPressure: 'red',
        processes: [
          { pid: 10, name: 'steward-host', command: 'node steward', rssMb: 120, cpuPercent: 1, protected: true, category: 'steward' },
          { pid: 700, name: 'Claude', command: 'claude', rssMb: 3500, cpuPercent: 20, protected: false, category: 'agent' },
          { pid: 701, name: 'vite', command: 'npx vite --port 5173', rssMb: 2100, cpuPercent: 15, protected: false, category: 'dev-server' },
        ],
      }),
      t0,
    );

    expect(actRes.health.guardianLevel).toBe('act');
    expect(terminate).toHaveBeenCalledWith(701, false); // stopped dev-server, NOT agent or steward!
    expect(actRes.events[0]?.action).toBe('act_stopped_nonessential');
    expect(actRes.events[0]?.memoryFreedMb).toBe(2100);
    expect(engine.getStoppedProcesses().length).toBe(1);

    // Memory recovers above 20%
    await engine.processSample(makeSample({ memoryFreePercent: 40 }), t0 + 500);
    expect(restart).not.toHaveBeenCalled();

    const recovered = await engine.processSample(makeSample({ memoryFreePercent: 42 }), t0 + 2000);
    expect(restart).toHaveBeenCalledWith('npx vite --port 5173', undefined);
    expect(recovered.events[0]?.action).toBe('restarted_process');
  });

  it('triggers Protect (< 3% or swap thrashing): force-kills largest non-protected process while NEVER touching Steward or Tailscale', async () => {
    const terminate = vi.fn().mockResolvedValue(true);
    const engine = new MemoryGuardianEngine(cfg, { terminate, restart: vi.fn() });

    const res = await engine.processSample(
      makeSample({
        memoryFreePercent: 2.5,
        memoryPressure: 'red',
        swapThrashing: true,
        processes: [
          { pid: 11, name: 'tailscaled', command: '/usr/sbin/tailscaled', rssMb: 9000, cpuPercent: 1, protected: true, category: 'system' },
          { pid: 12, name: 'steward-host', command: 'node steward', rssMb: 5000, cpuPercent: 1, protected: true, category: 'steward' },
          { pid: 999, name: 'xcodebuild', command: 'xcodebuild', rssMb: 3900, cpuPercent: 95, protected: false, category: 'build' },
        ],
      }),
    );

    expect(res.health.guardianLevel).toBe('protect');
    expect(terminate).toHaveBeenCalledWith(999, true);
    expect(res.events[0]?.action).toBe('protect_killed_process');
    expect(res.events[0]?.processName).toBe('xcodebuild');
  });

  it('samples real host OS metrics cleanly with low memory footprint', async () => {
    const sample = await sampleSystemMetrics(cfg.protectedProcessPatterns);
    expect(sample.memoryTotalMb).toBeGreaterThan(512);
    expect(sample.processes.length).toBeGreaterThan(0);
    expect(sample.watchdogRssMb).toBeLessThan(512);
  });
});
