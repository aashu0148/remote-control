import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { StewardConfigSchema, type StewardConfig } from '@steward/shared';

const execFileAsync = promisify(execFile);

export interface StewardPaths {
  homeDir: string;
  configPath: string;
  memoryDir: string;
  workingMemoryPath: string;
  projectsMemoryPath: string;
  contextMemoryPath: string;
  journalDir: string;
  skillsDir: string;
  recipesDir: string;
  reviewsDir: string;
  auditDir: string;
  auditLogPath: string;
  chatsDir: string;
  logsDir: string;
  tracesLogPath: string;
  screenshotsDir: string;
  mediaDir: string;
  modelsDir: string;
  authPath: string;
  vapidPath: string;
  pushSubsPath: string;
  schedulesPath: string;
  tasksPath: string;
  internalTokenPath: string;
  controlStatePath: string;
  repoRoot: string;
  scriptsDir: string;
}

export function resolveStewardPaths(customHome?: string, customRepoRoot?: string): StewardPaths {
  const homeDir = path.resolve(customHome || process.env.STEWARD_HOME || path.join(os.homedir(), '.steward'));
  const repoRoot = path.resolve(
    customRepoRoot || process.env.STEWARD_REPO_ROOT || path.resolve(import.meta.dirname, '../../..'),
  );
  return {
    homeDir,
    configPath: path.join(homeDir, 'config.json'),
    memoryDir: path.join(homeDir, 'memory'),
    workingMemoryPath: path.join(homeDir, 'memory', 'working.md'),
    projectsMemoryPath: path.join(homeDir, 'memory', 'projects.md'),
    contextMemoryPath: path.join(homeDir, 'memory', 'context.md'),
    journalDir: path.join(homeDir, 'journal'),
    skillsDir: path.join(homeDir, 'skills'),
    recipesDir: path.join(homeDir, 'recipes'),
    reviewsDir: path.join(homeDir, 'reviews'),
    auditDir: path.join(homeDir, 'audit'),
    auditLogPath: path.join(homeDir, 'audit', 'audit.jsonl'),
    chatsDir: path.join(homeDir, 'chats'),
    logsDir: path.join(homeDir, 'logs'),
    tracesLogPath: path.join(homeDir, 'logs', 'traces.jsonl'),
    screenshotsDir: path.join(homeDir, 'screenshots'),
    mediaDir: path.join(homeDir, 'media'),
    modelsDir: path.join(homeDir, 'models'),
    authPath: path.join(homeDir, 'auth.json'),
    vapidPath: path.join(homeDir, 'vapid.json'),
    pushSubsPath: path.join(homeDir, 'push-subscriptions.json'),
    schedulesPath: path.join(homeDir, 'schedules.json'),
    tasksPath: path.join(homeDir, 'tasks.json'),
    internalTokenPath: path.join(homeDir, '.internal-token'),
    controlStatePath: path.join(homeDir, '.control-runtime.json'),
    repoRoot,
    scriptsDir: path.join(repoRoot, 'scripts'),
  };
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function initializeStewardHome(paths: StewardPaths): Promise<{
  config: StewardConfig;
  internalToken: string;
}> {
  await Promise.all([
    fs.mkdir(paths.homeDir, { recursive: true }),
    fs.mkdir(paths.memoryDir, { recursive: true }),
    fs.mkdir(paths.journalDir, { recursive: true }),
    fs.mkdir(paths.skillsDir, { recursive: true }),
    fs.mkdir(paths.recipesDir, { recursive: true }),
    fs.mkdir(paths.reviewsDir, { recursive: true }),
    fs.mkdir(paths.auditDir, { recursive: true }),
    fs.mkdir(paths.chatsDir, { recursive: true }),
    fs.mkdir(paths.logsDir, { recursive: true }),
    fs.mkdir(paths.screenshotsDir, { recursive: true }),
    fs.mkdir(paths.mediaDir, { recursive: true }),
    fs.mkdir(paths.modelsDir, { recursive: true }),
  ]);

  if (!(await exists(paths.workingMemoryPath))) {
    await fs.writeFile(
      paths.workingMemoryPath,
      `# Steward Working Memory\n\n_Short-lived operational context (auto-pruned after 24 hours)._\n`,
      'utf8',
    );
  }
  if (!(await exists(paths.projectsMemoryPath))) {
    await fs.writeFile(
      paths.projectsMemoryPath,
      `# Steward Projects\n\n<!-- Format: - project-name: /path/to/repo | Tool | last known state | updated: ISO -->\n`,
      'utf8',
    );
  }
  if (!(await exists(paths.contextMemoryPath))) {
    await fs.writeFile(
      paths.contextMemoryPath,
      `# Steward Long-Term Context\n\n_Durable facts, active repos/branches, and recurring workflows Steward remembers across sessions._\n`,
      'utf8',
    );
  }

  // Ensure .gitignore inside Steward home ignores transient secrets/screenshots while versioning memory, skills, journal, reviews
  const gitignorePath = path.join(paths.homeDir, '.gitignore');
  if (!(await exists(gitignorePath))) {
    await fs.writeFile(
      gitignorePath,
      [
        '.internal-token',
        '.control-runtime.json',
        '.synthetic-activity/',
        'auth.json',
        'vapid.json',
        'push-subscriptions.json',
        'screenshots/',
        'media/',
        'models/',
        'audit/',
        'logs/',
      ].join('\n') + '\n',
      'utf8',
    );
  }

  // Initialize isolated local git repo inside $STEWARD_HOME for safe rollback of self-evolution changes
  if (!(await exists(path.join(paths.homeDir, '.git')))) {
    try {
      await execFileAsync('git', ['init', '-b', 'main'], { cwd: paths.homeDir });
      await execFileAsync('git', ['config', 'user.name', 'Steward Agent'], { cwd: paths.homeDir });
      await execFileAsync('git', ['config', 'user.email', 'steward@localhost'], { cwd: paths.homeDir });
      await execFileAsync('git', ['add', '-A'], { cwd: paths.homeDir });
      await execFileAsync('git', ['commit', '-m', 'chore: initialize Steward home folder'], { cwd: paths.homeDir });
    } catch {
      // Git optional in minimal environments
    }
  }

  // Load or create config
  let config: StewardConfig;
  if (await exists(paths.configPath)) {
    const raw = await fs.readFile(paths.configPath, 'utf8');
    config = StewardConfigSchema.parse(JSON.parse(raw));
    // Migrate unmodified legacy guardian defaults (25/15/8/4) to quieter thresholds (15/8/5/3)
    const g = config.guardian;
    if (
      g.watchFreePercent === 25 &&
      g.warnFreePercent === 15 &&
      g.actFreePercent === 8 &&
      g.protectFreePercent === 4
    ) {
      g.watchFreePercent = 15;
      g.warnFreePercent = 8;
      g.actFreePercent = 5;
      g.protectFreePercent = 3;
      if (g.recoveryFreePercent === 30) {
        g.recoveryFreePercent = 20;
      }
      await fs.writeFile(paths.configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
    }
  } else {
    config = StewardConfigSchema.parse({});
    await fs.writeFile(paths.configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  }

  // Internal token for local host banner & watchdog loopback IPC
  let internalToken: string;
  if (await exists(paths.internalTokenPath)) {
    internalToken = (await fs.readFile(paths.internalTokenPath, 'utf8')).trim();
  } else {
    internalToken = crypto.randomBytes(24).toString('hex');
    await fs.writeFile(paths.internalTokenPath, internalToken + '\n', { mode: 0o600 });
  }

  return { config, internalToken };
}

export async function saveStewardConfig(paths: StewardPaths, config: StewardConfig): Promise<StewardConfig> {
  const validated = StewardConfigSchema.parse(config);
  await fs.writeFile(paths.configPath, JSON.stringify(validated, null, 2) + '\n', 'utf8');
  return validated;
}
