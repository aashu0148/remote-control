import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  assessSkillRisk,
  expandHome,
  type ReviewReport,
  type SkillMetadata,
  type StewardConfig,
} from '@steward/shared';
import type { AuditAndJournalStore, JournalRecord } from './audit.js';
import type { StewardPaths } from './config.js';
import { autoMineRecipesFromLogs, listSavedRecipes, repairOrDeleteBrokenRecipe } from './recipes.js';

const execFileAsync = promisify(execFile);

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'custom-skill';
}

function getIsoWeekKey(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  const temp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = temp.getUTCDay() || 7;
  temp.setUTCDate(temp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(temp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((temp.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return `${temp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export class SelfEvolutionEngine {
  private readonly paths: StewardPaths;
  private readonly store: AuditAndJournalStore;
  private readonly getConfig: () => StewardConfig;
  private readonly onNotify?: (report: ReviewReport) => void;

  constructor(
    paths: StewardPaths,
    store: AuditAndJournalStore,
    getConfig: () => StewardConfig,
    onNotify?: (report: ReviewReport) => void,
  ) {
    this.paths = paths;
    this.store = store;
    this.getConfig = getConfig;
    this.onNotify = onNotify;
  }

  /**
   * Security invariant: self-edits MUST stay strictly inside $STEWARD_HOME.
   */
  private assertInsideHome(targetPath: string): void {
    const resolvedHome = path.resolve(this.paths.homeDir);
    const resolvedTarget = path.resolve(targetPath);
    if (resolvedTarget !== resolvedHome && !resolvedTarget.startsWith(resolvedHome + path.sep)) {
      throw new Error(`Self-evolution path boundary violation: ${targetPath} is outside ${this.paths.homeDir}`);
    }
  }

  public async listSkills(): Promise<SkillMetadata[]> {
    const skills: SkillMetadata[] = [];
    try {
      const entries = await fs.readdir(this.paths.skillsDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const metaPath = path.join(this.paths.skillsDir, ent.name, 'meta.json');
        const skillMdPath = path.join(this.paths.skillsDir, ent.name, 'SKILL.md');
        try {
          const raw = await fs.readFile(metaPath, 'utf8');
          skills.push(JSON.parse(raw) as SkillMetadata);
        } catch {
          try {
            const md = await fs.readFile(skillMdPath, 'utf8');
            const desc = md.match(/description:\s*(.+)/i)?.[1]?.trim() ?? ent.name;
            const st = await fs.stat(skillMdPath);
            skills.push({
              name: ent.name,
              description: desc,
              status: 'active',
              riskFlags: [],
              createdAt: st.birthtime.toISOString(),
              updatedAt: st.mtime.toISOString(),
              useCount: 0,
              failureCount: 0,
              path: skillMdPath,
            });
          } catch {
            // ignore incomplete dir
          }
        }
      }
    } catch {
      // skills dir empty
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
  }

  public async setSkillStatus(skillName: string, status: SkillMetadata['status']): Promise<SkillMetadata | null> {
    const metaPath = path.join(this.paths.skillsDir, skillName, 'meta.json');
    this.assertInsideHome(metaPath);
    try {
      const meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as SkillMetadata;
      meta.status = status;
      meta.updatedAt = new Date().toISOString();
      await fs.writeFile(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
      await this.commitHome(`chore(evolution): set skill ${skillName} status to ${status}`);
      return meta;
    } catch {
      return null;
    }
  }

  public async listReviews(): Promise<Array<{ filename: string; content: string; createdAt: string }>> {
    const out: Array<{ filename: string; content: string; createdAt: string }> = [];
    try {
      const files = (await fs.readdir(this.paths.reviewsDir)).filter((f) => f.endsWith('.md')).sort().reverse();
      for (const f of files.slice(0, 20)) {
        const full = path.join(this.paths.reviewsDir, f);
        const [content, st] = await Promise.all([fs.readFile(full, 'utf8'), fs.stat(full)]);
        out.push({ filename: f, content, createdAt: st.mtime.toISOString() });
      }
    } catch {
      // none yet
    }
    return out;
  }

  public async readMemoryFiles(): Promise<{ working: string; projects: string }> {
    const [working, projects] = await Promise.all([
      fs.readFile(this.paths.workingMemoryPath, 'utf8').catch(() => ''),
      fs.readFile(this.paths.projectsMemoryPath, 'utf8').catch(() => ''),
    ]);
    return { working, projects };
  }

  private async readRecentJournal(lookbackDays: number, now: Date): Promise<{
    recentRecords: JournalRecord[];
    oldFiles: string[];
  }> {
    const cutoff = now.getTime() - lookbackDays * 86400_000;
    const recentRecords: JournalRecord[] = [];
    const oldFiles: string[] = [];

    const files = (await fs.readdir(this.paths.journalDir).catch(() => [])).filter((f) => f.endsWith('.jsonl'));
    for (const file of files) {
      const dayMatch = file.match(/^(\d{4}-\d{2}-\d{2})\.jsonl$/);
      if (!dayMatch) continue;
      const fileDate = new Date(dayMatch[1] + 'T23:59:59Z').getTime();
      const fullPath = path.join(this.paths.journalDir, file);
      if (fileDate < cutoff) {
        oldFiles.push(fullPath);
        continue;
      }
      const content = await fs.readFile(fullPath, 'utf8').catch(() => '');
      for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        try {
          recentRecords.push(JSON.parse(line) as JournalRecord);
        } catch {
          // ignore malformed line
        }
      }
    }

    return { recentRecords, oldFiles };
  }

  private normalizePatternKey(rec: JournalRecord): string {
    // Cluster by intent + normalized request verb/target (stripping concrete file paths/numbers)
    const normReq = rec.request
      .toLowerCase()
      .replace(/\/[^\s]+/g, '<path>')
      .replace(/\b\d+\b/g, '<n>')
      .replace(/["'`]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
    const stepSig = rec.steps.join('>');
    return `${rec.intent}::${stepSig || normReq}`;
  }

  public async recordSkillUsage(skillNames: string[], succeeded: boolean): Promise<void> {
    if (skillNames.length === 0) return;
    const nowIso = new Date().toISOString();
    for (const rawName of skillNames) {
      const name = slugify(rawName);
      const metaPath = path.join(this.paths.skillsDir, name, 'meta.json');
      try {
        this.assertInsideHome(metaPath);
        const meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as SkillMetadata;
        meta.lastUsedAt = nowIso;
        meta.updatedAt = nowIso;
        if (succeeded) {
          meta.useCount = (meta.useCount ?? 0) + 1;
        } else {
          meta.failureCount = (meta.failureCount ?? 0) + 1;
        }
        await fs.writeFile(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
      } catch {
        // Skill not a self-authored skill directory (e.g. built-in script name)
      }
    }
  }

  private async verifySkill(skillDir: string): Promise<boolean> {
    const mdPath = path.join(skillDir, 'SKILL.md');
    const scriptPath = path.join(skillDir, 'run.sh');
    try {
      const content = await fs.readFile(mdPath, 'utf8');
      if (!content.includes('name:') || !content.includes('description:') || !content.includes('## Steps')) {
        return false;
      }
      // If an optional helper script was generated, syntax-check and dry-run test it once (S2)
      try {
        await fs.access(scriptPath);
        await execFileAsync('bash', ['-n', scriptPath], { timeout: 3000 });
        await execFileAsync('bash', [scriptPath, '--dry-run'], { timeout: 3000 });
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  private async pruneOldScreenshots(maxAgeDays: number, now: Date): Promise<{ count: number; bytes: number }> {
    const cutoff = now.getTime() - maxAgeDays * 86400_000;
    let count = 0;
    let bytes = 0;
    try {
      const files = await fs.readdir(this.paths.screenshotsDir);
      for (const f of files) {
        const full = path.join(this.paths.screenshotsDir, f);
        this.assertInsideHome(full);
        const st = await fs.stat(full).catch(() => null);
        if (st && st.isFile() && st.mtimeMs < cutoff) {
          bytes += st.size;
          await fs.unlink(full).catch(() => undefined);
          count++;
        }
      }
    } catch {
      // screenshots dir empty
    }
    return { count, bytes };
  }

  private async pruneOldMedia(maxAgeDays: number, now: Date): Promise<{ count: number; bytes: number }> {
    const cutoff = now.getTime() - maxAgeDays * 86400_000;
    let count = 0;
    let bytes = 0;
    try {
      const files = await fs.readdir(this.paths.mediaDir);
      for (const f of files) {
        if (f === 'index.json') continue;
        const full = path.join(this.paths.mediaDir, f);
        this.assertInsideHome(full);
        const st = await fs.stat(full).catch(() => null);
        if (st && st.isFile() && st.mtimeMs < cutoff) {
          bytes += st.size;
          await fs.unlink(full).catch(() => undefined);
          count++;
        }
      }
    } catch {
      // media dir empty
    }
    return { count, bytes };
  }

  private async pruneWorkingMemory(maxHours: number, now: Date): Promise<number> {
    const content = await fs.readFile(this.paths.workingMemoryPath, 'utf8').catch(() => '');
    const cutoff = now.getTime() - maxHours * 3600_000;
    const lines = content.split('\n');
    const kept: string[] = [];
    let pruned = 0;

    for (const line of lines) {
      const m = line.match(/^- \[(\d{4}-\d{2}-\d{2}T[^\]]+)\]/);
      if (m) {
        const ts = new Date(m[1]).getTime();
        if (!Number.isNaN(ts) && ts < cutoff) {
          pruned++;
          continue;
        }
      }
      kept.push(line);
    }

    if (pruned > 0) {
      this.assertInsideHome(this.paths.workingMemoryPath);
      await fs.writeFile(this.paths.workingMemoryPath, kept.join('\n'), 'utf8');
    }
    return pruned;
  }

  private async pruneProjectsMemory(now: Date): Promise<number> {
    const content = await fs.readFile(this.paths.projectsMemoryPath, 'utf8').catch(() => '');
    const lines = content.split('\n');
    const keptReversed: string[] = [];
    const seen = new Set<string>();
    let pruned = 0;
    const staleCutoff = now.getTime() - 30 * 86400_000;

    // Iterate bottom-to-top so the NEWEST entry per project wins when deduplicating!
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      const m = line.match(/^- ([^:]+):\s*([^|]+)\|([^|]+)\|([^|]+)(?:\|\s*updated:\s*(.+))?$/);
      if (!m) {
        keptReversed.push(line);
        continue;
      }
      const projName = m[1].trim().toLowerCase();
      const projPath = expandHome(m[2].trim());
      const updatedStr = m[5]?.trim();
      const updatedMs = updatedStr ? new Date(updatedStr).getTime() : now.getTime();

      let existsOnDisk = true;
      if (projPath.startsWith('/')) {
        try {
          await fs.access(projPath);
        } catch {
          existsOnDisk = false;
        }
      }

      if (seen.has(projName) || (!existsOnDisk && updatedMs < staleCutoff)) {
        pruned++;
        continue;
      }
      seen.add(projName);
      keptReversed.push(line);
    }

    if (pruned > 0) {
      this.assertInsideHome(this.paths.projectsMemoryPath);
      await fs.writeFile(this.paths.projectsMemoryPath, keptReversed.reverse().join('\n'), 'utf8');
    }
    return pruned;
  }

  private async rollUpOldJournals(oldFiles: string[]): Promise<number> {
    let rolled = 0;
    const byWeek = new Map<string, string[]>();

    for (const fullPath of oldFiles) {
      this.assertInsideHome(fullPath);
      const basename = path.basename(fullPath, '.jsonl');
      const weekKey = getIsoWeekKey(basename);
      const raw = await fs.readFile(fullPath, 'utf8').catch(() => '');
      const records = raw
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l) as JournalRecord;
          } catch {
            return null;
          }
        })
        .filter((r): r is JournalRecord => r !== null);

      const okCount = records.filter((r) => r.outcome === 'ok').length;
      const errCount = records.filter((r) => r.outcome === 'error').length;
      const topIntents = Array.from(new Set(records.map((r) => r.intent))).slice(0, 5).join(', ');
      const line = `- **${basename}**: ${records.length} requests (${okCount} ok, ${errCount} errors) · intents: ${topIntents || 'none'}`;
      const arr = byWeek.get(weekKey) ?? [];
      arr.push(line);
      byWeek.set(weekKey, arr);

      await fs.unlink(fullPath);
      rolled++;
    }

    for (const [weekKey, lines] of byWeek.entries()) {
      const summaryPath = path.join(this.paths.journalDir, `weekly-${weekKey}.md`);
      this.assertInsideHome(summaryPath);
      const header = `# Weekly Journal Rollup — ${weekKey}\n\n`;
      const existing = await fs.readFile(summaryPath, 'utf8').catch(() => header);
      await fs.writeFile(summaryPath, existing + lines.join('\n') + '\n', 'utf8');
    }

    return rolled;
  }

  private async commitHome(message: string): Promise<string | undefined> {
    try {
      await execFileAsync('git', ['add', '-A'], { cwd: this.paths.homeDir });
      const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], { cwd: this.paths.homeDir });
      if (!statusOut.trim()) return undefined;
      await execFileAsync('git', ['commit', '-m', message], { cwd: this.paths.homeDir });
      const { stdout: sha } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: this.paths.homeDir });
      return sha.trim();
    } catch {
      return undefined;
    }
  }

  public async rollbackLastReview(): Promise<{ ok: boolean; commitHash?: string; message: string }> {
    try {
      const { stdout: countOut } = await execFileAsync('git', ['rev-list', '--count', 'HEAD'], { cwd: this.paths.homeDir });
      if (Number(countOut.trim()) < 2) {
        return { ok: false, message: 'No previous Steward review commit available to roll back to.' };
      }
      await execFileAsync('git', ['reset', '--hard', 'HEAD~1'], { cwd: this.paths.homeDir });
      const { stdout: sha } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: this.paths.homeDir });
      const commitHash = sha.trim();
      await this.store.logAudit({
        actor: 'evolution',
        action: 'evolution_rollback',
        summary: `Rolled back Steward home folder to commit ${commitHash}`,
        outcome: 'ok',
        controlState: 'active',
      });
      return { ok: true, commitHash, message: `Rolled back Steward home folder to commit ${commitHash}.` };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : 'Rollback failed' };
    }
  }

  private extractStepTokens(skillMd: string): Set<string> {
    const lines = skillMd
      .split('\n')
      .filter((l) => /^\d+\.\s+/.test(l.trim()))
      .map((l) => l.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim());
    return new Set(lines);
  }

  private async mergeDuplicateSkills(now: Date): Promise<string[]> {
    const mergedAway: string[] = [];
    const skills = (await this.listSkills()).filter((s) => s.status === 'active');
    const stepSets = new Map<string, Set<string>>();

    for (const s of skills) {
      const md = await fs.readFile(s.path, 'utf8').catch(() => '');
      stepSets.set(s.name, this.extractStepTokens(md));
    }

    const removed = new Set<string>();
    for (let i = 0; i < skills.length; i++) {
      const a = skills[i];
      if (removed.has(a.name)) continue;
      const setA = stepSets.get(a.name);
      if (!setA || setA.size === 0) continue;

      for (let j = i + 1; j < skills.length; j++) {
        const b = skills[j];
        if (removed.has(b.name)) continue;
        const setB = stepSets.get(b.name);
        if (!setB || setB.size === 0) continue;

        let overlap = 0;
        for (const tok of setA) {
          if (setB.has(tok)) overlap++;
        }
        const jaccard = overlap / (setA.size + setB.size - overlap);
        if (jaccard >= 0.7) {
          // Keep the more frequently used skill and merge the duplicate into it
          const [keeper, dup] = a.useCount >= b.useCount ? [a, b] : [b, a];
          const dupDir = path.join(this.paths.skillsDir, dup.name);
          const keeperMetaPath = path.join(this.paths.skillsDir, keeper.name, 'meta.json');
          this.assertInsideHome(dupDir);
          this.assertInsideHome(keeperMetaPath);
          keeper.useCount += dup.useCount;
          keeper.updatedAt = now.toISOString();
          await fs.writeFile(keeperMetaPath, JSON.stringify(keeper, null, 2) + '\n', 'utf8');
          await fs.rm(dupDir, { recursive: true, force: true });
          removed.add(dup.name);
          mergedAway.push(`${dup.name}->${keeper.name}`);
        }
      }
    }
    return mergedAway;
  }

  /**
   * Executes the full 7-step Self-Evolution Review run (S2):
   * 1. Read last 7 days of journal
   * 2. Find repeats (3+ times or repeated manual multi-step sequences)
   * 3. Write/update skills in skills/, self-test once, gate risky skills for review
   * 4. Find waste (unused 14d, repeated failures, stale working.md & projects.md)
   * 5. Prune waste and roll older journals into weekly summaries
   * 6. Commit $STEWARD_HOME to local git repo
   * 7. Emit report & phone notification
   */
  public async runReview(now = new Date()): Promise<ReviewReport> {
    const cfg = this.getConfig().evolution;
    const { recentRecords, oldFiles } = await this.readRecentJournal(cfg.lookbackDays, now);

    // Automatically mine repeated steward-os.sh sequences from traces & audit logs into 1-call recipes,
    // and repair or delete any recipes flagged as broken.
    await autoMineRecipesFromLogs({
      recipesDir: this.paths.recipesDir,
      tracesLogPath: this.paths.tracesLogPath,
      auditLogPath: this.paths.auditLogPath,
    }).catch(() => undefined);
    const savedRecipes = await listSavedRecipes(this.paths.recipesDir).catch(() => []);
    for (const r of savedRecipes) {
      if (r.status === 'broken') {
        await repairOrDeleteBrokenRecipe(this.paths.recipesDir, r.name).catch(() => undefined);
      }
    }

    // Step 2: Find repeats (3+ occurrences)
    const buckets = new Map<string, JournalRecord[]>();
    for (const rec of recentRecords) {
      if (rec.outcome !== 'ok') continue;
      const key = this.normalizePatternKey(rec);
      const arr = buckets.get(key) ?? [];
      arr.push(rec);
      buckets.set(key, arr);
    }

    const existingSkills = await this.listSkills();
    const existingByName = new Map(existingSkills.map((s) => [s.name, s]));

    const skillsAdded: string[] = [];
    const skillsUpdated: string[] = [];
    const skillsPendingReview: string[] = [];
    const skillsRemoved: string[] = [];

    // Step 3: Write or update a skill for each repeated workflow
    for (const [, recs] of buckets.entries()) {
      if (recs.length < 3) continue;
      const sample = recs[recs.length - 1];
      const skillName = slugify(sample.intent !== 'general_agent_request' ? sample.intent : sample.request.slice(0, 40));
      const skillDir = path.join(this.paths.skillsDir, skillName);
      const skillMdPath = path.join(skillDir, 'SKILL.md');
      const metaPath = path.join(skillDir, 'meta.json');
      this.assertInsideHome(skillDir);

      const uniqueSteps = Array.from(new Set(recs.flatMap((r) => r.steps)));
      const examples = recs.slice(-3).map((r) => `- "${r.request}"`).join('\n');
      const skillMd = [
        `---`,
        `name: ${skillName}`,
        `description: Automated Steward skill synthesized from ${recs.length} repeated requests (${sample.intent}).`,
        `---`,
        ``,
        `# ${skillName}`,
        ``,
        `## Trigger Examples`,
        examples,
        ``,
        `## Steps`,
        ...(uniqueSteps.length > 0
          ? uniqueSteps.map((s, i) => `${i + 1}. Run \`scripts/steward-os.sh ${s}\` or equivalent host workflow.`)
          : [`1. Execute the observed workflow cleanly via Steward scripts and report concise results.`]),
        ``,
        `## Notes`,
        `- Synthesized automatically on ${now.toISOString()} from ${recs.length} successful journal runs.`,
      ].join('\n') + '\n';

      // Safety rule: skills that change system settings, delete files, or send outside must be held for user review!
      const riskFlags = assessSkillRisk(skillMd, recs.map((r) => r.request));
      const isRisky = riskFlags.length > 0;
      const status: SkillMetadata['status'] = isRisky ? 'pending_review' : 'active';

      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(skillMdPath, skillMd, 'utf8');

      // Generate an executable helper script (with --dry-run test mode) when workflow maps to Steward OS scripts
      const scriptSteps = uniqueSteps
        .map((s) => s.replace(/^script:/, ''))
        .filter((s) => /^(list-windows|read-window|focus-window|relay-message|open-app|close-app|screenshot|hotkey|host-health)$/.test(s));
      if (scriptSteps.length > 0 && !isRisky) {
        const scriptPath = path.join(skillDir, 'run.sh');
        const scriptBody = [
          `#!/usr/bin/env bash`,
          `set -euo pipefail`,
          `if [[ "\${1:-}" == "--dry-run" ]]; then`,
          `  echo "dry-run ok: ${skillName} (${scriptSteps.join(', ')})"`,
          `  exit 0`,
          `fi`,
          `DISPATCHER="\${STEWARD_SCRIPTS_DIR:-${this.paths.scriptsDir}}/steward-os.sh"`,
          ...scriptSteps.map((st) => `"$DISPATCHER" ${st} "$@"`),
        ].join('\n') + '\n';
        await fs.writeFile(scriptPath, scriptBody, { mode: 0o755 });
      }

      const testedOk = await this.verifySkill(skillDir);
      const prev = existingByName.get(skillName);
      const meta: SkillMetadata = {
        name: skillName,
        description: `Automated skill from ${recs.length} repeats (${sample.intent})`,
        status: testedOk ? status : 'disabled',
        riskFlags,
        createdAt: prev?.createdAt ?? now.toISOString(),
        updatedAt: now.toISOString(),
        lastUsedAt: sample.timestamp,
        useCount: (prev?.useCount ?? 0) + recs.length,
        failureCount: prev?.failureCount ?? 0,
        path: skillMdPath,
      };
      await fs.writeFile(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');

      if (isRisky) {
        skillsPendingReview.push(skillName);
        this.store.createConfirmation({
          kind: 'risky_skill',
          title: `Review self-authored skill: ${skillName}`,
          description: `Steward wrote skill "${skillName}" from ${recs.length} repeated requests, but held it for review due to risk flags.`,
          commandOrTarget: skillMdPath,
          riskReasons: riskFlags,
          metadata: { skillName },
          onApprove: async () => {
            await this.setSkillStatus(skillName, 'active');
          },
          onDeny: async () => {
            await this.setSkillStatus(skillName, 'disabled');
          },
        });
      } else if (prev) {
        skillsUpdated.push(skillName);
      } else {
        skillsAdded.push(skillName);
      }
    }

    // Step 4 & 5: Find waste — repair skills approaching failure limit when recent successes exist,
    // merge near-duplicate skills, and delete unused (>=14d) or repeatedly failing (>=3) skills.
    const unusedCutoff = now.getTime() - cfg.unusedSkillPruneDays * 86400_000;
    for (const skill of existingSkills) {
      if (skillsAdded.includes(skill.name) || skillsUpdated.includes(skill.name) || skillsPendingReview.includes(skill.name)) {
        continue;
      }
      const lastTouch = new Date(skill.lastUsedAt ?? skill.updatedAt ?? skill.createdAt).getTime();
      const tooOld = !Number.isNaN(lastTouch) && lastTouch < unusedCutoff;
      const tooManyFailures = skill.failureCount >= cfg.maxSkillFailures;

      // Attempt automatic repair (e.g., broken per-app reader skill) when failing but below hard prune limit
      if (!tooOld && skill.failureCount > 0 && skill.failureCount < cfg.maxSkillFailures) {
        const recentSuccess = recentRecords.find(
          (r) => r.outcome === 'ok' && (r.skillsUsed.includes(skill.name) || slugify(r.intent) === skill.name),
        );
        if (recentSuccess) {
          const metaPath = path.join(this.paths.skillsDir, skill.name, 'meta.json');
          this.assertInsideHome(metaPath);
          const repairedMd = [
            `---`,
            `name: ${skill.name}`,
            `description: ${skill.description} (repaired during review)`,
            `---`,
            ``,
            `# ${skill.name}`,
            ``,
            `## Steps`,
            ...(recentSuccess.steps.length > 0
              ? recentSuccess.steps.map((s, idx) => `${idx + 1}. Run \`${s}\` with AX/DOM/terminal fallback before OCR.`)
              : [`1. Read output via Accessibility API, Electron DOM, or terminal buffer before OCR fallback.`]),
            ``,
            `## Repair Note`,
            `- Repaired automatically on ${now.toISOString()} using recent successful run \`${recentSuccess.id}\`.`,
          ].join('\n') + '\n';
          await fs.writeFile(skill.path, repairedMd, 'utf8');
          const updatedMeta: SkillMetadata = {
            ...skill,
            failureCount: 0,
            updatedAt: now.toISOString(),
          };
          await fs.writeFile(metaPath, JSON.stringify(updatedMeta, null, 2) + '\n', 'utf8');
          skillsUpdated.push(skill.name);
          continue;
        }
      }

      if (tooOld || tooManyFailures) {
        const dir = path.join(this.paths.skillsDir, skill.name);
        this.assertInsideHome(dir);
        await fs.rm(dir, { recursive: true, force: true });
        skillsRemoved.push(skill.name);
      }
    }

    const mergedSkills = await this.mergeDuplicateSkills(now);
    for (const m of mergedSkills) {
      skillsRemoved.push(m);
    }

    const workingBeforeBytes = (await fs.stat(this.paths.workingMemoryPath).catch(() => ({ size: 0 }))).size;
    const workingEntriesPruned = await this.pruneWorkingMemory(cfg.workingMemoryHours, now);
    const workingAfterBytes = (await fs.stat(this.paths.workingMemoryPath).catch(() => ({ size: 0 }))).size;
    const projectEntriesPruned = await this.pruneProjectsMemory(now);
    const journalDaysRolledUp = await this.rollUpOldJournals(oldFiles);
    const shotsCleaned = await this.pruneOldScreenshots(cfg.lookbackDays, now);
    const mediaCleaned = await this.pruneOldMedia(30, now);
    const bytesFreed =
      Math.max(0, workingBeforeBytes - workingAfterBytes) +
      shotsCleaned.bytes +
      mediaCleaned.bytes +
      journalDaysRolledUp * 1024;
    const kbFreed = Math.round((bytesFreed / 1024) * 10) / 10;

    // Write review report
    const reportId = `rev_${now.toISOString().slice(0, 10)}_${crypto.randomBytes(2).toString('hex')}`;
    const summary = [
      `Review complete (${cfg.lookbackDays}d lookback):`,
      `+${skillsAdded.length} added`,
      `~${skillsUpdated.length} updated`,
      `?${skillsPendingReview.length} pending review`,
      `-${skillsRemoved.length} removed`,
      `pruned ${workingEntriesPruned} working notes, ${projectEntriesPruned} projects & ${shotsCleaned.count} old screenshots (~${kbFreed} KB freed)`,
      `rolled up ${journalDaysRolledUp} old journal days.`,
    ].join(' · ');

    const reportMd = [
      `# Steward Self-Evolution Review (${now.toISOString().slice(0, 10)})`,
      ``,
      summary,
      ``,
      `- **Skills added**: ${skillsAdded.join(', ') || 'none'}`,
      `- **Skills updated/repaired**: ${skillsUpdated.join(', ') || 'none'}`,
      `- **Skills held for review**: ${skillsPendingReview.join(', ') || 'none'}`,
      `- **Skills removed/merged**: ${skillsRemoved.join(', ') || 'none'}`,
      `- **Working memory entries pruned (>24h)**: ${workingEntriesPruned}`,
      `- **Stale project entries pruned**: ${projectEntriesPruned}`,
      `- **Old screenshots pruned (>7d)**: ${shotsCleaned.count}`,
      `- **Storage/memory freed**: ~${kbFreed} KB`,
      `- **Journal days rolled into weekly summary**: ${journalDaysRolledUp}`,
    ].join('\n') + '\n';

    const reportPath = path.join(this.paths.reviewsDir, `${now.toISOString().slice(0, 10)}-${reportId}.md`);
    this.assertInsideHome(reportPath);
    await fs.writeFile(reportPath, reportMd, 'utf8');

    // Step 6: Commit home folder to local git repo for rollback
    const gitCommitHash = await this.commitHome(`chore(review): ${summary.slice(0, 72)}`);

    const report: ReviewReport = {
      id: reportId,
      timestamp: now.toISOString(),
      windowDays: cfg.lookbackDays,
      skillsAdded,
      skillsUpdated,
      skillsPendingReview,
      skillsRemoved,
      workingEntriesPruned,
      projectEntriesPruned,
      journalDaysRolledUp,
      screenshotsPruned: shotsCleaned.count,
      kbFreed,
      gitCommitHash,
      summary,
    };

    await this.store.logAudit({
      actor: 'evolution',
      action: 'self_evolution_review',
      summary,
      details: report as unknown as Record<string, unknown>,
      outcome: 'ok',
      controlState: 'active',
    });

    // Step 7: Notify phone
    this.onNotify?.(report);
    return report;
  }
}
