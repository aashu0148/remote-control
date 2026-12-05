import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ScheduleItem } from '@steward/shared';
import type { StewardPaths } from './config.js';

function matchCronField(field: string, value: number): boolean {
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '*') return true;
    if (trimmed.startsWith('*/')) {
      const step = Number(trimmed.slice(2));
      if (step > 0 && value % step === 0) return true;
      continue;
    }
    if (trimmed.includes('-')) {
      const [lo, hi] = trimmed.split('-').map(Number);
      if (!Number.isNaN(lo) && !Number.isNaN(hi) && value >= lo && value <= hi) return true;
      continue;
    }
    if (Number(trimmed) === value) return true;
  }
  return false;
}

export function matchesCronExpression(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const [min, hour, dom, month, dow] = fields;
  return (
    matchCronField(min, date.getMinutes()) &&
    matchCronField(hour, date.getHours()) &&
    matchCronField(dom, date.getDate()) &&
    matchCronField(month, date.getMonth() + 1) &&
    matchCronField(dow, date.getDay())
  );
}

/**
 * Computes the next matching Date for a 5-field cron expression after `from` (scanning up to 31 days).
 */
export function computeNextCronDate(expr: string, from = new Date()): Date | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const maxSteps = 31 * 24 * 60;
  for (let i = 0; i < maxSteps; i++) {
    if (matchesCronExpression(expr, cursor)) {
      return new Date(cursor.getTime());
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}

export function computeScheduleNextRunAt(item: Pick<ScheduleItem, 'enabled' | 'kind' | 'runAt' | 'cron'>, now = new Date()): string | undefined {
  if (!item.enabled) return undefined;
  if (item.kind === 'once') {
    return item.runAt;
  }
  if (item.kind === 'cron' && item.cron) {
    return computeNextCronDate(item.cron, now)?.toISOString();
  }
  return undefined;
}

export class StewardScheduler {
  private readonly paths: StewardPaths;
  private items: ScheduleItem[] = [];
  private timer: NodeJS.Timeout | null = null;
  private lastMinuteKey = '';
  private readonly onTrigger: (item: ScheduleItem) => Promise<string>;
  private readonly onReviewDue: () => Promise<void>;
  private readonly onChange?: (items: ScheduleItem[]) => void;
  private reviewCadenceDays: number;
  private reviewHour: number;
  private lastReviewAtMs = 0;

  constructor(
    paths: StewardPaths,
    onTrigger: (item: ScheduleItem) => Promise<string>,
    onReviewDue: () => Promise<void>,
    reviewCadenceDays = 3,
    reviewHour = 4,
    onChange?: (items: ScheduleItem[]) => void,
  ) {
    this.paths = paths;
    this.onTrigger = onTrigger;
    this.onReviewDue = onReviewDue;
    this.reviewCadenceDays = reviewCadenceDays;
    this.reviewHour = reviewHour;
    this.onChange = onChange;
  }

  private get evolutionStatePath(): string {
    return path.join(this.paths.homeDir, 'evolution-state.json');
  }

  private withNextRun(item: ScheduleItem, now = new Date()): ScheduleItem {
    return {
      ...item,
      nextRunAt: computeScheduleNextRunAt(item, now),
    };
  }

  public async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.paths.schedulesPath, 'utf8');
      const parsed = JSON.parse(raw) as ScheduleItem[];
      this.items = Array.isArray(parsed) ? parsed.map((i) => this.withNextRun(i)) : [];
    } catch {
      this.items = [];
    }
    try {
      const rawState = await fs.readFile(this.evolutionStatePath, 'utf8');
      const parsed = JSON.parse(rawState) as { lastReviewAtMs?: number };
      if (typeof parsed.lastReviewAtMs === 'number') {
        this.lastReviewAtMs = parsed.lastReviewAtMs;
      }
    } catch {
      this.lastReviewAtMs = 0;
    }
  }

  private async save(): Promise<void> {
    await fs.writeFile(this.paths.schedulesPath, JSON.stringify(this.items, null, 2) + '\n', 'utf8');
    this.onChange?.(this.list());
  }

  public list(): ScheduleItem[] {
    const now = new Date();
    return this.items.map((i) => this.withNextRun(i, now));
  }

  public get(id: string): ScheduleItem | undefined {
    const found = this.items.find((i) => i.id === id);
    return found ? this.withNextRun(found) : undefined;
  }

  public async add(input: {
    label: string;
    prompt: string;
    kind: 'once' | 'cron';
    runAt?: string;
    cron?: string;
    taskId?: string;
  }): Promise<ScheduleItem> {
    const base: ScheduleItem = {
      id: `sch_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      label: input.label,
      prompt: input.prompt,
      kind: input.kind,
      runAt: input.runAt,
      cron: input.cron,
      enabled: true,
      createdAt: new Date().toISOString(),
      taskId: input.taskId,
    };
    const item = this.withNextRun(base);
    this.items.push(item);
    await this.save();
    return item;
  }

  public async update(
    id: string,
    patch: {
      label?: string;
      prompt?: string;
      kind?: 'once' | 'cron';
      runAt?: string;
      cron?: string;
      enabled?: boolean;
    },
  ): Promise<ScheduleItem | null> {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx === -1) return null;
    const prev = this.items[idx];
    const next: ScheduleItem = this.withNextRun({
      ...prev,
      ...(patch.label !== undefined ? { label: patch.label.trim() || prev.label } : {}),
      ...(patch.prompt !== undefined ? { prompt: patch.prompt.trim() || prev.prompt } : {}),
      ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
      ...(patch.runAt !== undefined ? { runAt: patch.runAt } : {}),
      ...(patch.cron !== undefined ? { cron: patch.cron } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    });
    this.items[idx] = next;
    await this.save();
    return next;
  }

  public async runNow(id: string): Promise<ScheduleItem | null> {
    const item = this.items.find((i) => i.id === id);
    if (!item) return null;
    item.lastRunAt = new Date().toISOString();
    try {
      item.lastResult = await this.onTrigger(item);
    } catch (err) {
      item.lastResult = `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
    const updated = this.withNextRun(item);
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx !== -1) this.items[idx] = updated;
    await this.save();
    return updated;
  }

  public async remove(id: string): Promise<boolean> {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.id !== id);
    if (this.items.length !== before) {
      await this.save();
      return true;
    }
    return false;
  }

  public async tick(now = new Date()): Promise<ScheduleItem[]> {
    const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    const fired: ScheduleItem[] = [];

    // 1. Built-in 3-day self-evolution review at quiet hour (default 04:00), persisted across reboots
    // Runs anywhere inside the reviewHour window once cadenceDays have elapsed (so a 04:00 reboot never skips it).
    const cadenceMs = this.reviewCadenceDays * 86400_000 - 3600_000;
    const dueByCadence =
      this.lastReviewAtMs === 0
        ? Math.floor(now.getTime() / 86400_000) % this.reviewCadenceDays === 0
        : now.getTime() - this.lastReviewAtMs >= cadenceMs;

    if (now.getHours() === this.reviewHour && dueByCadence) {
      this.lastReviewAtMs = now.getTime();
      await fs
        .writeFile(
          this.evolutionStatePath,
          JSON.stringify({ lastReviewAtMs: this.lastReviewAtMs, lastReviewAt: now.toISOString() }, null, 2) + '\n',
          'utf8',
        )
        .catch(() => undefined);
      await this.onReviewDue().catch(() => undefined);
    }

    // 2. User reminders & scheduled checks
    for (const item of this.items) {
      if (!item.enabled) continue;
      let shouldFire = false;
      if (item.kind === 'once' && item.runAt) {
        if (new Date(item.runAt).getTime() <= now.getTime()) {
          shouldFire = true;
        }
      } else if (item.kind === 'cron' && item.cron && this.lastMinuteKey !== minuteKey) {
        if (matchesCronExpression(item.cron, now)) {
          shouldFire = true;
        }
      }

      if (shouldFire) {
        item.lastRunAt = now.toISOString();
        if (item.kind === 'once') {
          item.enabled = false;
        }
        try {
          item.lastResult = await this.onTrigger(item);
        } catch (err) {
          item.lastResult = `Error: ${err instanceof Error ? err.message : String(err)}`;
        }
        item.nextRunAt = computeScheduleNextRunAt(item, now);
        fired.push(item);
      }
    }

    this.lastMinuteKey = minuteKey;
    if (fired.length > 0) {
      await this.save();
    }
    return fired;
  }

  public start(intervalMs = 20_000): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
