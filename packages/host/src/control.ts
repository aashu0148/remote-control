import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { ControlState, ControlStatus } from '@steward/shared';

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
   * When true (default), real physical keyboard/mouse input at the host yields control
   * (humanActive = true) until idle >= humanIdleResumeSeconds or explicit handoff.
   * When false, control only changes manually (Pause / Resume / Take Back / Hand Off).
   */
  autoYieldOnHumanInput?: boolean;
  /**
   * Milliseconds after any Steward synthetic OS action completes during which OS idle
   * readings (and any events inferred to have occurred within this window) are ignored.
   */
  syntheticGraceMs?: number;
  /**
   * Milliseconds after an explicit control handoff (`resume`) during which prior or
   * settling host input will not bounce control back to the laptop.
   */
  handoffGraceMs?: number;
  /**
   * Idle threshold in seconds below which real physical host input marks humanActive = true.
   */
  humanActiveThresholdSeconds?: number;
  /**
   * Optional filesystem directory (`$STEWARD_HOME/.synthetic-activity`) where out-of-process
   * scripts (`steward-os.sh`, `steward-tool-guard.mjs`) write in-flight lease files and
   * last-action timestamps so Claude CLI subprocess automation never trips humanActive.
   */
  syntheticActivityDir?: string;
}

export interface IdleUpdateOptions {
  sampleStartedAt?: number;
  tainted?: boolean;
}

const DEFAULT_SYNTHETIC_GRACE_MS = 4000;
const DEFAULT_HANDOFF_GRACE_MS = 4500;
const DEFAULT_HUMAN_ACTIVE_THRESHOLD_SECONDS = 2.0;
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
  private autoYieldOnHumanInput: boolean;
  private humanActive = false;
  private humanIdleSeconds = 999;
  private updatedAt = new Date().toISOString();
  private updatedBy: ControlStatus['updatedBy'] = 'system';
  private activeSyntheticActions = 0;
  private lastSyntheticInputAt = 0;
  private syntheticCutoffAt = 0;
  private syntheticVersion = 0;
  private readonly humanIdleResumeSeconds: number;
  private readonly syntheticGraceMs: number;
  private readonly handoffGraceMs: number;
  private readonly humanActiveThresholdSeconds: number;
  private readonly syntheticActivityDir?: string;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    startupState: 'active' | 'paused',
    humanIdleResumeSeconds = 60,
    options: ControlManagerOptions = {},
  ) {
    super();
    this.state = startupState;
    this.startupState = startupState;
    this.humanIdleResumeSeconds = humanIdleResumeSeconds;
    this.autoYieldOnHumanInput = options.autoYieldOnHumanInput ?? true;
    this.syntheticGraceMs = Math.max(0, options.syntheticGraceMs ?? DEFAULT_SYNTHETIC_GRACE_MS);
    this.handoffGraceMs = Math.max(this.syntheticGraceMs, options.handoffGraceMs ?? DEFAULT_HANDOFF_GRACE_MS);
    this.humanActiveThresholdSeconds = Math.max(
      0.1,
      options.humanActiveThresholdSeconds ?? DEFAULT_HUMAN_ACTIVE_THRESHOLD_SECONDS,
    );
    this.syntheticActivityDir = options.syntheticActivityDir;
  }

  public getStatus(): ControlStatus {
    return {
      state: this.state,
      humanActive: this.humanActive,
      humanIdleSeconds: Math.round(this.humanIdleSeconds),
      effectiveActing: this.state === 'active' && !this.humanActive,
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
      startupState: this.startupState,
      autoYieldOnHumanInput: this.autoYieldOnHumanInput,
    };
  }

  public getState(): ControlState {
    return this.state;
  }

  public isAutoYieldEnabled(): boolean {
    return this.autoYieldOnHumanInput;
  }

  public setStartupState(next: 'active' | 'paused'): void {
    this.startupState = next;
    this.emit('change', this.getStatus());
  }

  public setAutoYieldOnHumanInput(enabled: boolean): ControlStatus {
    const prevEnabled = this.autoYieldOnHumanInput;
    const prevHumanActive = this.humanActive;
    this.autoYieldOnHumanInput = enabled;
    if (!enabled && this.humanActive) {
      this.humanActive = false;
      this.updatedAt = new Date().toISOString();
      this.updatedBy = 'system';
    }
    if (prevEnabled !== enabled || prevHumanActive !== this.humanActive) {
      this.emit('change', this.getStatus());
    }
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
    // Explicitly handing control to Steward clears humanActive yield and opens a handoff
    // grace window so clicks/keys from handing off never immediately bounce control back.
    this.humanActive = false;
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
    this.humanActive = false;
    this.updatedAt = new Date().toISOString();
    this.updatedBy = by;
    this.stopIdleMonitor();
    const status = this.getStatus();
    this.emit('change', status);
    this.emit('quit', status);
    return status;
  }

  /**
   * Processes a fresh physical HID idle reading from the host OS.
   * When auto-yield is enabled and genuine physical input occurs outside Steward's own
   * synthetic action / handoff suppression window, Steward yields until idle >= threshold
   * or the user explicitly hands control back.
   */
  public updateIdleSeconds(
    idleSeconds: number,
    now = Date.now(),
    options: IdleUpdateOptions = {},
  ): ControlStatus {
    const safeIdle = Number.isFinite(idleSeconds) ? Math.max(0, idleSeconds) : 999;
    this.humanIdleSeconds = safeIdle;

    if (this.state === 'quit') {
      return this.getStatus();
    }

    if (!this.autoYieldOnHumanInput) {
      if (this.humanActive) {
        this.humanActive = false;
        this.updatedAt = new Date().toISOString();
        this.updatedBy = 'system';
        this.emit('change', this.getStatus());
      }
      return this.getStatus();
    }

    const ext = this.inspectExternalSyntheticActivity();
    const sampleStartedAt = options.sampleStartedAt ?? now;
    const inferredEventAt = sampleStartedAt - safeIdle * 1000;
    const suppressed =
      Boolean(options.tainted) ||
      this.activeSyntheticActions > 0 ||
      ext.inFlight ||
      now < this.syntheticCutoffAt ||
      inferredEventAt <= this.syntheticCutoffAt;

    const prevHumanActive = this.humanActive;

    if (!suppressed && safeIdle < this.humanActiveThresholdSeconds) {
      this.humanActive = true;
    } else if (this.humanActive && safeIdle >= this.humanIdleResumeSeconds) {
      this.humanActive = false;
    }

    if (prevHumanActive !== this.humanActive) {
      this.updatedAt = new Date().toISOString();
      this.updatedBy = 'idle';
      this.emit('change', this.getStatus());
    }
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
    if (this.humanActive) {
      throw new ControlStateError(
        'HUMAN_ACTIVE',
        'You are currently active at the host keyboard/mouse. Steward has yielded control to avoid fighting over the cursor.',
      );
    }
  }
}
