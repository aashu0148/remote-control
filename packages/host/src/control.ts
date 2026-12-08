import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ControlState, ControlStatus } from '@steward/shared';

export interface PersistedControlRuntimeState {
  state: 'active' | 'paused';
  explicitQuit: boolean;
  bootTimeSec: number;
  updatedAt: string;
}

export function getSystemBootTimeSec(nowMs = Date.now(), uptimeSec = os.uptime()): number {
  return Math.round((nowMs - uptimeSec * 1000) / 1000);
}

/**
 * Resolves the initial control state on host startup:
 * - If `startupState` is `'active'`, always starts active.
 * - If `startupState` is `'paused'`, restores `'active'` ONLY when the previous host process
 *   was actively in control during this same OS boot session and did NOT receive an explicit
 *   Quit or Pause (e.g. host crash, Sparkle update, or app restart).
 * - After a real OS reboot (different bootTimeSec), explicit Pause, or explicit Quit, honors
 *   `startupState` (`paused`).
 */
export function loadRestorableControlState(
  filePath: string,
  startupState: 'active' | 'paused',
  currentBootSec = getSystemBootTimeSec(),
): { initialState: 'active' | 'paused'; restoredFromSameBoot: boolean } {
  if (startupState === 'active') {
    return { initialState: 'active', restoredFromSameBoot: false };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedControlRuntimeState>;
    if (
      parsed.state === 'active' &&
      parsed.explicitQuit === false &&
      typeof parsed.bootTimeSec === 'number' &&
      Number.isFinite(parsed.bootTimeSec) &&
      Math.abs(parsed.bootTimeSec - currentBootSec) <= 120
    ) {
      return { initialState: 'active', restoredFromSameBoot: true };
    }
  } catch {
    // No persisted runtime state or unreadable; fall back to configured startupState
  }
  return { initialState: startupState, restoredFromSameBoot: false };
}

export function saveControlRuntimeState(
  filePath: string,
  state: ControlState,
  explicitQuit: boolean,
  bootTimeSec = getSystemBootTimeSec(),
): void {
  const payload: PersistedControlRuntimeState = {
    state: state === 'active' ? 'active' : 'paused',
    explicitQuit,
    bootTimeSec,
    updatedAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  } catch {
    // Best-effort persistence
  }
}

export class ControlStateError extends Error {
  public readonly code: 'PAUSED' | 'HUMAN_ACTIVE' | 'QUIT';
  constructor(code: 'PAUSED' | 'HUMAN_ACTIVE' | 'QUIT', message: string) {
    super(message);
    this.code = code;
    this.name = 'ControlStateError';
  }
}

export interface IdleSampler {
  getIdleSeconds(): Promise<number>;
}

export interface ControlManagerOptions {
  /**
   * Deprecated legacy option retained for backwards compatibility with existing config files.
   * Local Mac keyboard/mouse activity never takes over or changes control state; only explicit
   * Pause / Resume / Quit actions (from the Mac menu bar/app or the phone) change control.
   */
  autoYieldOnHumanInput?: boolean;
  /**
   * Milliseconds after any Steward synthetic OS action completes during which synthetic
   * activity suppression remains active.
   */
  syntheticGraceMs?: number;
  /**
   * Milliseconds after an explicit control handoff (`resume`) for handoff settling tracking.
   */
  handoffGraceMs?: number;
  /**
   * Deprecated legacy option retained for API compatibility.
   */
  humanActiveThresholdSeconds?: number;
  /**
   * Optional filesystem directory (`$STEWARD_HOME/.synthetic-activity`) where out-of-process
   * scripts (`steward-os.sh`, `steward-tool-guard.mjs`) write in-flight lease files and
   * last-action timestamps.
   */
  syntheticActivityDir?: string;
  /**
   * Optional initial runtime state overriding `startupState` (used when restoring an active
   * session after a same-boot crash or app restart without altering configured `startupState`).
   */
  initialState?: 'active' | 'paused';
}

export interface IdleUpdateOptions {
  sampleStartedAt?: number;
  tainted?: boolean;
}

const DEFAULT_SYNTHETIC_GRACE_MS = 4000;
const DEFAULT_HANDOFF_GRACE_MS = 4500;
const STALE_EXTERNAL_LEASE_MS = 60_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

export class ControlManager extends EventEmitter {
  private state: ControlState;
  private startupState: 'active' | 'paused';
  private humanIdleSeconds = 999;
  private updatedAt = new Date().toISOString();
  private updatedBy: ControlStatus['updatedBy'] = 'system';
  private activeSyntheticActions = 0;
  private lastSyntheticInputAt = 0;
  private syntheticCutoffAt = 0;
  private syntheticVersion = 0;
  private readonly syntheticGraceMs: number;
  private readonly handoffGraceMs: number;
  private readonly syntheticActivityDir?: string;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    startupState: 'active' | 'paused',
    _humanIdleResumeSeconds = 60,
    options: ControlManagerOptions = {},
  ) {
    super();
    this.state = options.initialState ?? startupState;
    this.startupState = startupState;
    this.syntheticGraceMs = Math.max(0, options.syntheticGraceMs ?? DEFAULT_SYNTHETIC_GRACE_MS);
    this.handoffGraceMs = Math.max(this.syntheticGraceMs, options.handoffGraceMs ?? DEFAULT_HANDOFF_GRACE_MS);
    this.syntheticActivityDir = options.syntheticActivityDir;
  }

  public getStatus(): ControlStatus {
    return {
      state: this.state,
      humanActive: false,
      humanIdleSeconds: Math.round(this.humanIdleSeconds),
      effectiveActing: this.state === 'active',
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
      startupState: this.startupState,
      autoYieldOnHumanInput: false,
    };
  }

  public getState(): ControlState {
    return this.state;
  }

  public isAutoYieldEnabled(): boolean {
    return false;
  }

  public setStartupState(next: 'active' | 'paused'): void {
    this.startupState = next;
    this.emit('change', this.getStatus());
  }

  public setAutoYieldOnHumanInput(_enabled: boolean): ControlStatus {
    // Automatic takeover on local Mac input is permanently disabled; control only changes
    // via explicit Pause / Resume / Quit actions.
    return this.getStatus();
  }

  /**
   * Begins an in-flight Steward synthetic OS action lease (e.g. relay-message, mouse-click,
   * type-text, hotkey, focus-window). While any lease is active — regardless of how long the
   * action runs — and for `syntheticGraceMs` after it finishes, host idle readings will never
   * flip `humanActive` to true.
   */
  public beginSyntheticAction(now = Date.now()): (endNow?: number) => void {
    this.activeSyntheticActions += 1;
    this.lastSyntheticInputAt = Math.max(this.lastSyntheticInputAt, now);
    this.syntheticCutoffAt = Math.max(this.syntheticCutoffAt, now + this.syntheticGraceMs);
    this.syntheticVersion += 1;

    let released = false;
    return (endNow = Date.now()) => {
      if (released) return;
      released = true;
      this.activeSyntheticActions = Math.max(0, this.activeSyntheticActions - 1);
      this.lastSyntheticInputAt = Math.max(this.lastSyntheticInputAt, endNow);
      this.syntheticCutoffAt = Math.max(this.syntheticCutoffAt, endNow + this.syntheticGraceMs);
      this.syntheticVersion += 1;
    };
  }

  /**
   * Marks a point-in-time synthetic keyboard/mouse action so local human input detection
   * ignores OS input generated by Steward during the post-action settling window.
   */
  public markSyntheticInput(now = Date.now()): void {
    this.lastSyntheticInputAt = Math.max(this.lastSyntheticInputAt, now);
    this.syntheticCutoffAt = Math.max(this.syntheticCutoffAt, now + this.syntheticGraceMs);
    this.syntheticVersion += 1;
  }

  /**
   * Inspects `$STEWARD_HOME/.synthetic-activity` written by out-of-process scripts
   * (`steward-os.sh`, `steward-tool-guard.mjs`) invoked directly by Claude CLI or skills.
   */
  private inspectExternalSyntheticActivity(): { inFlight: boolean; lastAt: number } {
    if (!this.syntheticActivityDir) {
      return { inFlight: false, lastAt: 0 };
    }
    let entries: string[];
    try {
      entries = fs.readdirSync(this.syntheticActivityDir);
    } catch {
      return { inFlight: false, lastAt: 0 };
    }

    let inFlight = false;
    let lastAt = 0;
    const wallNow = Date.now();

    for (const entry of entries) {
      const fullPath = path.join(this.syntheticActivityDir, entry);
      if (entry === 'last') {
        try {
          const st = fs.statSync(fullPath);
          if (Number.isFinite(st.mtimeMs) && st.mtimeMs > lastAt) {
            lastAt = st.mtimeMs;
          }
          if (st.size > 0 && st.size <= 64) {
            const parsed = Number.parseFloat(fs.readFileSync(fullPath, 'utf8').trim());
            if (Number.isFinite(parsed) && parsed > lastAt && parsed <= wallNow + 5_000) {
              lastAt = parsed;
            }
          }
        } catch {
          // ignore race
        }
        continue;
      }

      if (entry.startsWith('active.')) {
        let st: fs.Stats;
        try {
          st = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const parts = entry.split('.');
        const pid = Number(parts[1]);
        const isStale = wallNow - st.mtimeMs > STALE_EXTERNAL_LEASE_MS;
        const pidAlive = Number.isInteger(pid) && pid > 0 ? isPidAlive(pid) : !isStale;
        if (isStale || !pidAlive) {
          try {
            fs.unlinkSync(fullPath);
          } catch {
            // ignore
          }
          continue;
        }
        inFlight = true;
        if (Number.isFinite(st.mtimeMs) && st.mtimeMs > lastAt) {
          lastAt = st.mtimeMs;
        }
      }
    }

    if (lastAt > this.lastSyntheticInputAt) {
      this.lastSyntheticInputAt = lastAt;
      this.syntheticCutoffAt = Math.max(this.syntheticCutoffAt, lastAt + this.syntheticGraceMs);
      this.syntheticVersion += 1;
    }

    return { inFlight, lastAt };
  }

  public isSyntheticSuppressed(now = Date.now()): boolean {
    const ext = this.inspectExternalSyntheticActivity();
    return this.activeSyntheticActions > 0 || ext.inFlight || now < this.syntheticCutoffAt;
  }

  public pause(by: 'host' | 'phone' | 'system'): ControlStatus {
    if (this.state === 'quit') return this.getStatus();
    this.state = 'paused';
    this.updatedAt = new Date().toISOString();
    this.updatedBy = by;
    const status = this.getStatus();
    this.emit('change', status);
    return status;
  }

  public resume(by: 'host' | 'phone' | 'system', now = Date.now()): ControlStatus {
    if (this.state === 'quit') return this.getStatus();
    this.state = 'active';
    this.lastSyntheticInputAt = Math.max(this.lastSyntheticInputAt, now);
    this.syntheticCutoffAt = Math.max(this.syntheticCutoffAt, now + this.handoffGraceMs);
    this.syntheticVersion += 1;
    this.updatedAt = new Date().toISOString();
    this.updatedBy = by;
    const status = this.getStatus();
    this.emit('change', status);
    return status;
  }

  public quit(by: 'host' | 'phone' | 'system'): ControlStatus {
    this.state = 'quit';
    this.updatedAt = new Date().toISOString();
    this.updatedBy = by;
    this.stopIdleMonitor();
    const status = this.getStatus();
    this.emit('change', status);
    this.emit('quit', status);
    return status;
  }

  /**
   * Records the latest OS HID idle reading for informational telemetry only.
   * Local Mac keyboard/mouse activity MUST NEVER change control state, flip humanActive,
   * disable effectiveActing, or emit a control state change. Only explicit Pause / Resume
   * / Quit actions alter control state.
   */
  public updateIdleSeconds(
    idleSeconds: number,
    _now = Date.now(),
    _options: IdleUpdateOptions = {},
  ): ControlStatus {
    const safeIdle = Number.isFinite(idleSeconds) ? Math.max(0, idleSeconds) : 999;
    this.humanIdleSeconds = safeIdle;
    // Still reap stale external lease files on periodic ticks so .synthetic-activity stays tidy
    this.inspectExternalSyntheticActivity();
    return this.getStatus();
  }

  public startIdleMonitor(sampler: IdleSampler, intervalMs = 1500): void {
    this.stopIdleMonitor();
    let polling = false;
    this.idleTimer = setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const sampleStartedAt = Date.now();
        const preExt = this.inspectExternalSyntheticActivity();
        const suppressedAtStart =
          this.activeSyntheticActions > 0 || preExt.inFlight || sampleStartedAt < this.syntheticCutoffAt;
        const versionAtStart = this.syntheticVersion;

        const sec = await sampler.getIdleSeconds();
        const sampleEndedAt = Date.now();
        const postExt = this.inspectExternalSyntheticActivity();
        const tainted =
          suppressedAtStart ||
          this.activeSyntheticActions > 0 ||
          postExt.inFlight ||
          this.syntheticVersion !== versionAtStart;

        this.updateIdleSeconds(sec, sampleEndedAt, { sampleStartedAt, tainted });
      } catch {
        // Ignore transient HID query errors
      } finally {
        polling = false;
      }
    }, intervalMs);
  }

  public stopIdleMonitor(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  public assertCanAct(): void {
    if (this.state === 'quit') {
      throw new ControlStateError('QUIT', 'Steward host is quitting; all actions are blocked.');
    }
    if (this.state === 'paused') {
      throw new ControlStateError(
        'PAUSED',
        'Steward is paused (read-only mode). Resume Steward to click, type, or change apps.',
      );
    }
  }
}
