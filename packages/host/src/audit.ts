import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AuditEntry, ConfirmationRequest, ControlState } from '@steward/shared';
import type { StewardPaths } from './config.js';
import {
  isDedicatedIdeApp,
  normalizeRepoPath,
  parseKnownProjectsMarkdown,
  type KnownProjectEntry,
} from './repo-context.js';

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

const MEMORY_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'what', 'can', 'you',
  'are', 'was', 'were', 'not', 'but', 'all', 'any', 'into', 'out', 'about', 'then',
  'need', 'want', 'just', 'like', 'one', 'both', 'some', 'please', 'check', 'run',
  'tell', 'show', 'see', 'get', 'make', 'let', 'okay', 'hey', 'there', 'here',
]);

export class AuditAndJournalStore extends EventEmitter {
  private readonly paths: StewardPaths;
  private readonly confirmations = new Map<string, ConfirmationRequest>();
  private readonly pendingCallbacks = new Map<string, {
    onApprove?: () => Promise<void>;
    onDeny?: () => Promise<void>;
  }>();
  private projectWrite = Promise.resolve();
  private readonly lastProjectSigByPath = new Map<string, string>();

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

  public flushProjectMemory(): Promise<void> {
    return this.projectWrite;
  }

  public async readKnownProjects(): Promise<KnownProjectEntry[]> {
    await this.flushProjectMemory();
    const raw = await fs.readFile(this.paths.projectsMemoryPath, 'utf8').catch(() => '');
    return parseKnownProjectsMarkdown(raw);
  }

  /**
   * Deduplicated upsert of an observed or used project into `memory/projects.md`.
   * Throttled by signature so background window polling never rewrites disk unnecessarily.
   * When `explicit` is false (background polling), never downgrades a remembered dedicated IDE
   * (e.g. "Antigravity IDE") to a generic terminal or non-IDE app.
   */
  public async upsertProjectMemory(input: {
    name: string;
    projectPath: string;
    tool: string;
    branch?: string;
    rootEntries?: string[];
    state?: string;
    explicit?: boolean;
  }): Promise<void> {
    // Inventory reports several windows in one poll. Serialize read/modify/write
    // so sibling observations cannot erase one another or a verified handoff.
    this.projectWrite = this.projectWrite.then(() => this.persistProject(input)).catch(() => undefined);
    return this.projectWrite;
  }

  private async persistProject(input: Parameters<AuditAndJournalStore['upsertProjectMemory']>[0]): Promise<void> {
    const normPath = normalizeRepoPath(input.projectPath);
    if (!normPath) return;
    const sig = `${input.explicit ? 'explicit' : 'obs'}|${input.tool}|${input.branch ?? ''}|${(input.rootEntries ?? []).slice(0, 6).join(',')}|${input.state ?? ''}`;
    if (this.lastProjectSigByPath.get(normPath) === sig) return;

    const stateParts: string[] = [];
    if (input.branch) stateParts.push(`branch=${input.branch}`);
    if (input.rootEntries && input.rootEntries.length > 0) {
      stateParts.push(`root=[${input.rootEntries.slice(0, 8).join(', ')}]`);
    }
    if (input.state) stateParts.push(input.state);
    const stateDesc = stateParts.join('; ') || 'observed open';

    try {
      await fs.mkdir(this.paths.memoryDir, { recursive: true });
      const raw = await fs.readFile(this.paths.projectsMemoryPath, 'utf8').catch(
        () => `# Steward Projects\n\n<!-- Format: - project-name: /path/to/repo | Tool | last known state | updated: ISO -->\n`,
      );
      const lines = raw.split('\n');
      const effectiveTool = input.tool.trim();
      let replaced = false;

      const updated: string[] = [];
      for (const line of lines) {
        const m = line.match(/^- ([^:]+):\s*([^|]+)\|([^|]+)\|([^|]+)(?:\|\s*updated:\s*(.+))?$/);
        if (m && normalizeRepoPath(m[2].trim()) === normPath) {
          const existingTool = m[3].trim();
          if (!input.explicit && existingTool !== effectiveTool && isDedicatedIdeApp(existingTool)) {
            return;
          }
          if (!replaced) {
            replaced = true;
            updated.push(`- ${input.name}: ${normPath} | ${effectiveTool} | ${stateDesc} | updated: ${new Date().toISOString()}`);
          }
          // Skip any duplicate lines for the same normalized path
          continue;
        }
        updated.push(line);
      }

      const newLine = `- ${input.name}: ${normPath} | ${effectiveTool} | ${stateDesc} | updated: ${new Date().toISOString()}`;
      if (!replaced) {
        const trimmed = updated.join('\n').trimEnd();
        await fs.writeFile(this.paths.projectsMemoryPath, `${trimmed}\n${newLine}\n`, 'utf8');
      } else {
        await fs.writeFile(this.paths.projectsMemoryPath, updated.join('\n').trimEnd() + '\n', 'utf8');
      }
      this.lastProjectSigByPath.set(normPath, sig);
    } catch {
      // ignore disk errors
    }
  }

  public async appendContextMemory(note: string): Promise<void> {
    const clean = note.replace(/[\r\n]+/g, ' ').trim();
    if (!clean || clean.length > 1600) throw new Error('Invalid memory note');
    await fs.mkdir(this.paths.memoryDir, { recursive: true });
    const existing = await fs.readFile(this.paths.contextMemoryPath, 'utf8').catch(err => {
      if (err.code === 'ENOENT') return '';
      throw err;
    });
    if (existing.split('\n').some(line => line.replace(/^- \[\d{4}-\d{2}-\d{2}\] /, '') === clean)) return;
    const prefix = existing ? (existing.endsWith('\n') ? '' : '\n') : '# Steward Long-Term Context\n\n';
    const line = '- [' + new Date().toISOString().slice(0, 10) + '] ' + clean + '\n';
    await fs.appendFile(this.paths.contextMemoryPath, prefix + line, 'utf8');
  }

  /**
   * Retrieves relevant past requests, projects, and outcomes from recent journals & memory
   * matching keywords in the user's current request so Steward remembers ongoing work.
   */
  public async searchRelevantPastWork(query: string, lookbackDays = 14, limit = 8): Promise<string[]> {
    const tokens = Array.from(
      new Set(
        query
          .toLowerCase()
          .split(/[^a-z0-9_./-]+/)
          .filter((t) => t.length >= 3 && !MEMORY_STOPWORDS.has(t)),
      ),
    );
    if (tokens.length === 0) return [];

    const scored: Array<{ score: number; ts: number; line: string }> = [];
    const cutoffMs = Date.now() - lookbackDays * 86_400_000;

    try {
      const files = (await fs.readdir(this.paths.journalDir).catch(() => []))
        .filter((f) => f.endsWith('.jsonl'))
        .sort()
        .slice(-lookbackDays);

      for (const file of files) {
        const raw = await fs.readFile(path.join(this.paths.journalDir, file), 'utf8').catch(() => '');
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue;
          try {
            const rec = JSON.parse(line) as JournalRecord;
            const recMs = new Date(rec.timestamp).getTime();
            if (Number.isFinite(recMs) && recMs < cutoffMs) continue;
            const hay = `${rec.request} ${rec.summary} ${(rec.steps ?? []).join(' ')} ${(rec.skillsUsed ?? []).join(' ')}`.toLowerCase();
            let hits = 0;
            for (const tok of tokens) {
              if (hay.includes(tok)) hits += 1;
            }
            if (hits > 0) {
              const score = hits * 10 + (rec.outcome === 'ok' ? 3 : 0);
              scored.push({
                score,
                ts: Number.isFinite(recMs) ? recMs : 0,
                line: `- [${rec.timestamp.slice(0, 16)}] (${rec.outcome}) "${rec.request.slice(0, 90)}" -> ${rec.summary.replace(/\n+/g, ' ').slice(0, 160)}`,
              });
            }
          } catch {
            // skip corrupt line
          }
        }
      }
    } catch {
      // ignore
    }

    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.ts - a.ts));
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const item of scored) {
      if (deduped.length >= limit) break;
      if (seen.has(item.line)) continue;
      seen.add(item.line);
      deduped.push(item.line);
    }
    return deduped;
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

  /**
   * Quietly resolves a pending confirmation that live state checks proved was already handled
   * directly by the user (without invoking destructive onApprove/onDeny callbacks).
   */
  public autoResolveConfirmation(id: string, note: string): ConfirmationRequest | null {
    const req = this.confirmations.get(id);
    if (!req || req.status !== 'pending') return null;
    req.status = 'expired';
    req.resolvedAt = new Date().toISOString();
    req.metadata = {
      ...(req.metadata ?? {}),
      autoResolved: true,
      resolutionNote: note,
    };
    this.pendingCallbacks.delete(id);
    this.emit('confirmation', req);
    return req;
  }
}
