import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AuditEntry, ConfirmationRequest, ControlState } from '@steward/shared';
import type { StewardPaths } from './config.js';

export interface JournalRecord {
  id: string;
  timestamp: string;
  request: string;
  channel: string;
  intent: string;
  steps: string[];
  skillsUsed: string[];
  outcome: 'ok' | 'error' | 'blocked' | 'pending_confirmation';
  summary: string;
  durationMs: number;
}

export class AuditAndJournalStore extends EventEmitter {
  private readonly paths: StewardPaths;
  private readonly confirmations = new Map<string, ConfirmationRequest>();
  private readonly pendingCallbacks = new Map<string, {
    onApprove?: () => Promise<void>;
    onDeny?: () => Promise<void>;
  }>();

  constructor(paths: StewardPaths) {
    super();
    this.paths = paths;
  }

  public async logAudit(input: {
    actor: AuditEntry['actor'];
    action: string;
    target?: string;
    summary: string;
    details?: Record<string, unknown>;
    outcome: AuditEntry['outcome'];
    controlState: ControlState;
    screenshots?: AuditEntry['screenshots'];
  }): Promise<AuditEntry> {
    const entry: AuditEntry = {
      id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...input,
    };
    await fs.mkdir(this.paths.auditDir, { recursive: true });
    await fs.appendFile(this.paths.auditLogPath, JSON.stringify(entry) + '\n', 'utf8');
    this.emit('audit', entry);
    return entry;
  }

  public async readAuditLog(limit = 150, actorFilter?: string): Promise<AuditEntry[]> {
    try {
      const content = await fs.readFile(this.paths.auditLogPath, 'utf8');
      const lines = content.trim().split('\n').filter(Boolean);
      const parsed: AuditEntry[] = [];
      for (let i = lines.length - 1; i >= 0 && parsed.length < limit; i--) {
        try {
          const item = JSON.parse(lines[i]) as AuditEntry;
          if (!actorFilter || item.actor === actorFilter) {
            parsed.push(item);
          }
        } catch {
          // skip corrupt line
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }

  public async logJournal(record: Omit<JournalRecord, 'id' | 'timestamp'> & { timestamp?: string }): Promise<JournalRecord> {
    const ts = record.timestamp ?? new Date().toISOString();
    const day = ts.slice(0, 10);
    const full: JournalRecord = {
      id: `jrn_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: ts,
      request: record.request,
      channel: record.channel,
      intent: record.intent,
      steps: record.steps,
      skillsUsed: record.skillsUsed,
      outcome: record.outcome,
      summary: record.summary,
      durationMs: record.durationMs,
    };
    await fs.mkdir(this.paths.journalDir, { recursive: true });
    const filePath = path.join(this.paths.journalDir, `${day}.jsonl`);
    await fs.appendFile(filePath, JSON.stringify(full) + '\n', 'utf8');
    return full;
  }

  public async appendWorkingMemory(note: string): Promise<void> {
    const ts = new Date().toISOString();
    const line = `- [${ts}] ${note.replace(/\n+/g, ' ').trim()}\n`;
    await fs.appendFile(this.paths.workingMemoryPath, line, 'utf8');
  }

  public createConfirmation(input: {
    kind: ConfirmationRequest['kind'];
    title: string;
    description: string;
    commandOrTarget: string;
    riskReasons: string[];
    metadata?: Record<string, unknown>;
    onApprove?: () => Promise<void>;
    onDeny?: () => Promise<void>;
  }): ConfirmationRequest {
    const req: ConfirmationRequest = {
      id: `cnf_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      createdAt: new Date().toISOString(),
      kind: input.kind,
      title: input.title,
      description: input.description,
      commandOrTarget: input.commandOrTarget,
      riskReasons: input.riskReasons,
      status: 'pending',
      metadata: input.metadata,
    };
    this.confirmations.set(req.id, req);
    if (input.onApprove || input.onDeny) {
      this.pendingCallbacks.set(req.id, { onApprove: input.onApprove, onDeny: input.onDeny });
    }
    this.emit('confirmation', req);
    return req;
  }

  public listConfirmations(onlyPending = false): ConfirmationRequest[] {
    const list = Array.from(this.confirmations.values());
    return onlyPending ? list.filter((c) => c.status === 'pending') : list;
  }

  public getConfirmation(id: string): ConfirmationRequest | undefined {
    return this.confirmations.get(id);
  }

  public async resolveConfirmation(id: string, approve: boolean): Promise<ConfirmationRequest | null> {
    const req = this.confirmations.get(id);
    if (!req || req.status !== 'pending') return null;
    req.status = approve ? 'approved' : 'denied';
    req.resolvedAt = new Date().toISOString();
    const cb = this.pendingCallbacks.get(id);
    this.pendingCallbacks.delete(id);
    if (approve && cb?.onApprove) {
      await cb.onApprove();
    } else if (!approve && cb?.onDeny) {
      await cb.onDeny();
    }
    this.emit('confirmation', req);
    return req;
  }
}
