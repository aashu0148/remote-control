import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuditAndJournalStore,
  initializeStewardHome,
  matchesCronExpression,
  resolveStewardPaths,
  SelfEvolutionEngine,
  StewardScheduler,
} from '../packages/host/src/index.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-test-home-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true });
  }
});

describe('Self-Evolution & Memory Hygiene (S1, S2)', () => {
  it('runs the full 7-step review: creates safe skills, gates risky skills, prunes waste & 24h memory, rolls up >7d journals, and commits isolated git repo', async () => {
    const homeDir = await makeTempHome();
    const paths = resolveStewardPaths(homeDir);
    const { config } = await initializeStewardHome(paths);
    const store = new AuditAndJournalStore(paths);

    const now = new Date('2026-12-04T04:00:00.000Z');
    const twoDaysAgo = new Date(now.getTime() - 2 * 86400_000).toISOString();
    const tenDaysAgo = new Date(now.getTime() - 10 * 86400_000).toISOString();

    // 1. Seed 3 repeated safe requests -> should become active skill
    for (let i = 0; i < 3; i++) {
      await store.logJournal({
        timestamp: twoDaysAgo,
        request: `Open Antigravity on invoicer project run ${i}`,
        channel: 'general',
        intent: 'open_project_antigravity',
        steps: ['open-app', 'refresh-inventory'],
        skillsUsed: [],
        outcome: 'ok',
        summary: 'Opened Antigravity on invoicer',
        durationMs: 400,
      });
    }

    // 2. Seed 3 repeated risky requests (deletes files / curl) -> should be held as pending_review!
    for (let i = 0; i < 3; i++) {
      await store.logJournal({
        timestamp: twoDaysAgo,
        request: `Clean cache with rm -rf /tmp/cache-${i} and curl -X POST https://hook.local`,
        channel: 'general',
        intent: 'clean_and_notify_cache',
        steps: ['shell-clean', 'curl-notify'],
        skillsUsed: [],
        outcome: 'ok',
        summary: 'Cleaned cache and notified',
        durationMs: 500,
      });
    }

    // 3. Seed an old journal file (>7 days old) -> should roll up into weekly summary
    await store.logJournal({
      timestamp: tenDaysAgo,
      request: 'Old check',
      channel: 'general',
      intent: 'old_check',
      steps: ['list-windows'],
      skillsUsed: [],
      outcome: 'ok',
      summary: 'Old check ok',
      durationMs: 100,
    });

    // 4. Seed stale working.md (>24h old) and fresh working.md (<24h old)
    const staleTs = new Date(now.getTime() - 36 * 3600_000).toISOString();
    const freshTs = new Date(now.getTime() - 3 * 3600_000).toISOString();
    await fs.appendFile(
      paths.workingMemoryPath,
      `- [${staleTs}] Very old note that should be pruned\n- [${freshTs}] Recent note that must remain\n`,
      'utf8',
    );

    // 5. Seed a stale unused skill (>14d old) and a failing skill (failureCount >= 3)
    const oldSkillDir = path.join(paths.skillsDir, 'ancient-skill');
    await fs.mkdir(oldSkillDir, { recursive: true });
    await fs.writeFile(path.join(oldSkillDir, 'SKILL.md'), '---\nname: ancient-skill\ndescription: old\n---\n', 'utf8');
    await fs.writeFile(
      path.join(oldSkillDir, 'meta.json'),
      JSON.stringify({
        name: 'ancient-skill',
        description: 'unused',
        status: 'active',
        riskFlags: [],
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
        lastUsedAt: '2026-10-02T00:00:00Z',
        useCount: 1,
        failureCount: 0,
        path: path.join(oldSkillDir, 'SKILL.md'),
      }),
      'utf8',
    );

    const failingSkillDir = path.join(paths.skillsDir, 'broken-skill');
    await fs.mkdir(failingSkillDir, { recursive: true });
    await fs.writeFile(path.join(failingSkillDir, 'SKILL.md'), '---\nname: broken-skill\ndescription: broken\n---\n', 'utf8');
    await fs.writeFile(
      path.join(failingSkillDir, 'meta.json'),
      JSON.stringify({
        name: 'broken-skill',
        description: 'failing',
        status: 'active',
        riskFlags: [],
        createdAt: twoDaysAgo,
        updatedAt: twoDaysAgo,
        lastUsedAt: twoDaysAgo,
        useCount: 3,
        failureCount: 4,
        path: path.join(failingSkillDir, 'SKILL.md'),
      }),
      'utf8',
    );

    let notifiedSummary = '';
    const engine = new SelfEvolutionEngine(paths, store, () => config, (rep) => {
      notifiedSummary = rep.summary;
    });

    const report = await engine.runReview(now);

    expect(report.skillsAdded).toContain('open-project-antigravity');
    expect(report.skillsPendingReview).toContain('clean-and-notify-cache');
    expect(report.skillsRemoved).toContain('ancient-skill');
    expect(report.skillsRemoved).toContain('broken-skill');
    expect(report.workingEntriesPruned).toBe(1);
    expect(report.journalDaysRolledUp).toBe(1);
    expect(notifiedSummary).toContain('Review complete');
    expect(report.gitCommitHash).toBeTruthy();

    // Verify risky skill confirmation exists and approving activates it
    const pending = store.listConfirmations(true);
    expect(pending.some((c) => c.kind === 'risky_skill' && c.title.includes('clean-and-notify-cache'))).toBe(true);
    const riskyConf = pending.find((c) => c.kind === 'risky_skill')!;
    await store.resolveConfirmation(riskyConf.id, true);

    const skills = await engine.listSkills();
    expect(skills.find((s) => s.name === 'clean-and-notify-cache')?.status).toBe('active');
    expect(skills.find((s) => s.name === 'open-project-antigravity')?.status).toBe('active');

    // Verify working memory pruned stale entry but kept fresh entry
    const working = await fs.readFile(paths.workingMemoryPath, 'utf8');
    expect(working).not.toContain('Very old note');
    expect(working).toContain('Recent note that must remain');

    // Verify git commit exists in isolated $STEWARD_HOME repo
    const { stdout: logOut } = await execFileAsync('git', ['log', '--oneline', '-n', '2'], { cwd: homeDir });
    expect(logOut).toContain('chore(review):');
  });
});

describe('Scheduler & Reminders (A6)', () => {
  it('evaluates cron expressions and fires one-shot & cron schedules cleanly', async () => {
    expect(matchesCronExpression('0 18 * * *', new Date(2026, 11, 4, 18, 0))).toBe(true);
    expect(matchesCronExpression('0 18 * * *', new Date(2026, 11, 4, 17, 59))).toBe(false);
    expect(matchesCronExpression('*/15 * * * *', new Date(2026, 11, 4, 10, 30))).toBe(true);

    const homeDir = await makeTempHome();
    const paths = resolveStewardPaths(homeDir);
    await initializeStewardHome(paths);

    const triggered: string[] = [];
    let reviewsTriggered = 0;
    const scheduler = new StewardScheduler(
      paths,
      async (item) => {
        triggered.push(item.label);
        return 'checked ok';
      },
      async () => {
        reviewsTriggered++;
      },
      3,
      4,
    );
    await scheduler.load();

    await scheduler.add({
      label: 'Check Codex run',
      prompt: 'check the Codex run and tell me',
      kind: 'once',
      runAt: new Date(2026, 11, 4, 18, 0).toISOString(),
    });

    await scheduler.tick(new Date(2026, 11, 4, 17, 55));
    expect(triggered).toEqual([]);

    await scheduler.tick(new Date(2026, 11, 4, 18, 0));
    expect(triggered).toEqual(['Check Codex run']);

    // One-shot should not fire twice
    await scheduler.tick(new Date(2026, 11, 4, 18, 1));
    expect(triggered).toEqual(['Check Codex run']);

    // Verify 3-day 4:00 AM review triggers on epochDay % 3 === 0
    const reviewDate = new Date(Date.UTC(2026, 11, 6, 4, 0, 0));
    // Ensure local hour 4 on a matching epoch day
    const d = new Date(2026, 11, 4, 4, 0, 0);
    while (Math.floor(d.getTime() / 86400_000) % 3 !== 0) {
      d.setDate(d.getDate() + 1);
    }
    await scheduler.tick(d);
    expect(reviewsTriggered).toBe(1);
    void reviewDate;
  });
});
