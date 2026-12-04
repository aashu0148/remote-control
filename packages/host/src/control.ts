import { EventEmitter } from 'node:events';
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

export class ControlManager extends EventEmitter {
  private state: ControlState;
  private startupState: 'active' | 'paused';
  private humanActive = false;
  private humanIdleSeconds = 999;
  private updatedAt = new Date().toISOString();
  private updatedBy: ControlStatus['updatedBy'] = 'system';
  private lastSyntheticInputAt = 0;
  private readonly humanIdleResumeSeconds: number;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(startupState: 'active' | 'paused', humanIdleResumeSeconds = 60) {
    super();
    this.state = startupState;
    this.startupState = startupState;
    this.humanIdleResumeSeconds = humanIdleResumeSeconds;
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
    };
  }

  public getState(): ControlState {
    return this.state;
  }

  public setStartupState(next: 'active' | 'paused'): void {
    this.startupState = next;
    this.emit('change', this.getStatus());
  }

  /**
   * Call immediately before/after Steward emits synthetic keyboard/mouse input
   * so the local human input yield detector never confuses Steward with the user.
   */
  public markSyntheticInput(): void {
    this.lastSyntheticInputAt = Date.now();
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

  public resume(by: 'host' | 'phone' | 'system'): ControlStatus {
    if (this.state === 'quit') return this.getStatus();
    this.state = 'active';
    // Explicitly handing back control clears humanActive yield
    this.humanActive = false;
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
   * Processes a fresh HID idle reading from the host OS.
   * When the user touches the local keyboard or mouse (idle < 2s outside Steward's own
   * synthetic input grace window), Steward immediately yields until idle >= threshold.
   */
  public updateIdleSeconds(idleSeconds: number, now = Date.now()): ControlStatus {
    this.humanIdleSeconds = Math.max(0, idleSeconds);
    const inSyntheticGrace = now - this.lastSyntheticInputAt < 2500;
    const prevHumanActive = this.humanActive;

    if (!inSyntheticGrace && idleSeconds < 2.0) {
      this.humanActive = true;
    } else if (this.humanActive && idleSeconds >= this.humanIdleResumeSeconds) {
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
    this.idleTimer = setInterval(async () => {
      try {
        const sec = await sampler.getIdleSeconds();
        this.updateIdleSeconds(sec);
      } catch {
        // Ignore transient HID query errors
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
