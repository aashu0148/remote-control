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

export class StewardScheduler {
  private readonly paths: StewardPaths;
  private items: ScheduleItem[] = [];
  private timer: NodeJS.Timeout | null = null;
  private lastMinuteKey = '';
  private readonly onTrigger: (item: ScheduleItem) => Promise<string>;
  private readonly onReviewDue: () => Promise<void>;
  private reviewCadenceDays: number;
  private reviewHour: number;
  private lastReviewAtMs = 0;

  constructor(
    paths: StewardPaths,
    onTrigger: (item: ScheduleItem) => Promise<string>,
    onReviewDue: () => Promise<void>,
    reviewCadenceDays = 3,
    reviewHour = 4,
  ) {
    this.paths = paths;
    this.onTrigger = onTrigger;
    this.onReviewDue = onReviewDue;
    this.reviewCadenceDays = reviewCadenceDays;
    this.reviewHour = reviewHour;
  }

  private get evolutionStatePath(): string {
    return path.join(this.paths.homeDir, 'evolution-state.json');
  }

  public async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.paths.schedulesPath, 'utf8');
      this.items = JSON.parse(raw) as ScheduleItem[];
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
  }

  public list(): ScheduleItem[] {
    return [...this.items];
  }

  public async add(input: {
    label: string;
    prompt: string;
    kind: 'once' | 'cron';
    runAt?: string;
    cron?: string;
  }): Promise<ScheduleItem> {
    const item: ScheduleItem = {
      id: `sch_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
      label: input.label,
      prompt: input.prompt,
      kind: input.kind,
      runAt: input.runAt,
      cron: input.cron,
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    this.items.push(item);
    await this.save();
    return item;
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
