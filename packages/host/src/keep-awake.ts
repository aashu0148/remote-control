import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  HostHealth,
  KeepAwakeMode,
  KeepAwakeSafetyReason,
  KeepAwakeStatus,
  StewardConfig,
  ThermalState,
} from '@steward/shared';
import type { ControlManager } from './control.js';

const execFileAsync = promisify(execFile);

export const SLEEP_GUARD_INSTALL_PATH = '/usr/local/libexec/steward-sleep-guard';

export interface SleepLockHandle {
  release(): Promise<void>;
  isAlive(): boolean;
  onUnexpectedExit?(cb: (reason: string) => void): void;
}

export interface PowerThermalSample {
  lidClosed: boolean | null;
  thermalState: ThermalState;
  powerSource: 'ac' | 'battery' | 'unknown';
  batteryPercent: number | null;
  sleepDisabled: boolean;
}

export interface KeepAwakeBackend {
  readonly platform: string;
  isClamshellHelperInstalled(): Promise<boolean>;
  acquireIdleLock(pid: number): Promise<SleepLockHandle>;
  acquireClamshellLock(pid: number): Promise<SleepLockHandle>;
  forceReleaseClamshell(): Promise<void>;
  hasRunningClamshellGuard(): Promise<boolean>;
  samplePowerAndThermal(): Promise<PowerThermalSample>;
}

export interface KeepAwakeSafetyEvent {
  reason: KeepAwakeSafetyReason;
  message: string;
  status: KeepAwakeStatus;
}

export interface KeepAwakeManagerOptions {
  backend?: KeepAwakeBackend;
  pid?: number;
  safetyPollMs?: number;
  helperRecheckMs?: number;
  unexpectedExitRetryMs?: number;
  wakeJumpThresholdMs?: number;
  nowFn?: () => number;
  seriousThermalSamplesThreshold?: number;
  batteryRecoveryHysteresisPercent?: number;
}

function normalizeThermalState(raw: unknown): ThermalState {
  if (raw === 'nominal' || raw === 'fair' || raw === 'serious' || raw === 'critical') {
    return raw;
  }
  return 'unknown';
}

export class NoopKeepAwakeBackend implements KeepAwakeBackend {
  public readonly platform: string;

  constructor(platform = process.platform) {
    this.platform = platform;
  }

  public async isClamshellHelperInstalled(): Promise<boolean> {
    return false;
  }

  public async acquireIdleLock(_pid: number): Promise<SleepLockHandle> {
    let alive = true;
    return {
      isAlive: () => alive,
      release: async () => {
        alive = false;
      },
    };
  }

  public async acquireClamshellLock(_pid: number): Promise<SleepLockHandle> {
    throw new Error('Clamshell keep-awake is not supported on this backend');
  }

  public async forceReleaseClamshell(): Promise<void> {
    // noop
  }

  public async hasRunningClamshellGuard(): Promise<boolean> {
    return false;
  }

  public async samplePowerAndThermal(): Promise<PowerThermalSample> {
    return {
      lidClosed: null,
      thermalState: 'unknown',
      powerSource: 'unknown',
      batteryPercent: null,
      sleepDisabled: false,
    };
  }
}

export class MacKeepAwakeBackend implements KeepAwakeBackend {
  public readonly platform = 'darwin';
  private readonly helperBinPath?: string;

  constructor(options: { repoRoot?: string; helperBinPath?: string } = {}) {
    if (options.helperBinPath) {
      this.helperBinPath = options.helperBinPath;
    } else if (process.env.STEWARD_HELPER_BIN) {
      this.helperBinPath = process.env.STEWARD_HELPER_BIN;
    } else if (options.repoRoot) {
      this.helperBinPath = path.join(options.repoRoot, 'native', 'macos', 'bin', 'steward-helper');
    }
  }

  public async isClamshellHelperInstalled(): Promise<boolean> {
    try {
      const st = fs.statSync(SLEEP_GUARD_INSTALL_PATH);
      // Security: only invoke via sudo if owned by root and not world/group writable
      if (!st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) {
        return false;
      }
    } catch {
      return false;
    }

    try {
      const { stdout } = await execFileAsync(
        '/usr/bin/sudo',
        ['-n', SLEEP_GUARD_INSTALL_PATH, 'ping'],
        { timeout: 2500 },
      );
      return stdout.trim() === 'ok';
    } catch {
      return false;
    }
  }

  public async acquireIdleLock(pid: number): Promise<SleepLockHandle> {
    // -d prevents display sleep & screensaver (avoiding idle auto-lock while lid is open);
    // -i prevents idle system sleep (AC + battery); -m prevents disk idle sleep;
    // -s prevents system sleep on AC; -u sends a 5s UserIsActive pulse to wake an already-off display;
    // -w <pid> ensures caffeinate automatically exits if Steward crashes or is SIGKILLed.
    const child = spawn('/usr/bin/caffeinate', ['-d', '-i', '-m', '-s', '-u', '-w', String(pid)], {
      stdio: 'ignore',
    });

    let alive = true;
    let releasing = false;
    const unexpectedCbs: Array<(reason: string) => void> = [];

    const waitForSpawn = new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', (err) => {
        alive = false;
        reject(err);
      });
    });
    await waitForSpawn;

    child.once('exit', (code, signal) => {
      alive = false;
      if (!releasing) {
        const reason = `caffeinate_exited_${code ?? signal ?? 'unknown'}`;
        for (const cb of unexpectedCbs) cb(reason);
      }
    });

    return {
      isAlive: () => alive && child.exitCode === null && !child.killed,
      onUnexpectedExit: (cb) => {
        unexpectedCbs.push(cb);
      },
      release: async () => {
        if (!alive && child.exitCode !== null) return;
        releasing = true;
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null) {
            alive = false;
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
            alive = false;
            resolve();
          }, 800);
          child.once('exit', () => {
            clearTimeout(timer);
            alive = false;
            resolve();
          });
          try {
            child.kill('SIGTERM');
          } catch {
            clearTimeout(timer);
            alive = false;
            resolve();
          }
        });
      },
    };
  }

  public async acquireClamshellLock(pid: number): Promise<SleepLockHandle> {
    const child: ChildProcess = spawn(
      '/usr/bin/sudo',
      ['-n', SLEEP_GUARD_INSTALL_PATH, 'hold', String(pid)],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    let alive = true;
    let releasing = false;
    let lastGuardReason = '';
    const unexpectedCbs: Array<(reason: string) => void> = [];

    const acquiredPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';

      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Timed out waiting for steward-sleep-guard hold (${stderrBuf.trim() || 'no output'})`));
      }, 4000);

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const ev = JSON.parse(trimmed) as { event?: string; reason?: string };
            if (ev.reason) lastGuardReason = ev.reason;
            if (ev.event === 'acquired' && !settled) {
              settled = true;
              clearTimeout(timeout);
              resolve();
            }
          } catch {
            // ignore non-JSON lines
          }
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });

      child.once('error', (err) => {
        alive = false;
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(err);
        }
      });

      child.once('exit', (code, signal) => {
        alive = false;
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(
            new Error(
              `steward-sleep-guard exited early (code=${code}, signal=${signal}): ${stderrBuf.trim() || 'failed'}`,
            ),
          );
          return;
        }
        if (!releasing) {
          const reason = lastGuardReason || `guard_exited_${code ?? signal ?? 'unknown'}`;
          for (const cb of unexpectedCbs) cb(reason);
        }
      });
    });

    try {
      await acquiredPromise;
    } catch (err) {
      releasing = true;
      try {
        child.stdin?.end('release\n');
      } catch {
        // ignore
      }
      throw err;
    }

    return {
      isAlive: () => alive && child.exitCode === null,
      onUnexpectedExit: (cb) => {
        unexpectedCbs.push(cb);
      },
      release: async () => {
        releasing = true;
        if (child.exitCode === null) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              resolve();
            }, 2000);
            child.once('exit', () => {
              clearTimeout(timer);
              alive = false;
              resolve();
            });
            try {
              child.stdin?.write('release\n');
              child.stdin?.end();
            } catch {
              clearTimeout(timer);
              resolve();
            }
          });
        }
        alive = false;
        // Belt-and-suspenders: if child somehow didn't exit cleanly within timeout, force release
        if (child.exitCode === null) {
          await this.forceReleaseClamshell().catch(() => undefined);
        }
      },
    };
  }

  public async forceReleaseClamshell(): Promise<void> {
    try {
      await execFileAsync('/usr/bin/sudo', ['-n', SLEEP_GUARD_INSTALL_PATH, 'release'], {
        timeout: 3000,
      });
    } catch {
      // ignore if helper not installed or sudo unavailable
    }
  }

  public async hasRunningClamshellGuard(): Promise<boolean> {
    try {
      await execFileAsync('/usr/bin/pgrep', ['-f', `${SLEEP_GUARD_INSTALL_PATH} hold`], {
        timeout: 2000,
      });
      return true;
    } catch {
      return false;
    }
  }

  public async samplePowerAndThermal(): Promise<PowerThermalSample> {
    if (this.helperBinPath && fs.existsSync(this.helperBinPath)) {
      try {
        const { stdout } = await execFileAsync(this.helperBinPath, ['power-state'], {
          timeout: 2500,
        });
        const parsed = JSON.parse(stdout.trim()) as {
          lidClosed?: boolean;
          thermalState?: string;
          powerSource?: 'ac' | 'battery' | 'unknown';
          batteryPercent?: number | null;
          sleepDisabled?: boolean;
        };
        return {
          lidClosed: typeof parsed.lidClosed === 'boolean' ? parsed.lidClosed : null,
          thermalState: normalizeThermalState(parsed.thermalState),
          powerSource:
            parsed.powerSource === 'ac' || parsed.powerSource === 'battery'
              ? parsed.powerSource
              : 'unknown',
          batteryPercent: typeof parsed.batteryPercent === 'number' ? parsed.batteryPercent : null,
          sleepDisabled: Boolean(parsed.sleepDisabled),
        };
      } catch {
        // Fall through to CLI commands
      }
    }

    // Fallback via pmset + ioreg
    const [battOut, pmOut, ioregOut] = await Promise.all([
      execFileAsync('/usr/bin/pmset', ['-g', 'batt'], { timeout: 2000 })
        .then((r) => r.stdout)
        .catch(() => ''),
      execFileAsync('/usr/bin/pmset', ['-g'], { timeout: 2000 })
        .then((r) => r.stdout)
        .catch(() => ''),
      execFileAsync('/usr/sbin/ioreg', ['-r', '-k', 'AppleClamshellState', '-d', '4'], { timeout: 2000 })
        .then((r) => r.stdout)
        .catch(() => ''),
    ]);

    const powerSource: 'ac' | 'battery' | 'unknown' = /AC Power/i.test(battOut)
      ? 'ac'
      : /Battery Power/i.test(battOut)
        ? 'battery'
        : 'unknown';
    const pctMatch = battOut.match(/(\d+)%/);
    const batteryPercent = pctMatch ? Number(pctMatch[1]) : null;
    const sleepDisabled = /^\s*SleepDisabled\s+1\b/m.test(pmOut);
    const lidMatch = ioregOut.match(/"AppleClamshellState"\s*=\s*(Yes|No)/i);
    const lidClosed = lidMatch ? lidMatch[1].toLowerCase() === 'yes' : null;

    return {
      lidClosed,
      thermalState: 'unknown',
      powerSource,
      batteryPercent,
      sleepDisabled,
    };
  }
}

export class KeepAwakeManager extends EventEmitter {
  private readonly control: ControlManager;
  private readonly backend: KeepAwakeBackend;
  private readonly pid: number;
  private readonly safetyPollMs: number;
  private readonly helperRecheckMs: number;
  private readonly unexpectedExitRetryMs: number;
  private readonly wakeJumpThresholdMs: number;
  private readonly nowFn: () => number;
  private readonly seriousThermalSamplesThreshold: number;
  private readonly batteryRecoveryHysteresisPercent: number;

  private config: StewardConfig['keepAwake'];
  private tunnelActive = false;
  private idleLock: SleepLockHandle | null = null;
  private clamshellLock: SleepLockHandle | null = null;
  private clamshellHelperInstalled = false;
  private lastSample: PowerThermalSample = {
    lidClosed: null,
    thermalState: 'unknown',
    powerSource: 'unknown',
    batteryPercent: null,
    sleepDisabled: false,
  };
  private safetyReason: KeepAwakeSafetyReason | null = null;
  private safetyMessage: string | null = null;
  private consecutiveSeriousLidClosed = 0;
  private lastChangedAt = new Date().toISOString();
  private lastError: string | null = null;
  private lastEmittedFingerprint = '';
  private lastPollAtMs = 0;

  private safetyTimer: NodeJS.Timeout | null = null;
  private helperTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private started = false;
  private disposed = false;
  private reconcileChain: Promise<void> = Promise.resolve();
  private readonly onControlChange: () => void;
  private readonly onControlQuit: () => void;

  constructor(
    control: ControlManager,
    initialConfig: StewardConfig['keepAwake'],
    options: KeepAwakeManagerOptions = {},
  ) {
    super();
    this.control = control;
    this.config = { ...initialConfig };
    this.backend = options.backend ?? new NoopKeepAwakeBackend();
    this.pid = options.pid ?? process.pid;
    this.safetyPollMs = options.safetyPollMs ?? 5000;
    this.helperRecheckMs = options.helperRecheckMs ?? 30_000;
    this.unexpectedExitRetryMs = Math.max(0, options.unexpectedExitRetryMs ?? 1500);
    this.wakeJumpThresholdMs = Math.max(5000, options.wakeJumpThresholdMs ?? Math.max(15_000, this.safetyPollMs * 3));
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.seriousThermalSamplesThreshold = Math.max(1, options.seriousThermalSamplesThreshold ?? 2);
    this.batteryRecoveryHysteresisPercent = Math.max(1, options.batteryRecoveryHysteresisPercent ?? 5);

    this.onControlChange = () => {
      if (this.disposed) return;
      void this.scheduleReconcile();
    };
    this.onControlQuit = () => {
      void this.dispose();
    };

    this.control.on('change', this.onControlChange);
    this.control.on('quit', this.onControlQuit);
  }

  public isTunnelActive(): boolean {
    return this.tunnelActive;
  }

  public setTunnelActive(active: boolean): Promise<KeepAwakeStatus> {
    const next = Boolean(active);
    if (this.tunnelActive === next) {
      return Promise.resolve(this.getStatus());
    }
    this.tunnelActive = next;
    return this.scheduleReconcile().then(() => this.getStatus());
  }

  private isTriggerSatisfied(): boolean {
    if (this.control.getState() === 'quit') return false;
    switch (this.config.when) {
      case 'always':
        return true;
      case 'tunnel':
        return this.tunnelActive;
      case 'control':
        return this.control.getStatus().effectiveActing;
    }
  }

  public getStatus(): KeepAwakeStatus {
    const idleAssertionActive = Boolean(this.idleLock?.isAlive());
    const lidClosedAssertionActive = Boolean(this.clamshellLock?.isAlive());
    const triggerSatisfied = this.isTriggerSatisfied();

    let mode: KeepAwakeMode;
    if (this.safetyReason && this.config.enabled && triggerSatisfied) {
      mode = 'safety_released';
    } else if (lidClosedAssertionActive) {
      mode = 'full';
    } else if (idleAssertionActive) {
      mode = 'idle_only';
    } else {
      mode = 'off';
    }

    return {
      enabled: this.config.enabled,
      when: this.config.when,
      tunnelActive: this.tunnelActive,
      allowLidClosed: this.config.allowLidClosed,
      active: mode === 'full' || mode === 'idle_only',
      mode,
      idleAssertionActive,
      lidClosedAssertionActive,
      clamshellHelperInstalled: this.clamshellHelperInstalled,
      lidClosed: this.lastSample.lidClosed,
      thermalState: this.lastSample.thermalState,
      powerSource: this.lastSample.powerSource,
      batteryPercent: this.lastSample.batteryPercent,
      minBatteryPercent: this.config.minBatteryPercent,
      safetyReason: this.safetyReason,
      safetyMessage: this.safetyMessage,
      lastChangedAt: this.lastChangedAt,
      lastError: this.lastError,
    };
  }

  public async start(): Promise<KeepAwakeStatus> {
    if (this.disposed) return this.getStatus();
    this.started = true;

    await this.refreshHelperStatus(false);
    const sample = await this.safeSamplePowerAndThermal();
    this.lastSample = sample;

    // Crash-recovery: if an earlier hard crash somehow left SleepDisabled=1 with no live guard,
    // immediately restore normal macOS sleep behavior unless Steward's keep-awake trigger is active.
    if (sample.sleepDisabled && this.clamshellHelperInstalled && !this.isTriggerSatisfied()) {
      const guardRunning = await this.backend.hasRunningClamshellGuard().catch(() => false);
      if (!guardRunning) {
        await this.backend.forceReleaseClamshell().catch(() => undefined);
        this.lastSample = { ...this.lastSample, sleepDisabled: false };
      }
    }

    this.evaluateSafety(this.lastSample, false);
    this.lastPollAtMs = this.nowFn();
    await this.scheduleReconcile();

    if (this.safetyTimer) clearInterval(this.safetyTimer);
    if (this.safetyPollMs > 0) {
      this.safetyTimer = setInterval(() => {
        void this.pollSafetyNow();
      }, this.safetyPollMs);
    }

    if (this.helperTimer) clearInterval(this.helperTimer);
    if (this.helperRecheckMs > 0) {
      this.helperTimer = setInterval(() => {
        void this.refreshHelperStatus(true);
      }, this.helperRecheckMs);
    }

    return this.getStatus();
  }

  public async recheckHelper(): Promise<KeepAwakeStatus> {
    await this.refreshHelperStatus(true);
    return this.getStatus();
  }

  /**
   * Re-verifies power/thermal state and re-applies keep-awake assertions (e.g. after
   * waking from sleep or recovering from a dropped OS assertion).
   */
  public async reassert(reason = 'manual'): Promise<KeepAwakeStatus> {
    if (this.disposed) return this.getStatus();
    await this.refreshHelperStatus(false);
    const sample = await this.safeSamplePowerAndThermal();
    this.lastSample = sample;
    this.lastPollAtMs = this.nowFn();
    await this.evaluateSafety(sample, false);
    const forceRecycleIdle = reason === 'system_wake' || reason === 'wake_jump';
    await this.enqueue(async () => {
      await this.reconcileLocked({ forceRecycleIdle, observedSleepDisabled: sample.sleepDisabled });
    });
    return this.getStatus();
  }

  public updateConfig(next: StewardConfig['keepAwake']): Promise<KeepAwakeStatus> {
    this.config = { ...next };
    // Re-evaluate safety against updated thresholds (e.g. if user lowered minBatteryPercent or turned feature off/on)
    if (!this.config.enabled) {
      this.safetyReason = null;
      this.safetyMessage = null;
      this.consecutiveSeriousLidClosed = 0;
    } else {
      this.evaluateSafety(this.lastSample, true);
    }
    return this.scheduleReconcile().then(() => this.getStatus());
  }

  public ingestExternalHealth(health: HostHealth): void {
    if (this.disposed) return;
    const merged: PowerThermalSample = {
      ...this.lastSample,
      powerSource: health.powerSource ?? this.lastSample.powerSource,
      batteryPercent: health.batteryPercent !== undefined ? health.batteryPercent : this.lastSample.batteryPercent,
      thermalState: health.thermalState ?? this.lastSample.thermalState,
      lidClosed: health.lidClosed !== undefined ? health.lidClosed : this.lastSample.lidClosed,
    };
    this.lastSample = merged;
    this.evaluateSafety(merged, true);
  }

  public async pollSafetyNow(): Promise<KeepAwakeStatus> {
    if (this.disposed) return this.getStatus();
    const now = this.nowFn();
    const wokeFromSleep = this.lastPollAtMs > 0 && now - this.lastPollAtMs >= this.wakeJumpThresholdMs;
    this.lastPollAtMs = now;

    if (wokeFromSleep) {
      return this.reassert('wake_jump');
    }

    const sample = await this.safeSamplePowerAndThermal();
    this.lastSample = sample;
    await this.evaluateSafety(sample, true);

    // Self-heal if Steward should be awake but an assertion dropped or SleepDisabled drifted to 0
    const shouldStayAwake =
      this.isTriggerSatisfied() && this.config.enabled && this.safetyReason === null;
    if (shouldStayAwake) {
      const idleMissing = !this.idleLock?.isAlive();
      const wantClamshell = this.config.allowLidClosed && this.clamshellHelperInstalled;
      const clamshellMissingOrDrifted =
        wantClamshell && (!this.clamshellLock?.isAlive() || sample.sleepDisabled === false);
      if (idleMissing || clamshellMissingOrDrifted) {
        await this.enqueue(async () => {
          await this.reconcileLocked({ observedSleepDisabled: sample.sleepDisabled });
        });
      }
    }

    this.emitIfChanged();
    return this.getStatus();
  }

  public async syncNow(): Promise<KeepAwakeStatus> {
    await this.scheduleReconcile();
    return this.getStatus();
  }

  public async dispose(): Promise<void> {
    if (this.disposed) {
      await this.reconcileChain;
      return;
    }
    this.disposed = true;
    this.started = false;
    if (this.safetyTimer) {
      clearInterval(this.safetyTimer);
      this.safetyTimer = null;
    }
    if (this.helperTimer) {
      clearInterval(this.helperTimer);
      this.helperTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.control.off('change', this.onControlChange);
    this.control.off('quit', this.onControlQuit);

    await this.enqueue(async () => {
      await this.releaseAllLocks();
      this.emitIfChanged();
    });
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    this.reconcileChain = this.reconcileChain.then(fn, fn);
    return this.reconcileChain;
  }

  private scheduleReconcile(): Promise<void> {
    return this.enqueue(async () => {
      await this.reconcileLocked();
    });
  }

  private async refreshHelperStatus(reconcileIfChanged: boolean): Promise<void> {
    const installed = await this.backend.isClamshellHelperInstalled().catch(() => false);
    const changed = installed !== this.clamshellHelperInstalled;
    this.clamshellHelperInstalled = installed;
    if (changed) {
      if (reconcileIfChanged && !this.disposed) {
        await this.scheduleReconcile();
      } else {
        this.emitIfChanged();
      }
    }
  }

  private async safeSamplePowerAndThermal(): Promise<PowerThermalSample> {
    try {
      return await this.backend.samplePowerAndThermal();
    } catch {
      return this.lastSample;
    }
  }

  private evaluateSafety(sample: PowerThermalSample, triggerReconcile: boolean): Promise<void> {
    const prevReason = this.safetyReason;
    const minBatt = this.config.minBatteryPercent;

    // 1. Check active trip conditions
    let trippedReason: KeepAwakeSafetyReason | null = null;
    let trippedMessage: string | null = null;

    if (
      sample.powerSource === 'battery' &&
      sample.batteryPercent !== null &&
      sample.batteryPercent <= minBatt
    ) {
      trippedReason = 'low_battery';
      trippedMessage = `Battery is at ${sample.batteryPercent}% (≤ ${minBatt}% safety threshold) on battery power. Released keep-awake so your Mac can sleep safely.`;
    } else if (sample.thermalState === 'critical') {
      trippedReason = sample.lidClosed ? 'thermal_lid_closed' : 'thermal_critical';
      trippedMessage = sample.lidClosed
        ? 'Mac thermal state reached CRITICAL with the lid closed. Released keep-awake immediately so your Mac can sleep and cool down.'
        : 'Mac thermal state reached CRITICAL. Released keep-awake so your Mac can cool down.';
    } else if (
      this.config.releaseOnThermalSeriousLidClosed &&
      sample.lidClosed === true &&
      sample.thermalState === 'serious'
    ) {
      this.consecutiveSeriousLidClosed += 1;
      if (this.consecutiveSeriousLidClosed >= this.seriousThermalSamplesThreshold) {
        trippedReason = 'thermal_lid_closed';
        trippedMessage =
          'Mac is running hot (thermal: serious) with the lid closed. Released keep-awake so your Mac can sleep and cool down.';
      }
    } else {
      this.consecutiveSeriousLidClosed = 0;
    }

    if (trippedReason) {
      this.safetyReason = trippedReason;
      this.safetyMessage = trippedMessage;
    } else if (this.safetyReason) {
      // 2. Hysteresis recovery
      if (this.safetyReason === 'low_battery') {
        const recovered =
          sample.powerSource === 'ac' ||
          (sample.batteryPercent !== null &&
            sample.batteryPercent >= minBatt + this.batteryRecoveryHysteresisPercent);
        if (recovered) {
          this.safetyReason = null;
          this.safetyMessage = null;
        }
      } else {
        const thermalRecovered =
          sample.thermalState === 'nominal' ||
          (sample.thermalState === 'fair' && sample.lidClosed === false);
        if (thermalRecovered) {
          this.safetyReason = null;
          this.safetyMessage = null;
          this.consecutiveSeriousLidClosed = 0;
        }
      }
    }

    const reasonChanged = prevReason !== this.safetyReason;
    if (reasonChanged && triggerReconcile && !this.disposed) {
      const newlyTripped = this.safetyReason !== null && prevReason === null;
      const shouldNotify =
        newlyTripped &&
        this.config.enabled &&
        this.isTriggerSatisfied() &&
        Boolean(this.safetyReason && this.safetyMessage);
      const notifyReason = this.safetyReason;
      const notifyMessage = this.safetyMessage;

      return this.scheduleReconcile().then(() => {
        if (shouldNotify && notifyReason && notifyMessage) {
          const event: KeepAwakeSafetyEvent = {
            reason: notifyReason,
            message: notifyMessage,
            status: this.getStatus(),
          };
          this.emit('safety_release', event);
        }
      });
    }
    return Promise.resolve();
  }

  private scheduleUnexpectedExitRetry(): void {
    if (this.disposed || this.retryTimer) return;
    if (!this.isTriggerSatisfied() || !this.config.enabled || this.safetyReason !== null) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed) return;
      void this.scheduleReconcile();
    }, this.unexpectedExitRetryMs);
    this.retryTimer.unref?.();
  }

  private async reconcileLocked(
    opts: { forceRecycleIdle?: boolean; observedSleepDisabled?: boolean } = {},
  ): Promise<void> {
    if (this.disposed) {
      await this.releaseAllLocks();
      this.emitIfChanged();
      return;
    }

    const shouldStayAwake = this.isTriggerSatisfied() && this.config.enabled && this.safetyReason === null;

    if (!shouldStayAwake) {
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      await this.releaseAllLocks();
      this.lastError = null;
      this.emitIfChanged();
      return;
    }

    // 1. Ensure display + idle + disk + system sleep assertion (`caffeinate -d -i -m -s -u -w <pid>`) is active.
    // On wake from sleep (`forceRecycleIdle`), acquire a fresh assertion BEFORE releasing the old
    // handle so there is zero gap in PreventUserIdleDisplaySleep / PreventUserIdleSystemSleep.
    const needIdleAcquire = !this.idleLock || !this.idleLock.isAlive() || Boolean(opts.forceRecycleIdle);
    if (needIdleAcquire) {
      const previousIdle = this.idleLock;
      try {
        const handle = await this.backend.acquireIdleLock(this.pid);
        handle.onUnexpectedExit?.((reason) => {
          if (this.idleLock === handle) {
            this.idleLock = null;
            this.lastError = `Idle/display keep-awake exited unexpectedly (${reason})`;
            this.emitIfChanged();
            this.scheduleUnexpectedExitRetry();
          }
        });
        this.idleLock = handle;
        this.lastError = null;
        if (previousIdle && previousIdle !== handle) {
          await previousIdle.release().catch(() => undefined);
        }
      } catch (err) {
        if (!previousIdle?.isAlive()) {
          this.idleLock = null;
        }
        this.lastError = err instanceof Error ? err.message : 'Failed to acquire display/idle keep-awake lock';
      }
    }

    // 2. Ensure lid-closed clamshell lock (`pmset -a disablesleep 1` via steward-sleep-guard).
    // Only recycle a live guard if macOS/powerd actually reset SleepDisabled back to 0 (e.g. after wake).
    const wantClamshell = this.config.allowLidClosed && this.clamshellHelperInstalled;
    if (wantClamshell) {
      const drifted = opts.observedSleepDisabled === false;
      const needClamshellAcquire = !this.clamshellLock || !this.clamshellLock.isAlive() || drifted;
      if (needClamshellAcquire) {
        if (this.clamshellLock) {
          const prev = this.clamshellLock;
          this.clamshellLock = null;
          await prev.release().catch(() => undefined);
        }
        try {
          const handle = await this.backend.acquireClamshellLock(this.pid);
          handle.onUnexpectedExit?.((reason) => {
            if (this.clamshellLock === handle) {
              this.clamshellLock = null;
              if (reason.includes('thermal')) {
                this.safetyReason = 'thermal_lid_closed';
                this.safetyMessage =
                  'Emergency thermal protection triggered inside sleep guard while lid was closed. Normal sleep restored.';
                void this.scheduleReconcile().then(() => {
                  this.emit('safety_release', {
                    reason: 'thermal_lid_closed',
                    message: this.safetyMessage!,
                    status: this.getStatus(),
                  } satisfies KeepAwakeSafetyEvent);
                });
              } else {
                this.lastError = `Lid-closed guard exited unexpectedly (${reason})`;
                this.emitIfChanged();
                this.scheduleUnexpectedExitRetry();
              }
            }
          });
          this.clamshellLock = handle;
          this.lastSample = { ...this.lastSample, sleepDisabled: true };
          this.lastError = null;
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : 'Failed to acquire lid-closed keep-awake lock';
        }
      }
    } else if (this.clamshellLock) {
      const prev = this.clamshellLock;
      this.clamshellLock = null;
      await prev.release().catch(() => undefined);
    }

    this.emitIfChanged();
  }

  private async releaseAllLocks(): Promise<void> {
    const clamshell = this.clamshellLock;
    const idle = this.idleLock;
    this.clamshellLock = null;
    this.idleLock = null;
    await Promise.all([
      clamshell ? clamshell.release().catch(() => undefined) : Promise.resolve(),
      idle ? idle.release().catch(() => undefined) : Promise.resolve(),
    ]);
  }

  private emitIfChanged(): void {
    const status = this.getStatus();
    const fp = JSON.stringify({
      enabled: status.enabled,
      when: status.when,
      tunnelActive: status.tunnelActive,
      allowLidClosed: status.allowLidClosed,
      active: status.active,
      mode: status.mode,
      idleAssertionActive: status.idleAssertionActive,
      lidClosedAssertionActive: status.lidClosedAssertionActive,
      clamshellHelperInstalled: status.clamshellHelperInstalled,
      lidClosed: status.lidClosed,
      thermalState: status.thermalState,
      powerSource: status.powerSource,
      batteryPercent: status.batteryPercent,
      minBatteryPercent: status.minBatteryPercent,
      safetyReason: status.safetyReason,
      safetyMessage: status.safetyMessage,
      lastError: status.lastError,
    });
    if (fp === this.lastEmittedFingerprint) return;
    this.lastEmittedFingerprint = fp;
    this.lastChangedAt = new Date().toISOString();
    this.emit('change', this.getStatus());
  }
}
