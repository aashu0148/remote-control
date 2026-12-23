import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import type { AuditAndJournalStore } from './audit.js';
import type { ControlManager } from './control.js';

export interface MidTurnApprovalInput {
  channel?: string;
  toolName: string;
  targetSummary: string;
  reasons: string[];
  timeoutMs?: number;
}

export interface MidTurnApprovalOutcome {
  approved: boolean;
  confirmationId?: string;
  autoApprovedFromSession?: boolean;
  reason?: 'approved' | 'denied' | 'timeout' | 'paused';
}

function makeApprovalFingerprint(channel: string, toolName: string, targetSummary: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${channel}|${toolName}|${targetSummary.trim()}`)
    .digest('hex')
    .slice(0, 20);
  return `${channel}:${hash}`;
}

/**
 * Bridges mid-turn `steward-tool-guard.mjs` `PreToolUse` blocks to live phone confirmation
 * cards + Web Push notifications so Steward can request 1-tap approval and finish complex
 * workarounds mid-turn instead of hitting a dead-end exit code 2.
 */
export class ToolApprovalBridge {
  private readonly store: AuditAndJournalStore;
  private readonly control: ControlManager;
  private readonly onPushNotify?: (title: string, body: string, channel?: string) => void;
  private readonly approvedFingerprints = new Map<string, number>(); // fingerprint -> expiresAtMs
  private readonly pendingWaiters = new Set<() => void>();

  constructor(
    store: AuditAndJournalStore,
    control: ControlManager,
    options: {
      onPushNotify?: (title: string, body: string, channel?: string) => void;
    } = {},
  ) {
    this.store = store;
    this.control = control;
    this.onPushNotify = options.onPushNotify;
  }

  public async requestApproval(input: MidTurnApprovalInput): Promise<MidTurnApprovalOutcome> {
    if (!this.control.getStatus().effectiveActing) {
      return { approved: false, reason: 'paused' };
    }

    const channel = input.channel?.trim() || 'general';
    const fp = makeApprovalFingerprint(channel, input.toolName, input.targetSummary);
    const now = Date.now();
    const cachedExpiry = this.approvedFingerprints.get(fp);
    if (cachedExpiry && cachedExpiry > now) {
      return { approved: true, autoApprovedFromSession: true, reason: 'approved' };
    }

    const timeoutMs = Math.max(500, Math.min(120_000, input.timeoutMs ?? 80_000));

    return new Promise<MidTurnApprovalOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: MidTurnApprovalOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingWaiters.delete(abortWaiter);
        resolve(outcome);
      };

      const conf = this.store.createConfirmation({
        kind: 'destructive_action',
        title: `Allow ${input.toolName} action?`,
        description: `Steward needs approval mid-task on ${channel}: ${input.reasons[0] ?? input.targetSummary.slice(0, 120)}`,
        commandOrTarget: input.targetSummary.slice(0, 400),
        riskReasons: input.reasons.length > 0 ? input.reasons : ['Guarded action outside standard project roots'],
        metadata: {
          midTurnToolApproval: true,
          channel,
          toolName: input.toolName,
        },
        onApprove: async () => {
          // Cache exact command/path approval on this channel for 15 minutes so retries don't double-prompt
          this.approvedFingerprints.set(fp, Date.now() + 15 * 60_000);
          finish({ approved: true, confirmationId: conf.id, reason: 'approved' });
        },
        onDeny: async () => {
          finish({ approved: false, confirmationId: conf.id, reason: 'denied' });
        },
      });

      const abortWaiter = () => {
        this.store.autoResolveConfirmation(conf.id, 'Cancelled or timed out before approval');
        finish({ approved: false, confirmationId: conf.id, reason: 'timeout' });
      };
      this.pendingWaiters.add(abortWaiter);

      const timer = setTimeout(abortWaiter, timeoutMs);
      timer.unref?.();

      this.onPushNotify?.(
        `Allow ${input.toolName}?`,
        `${input.reasons[0] ?? input.targetSummary.slice(0, 100)}`,
        channel,
      );
    });
  }

  public cancelAllPending(): void {
    for (const abort of [...this.pendingWaiters]) {
      abort();
    }
    this.pendingWaiters.clear();
  }
}

export function isChildStillAlive(child: Pick<ChildProcess, 'exitCode' | 'signalCode'>): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/**
 * Terminates a spawned CLI process and its entire POSIX process group (`-pid`),
 * escalating `SIGTERM` -> `SIGKILL` after `graceMs` even when the child traps `SIGTERM`
 * (avoiding Node's `child.killed === true` trap).
 */
export function terminateProcessTree(
  child: ChildProcess,
  options: { graceMs?: number; useProcessGroup?: boolean } = {},
): () => void {
  const graceMs = Math.max(50, options.graceMs ?? 2500);
  const pid = child.pid;
  const canKillGroup = Boolean(options.useProcessGroup && process.platform !== 'win32' && pid && pid > 0);

  const sendSignal = (sig: NodeJS.Signals) => {
    if (canKillGroup && pid) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Fall through to direct child signal if not a process group leader
      }
    }
    try {
      child.kill(sig);
    } catch {
      // already exited
    }
  };

  if (isChildStillAlive(child)) {
    sendSignal('SIGTERM');
  }

  const timer = setTimeout(() => {
    if (isChildStillAlive(child)) {
      sendSignal('SIGKILL');
    }
  }, graceMs);
  timer.unref?.();

  const clear = () => clearTimeout(timer);
  child.once('exit', clear);
  return clear;
}
