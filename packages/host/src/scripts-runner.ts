import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome } from '@steward/shared';
import type { StewardPaths } from './config.js';
import type { ControlManager } from './control.js';

const execFileAsync = promisify(execFile);

export type OsScriptAction =
  | 'list-windows'
  | 'read-window'
  | 'focus-window'
  | 'switch-window'
  | 'hand-task'
  | 'relay-message'
  | 'paste-media'
  | 'recipe'
  | 'open-app'
  | 'close-app'
  | 'screenshot'
  | 'mouse-click'
  | 'mouse-move'
  | 'right-click'
  | 'mouse-drag'
  | 'mouse-scroll'
  | 'click-button'
  | 'click-element'
  | 'inspect-ui'
  | 'ide-action'
  | 'type-text'
  | 'hotkey'
  | 'chrome'
  | 'screen-bounds'
  | 'idle-time'
  | 'ocr'
  | 'host-health'
  | 'window-context';

const MUTATING_ACTIONS = new Set<OsScriptAction>([
  'focus-window',
  'switch-window',
  'hand-task',
  'relay-message',
  'paste-media',
  'recipe',
  'open-app',
  'close-app',
  'mouse-click',
  'mouse-move',
  'right-click',
  'mouse-drag',
  'mouse-scroll',
  'click-button',
  'click-element',
  'ide-action',
  'type-text',
  'hotkey',
  'chrome',
]);

export interface GlobalSkillInfo {
  name: string;
  path: string;
  description: string;
}

export class ScriptRunner {
  private readonly paths: StewardPaths;
  private readonly control: ControlManager;

  constructor(paths: StewardPaths, control: ControlManager) {
    this.paths = paths;
    this.control = control;
  }

  public async runOsScript(
    action: OsScriptAction,
    args: string[] = [],
    timeoutMs = 15000,
  ): Promise<string> {
    // Allow read-only chrome inspection queries (windows/url/get), read-only IDE inspections, and read-only recipe list/show/save even while Paused
    const isReadOnlyChrome = action === 'chrome' && ['windows', 'url', 'get', 'wait'].includes(args[0] ?? '');
    const isReadOnlyIde = action === 'ide-action' && ['inspect', 'read-reply'].includes(args[0] ?? '');
    const isReadOnlyRecipe = action === 'recipe' && (args[0] ?? 'list') !== 'run';
    const isMutating = MUTATING_ACTIONS.has(action) && !isReadOnlyChrome && !isReadOnlyIde && !isReadOnlyRecipe;
    let releaseSynthetic: (() => void) | null = null;
    if (isMutating) {
      this.control.assertCanAct();
      releaseSynthetic = this.control.beginSyntheticAction();
    }

    const dispatcher = path.join(this.paths.scriptsDir, 'steward-os.sh');
    try {
      const { stdout } = await execFileAsync(dispatcher, [action, ...args], {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          STEWARD_HOME: this.paths.homeDir,
        },
      });
      return stdout.trim();
    } finally {
      releaseSynthetic?.();
    }
  }

  /**
   * Recursively discovers SKILL.md files up to 3 levels deep so both top-level global skills
   * (~/.claude/skills/<name>/SKILL.md) and nested synced skill buckets
   * (~/.claude/skills/synced/<bucket>/<name>/SKILL.md) plus bundled project skills are loaded.
   */
  public async discoverGlobalSkills(globalSkillDirs: string[]): Promise<GlobalSkillInfo[]> {
    const discovered: GlobalSkillInfo[] = [];
    const seen = new Set<string>();

    const scanDir = async (dir: string, depth: number): Promise<void> => {
      if (depth > 3) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const ent of entries) {
        if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        const full = path.join(dir, ent.name);
        if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;

        const skillMdPath = path.join(full, 'SKILL.md');
        try {
          const content = await fs.readFile(skillMdPath, 'utf8');
          const nameMatch = content.match(/^name:\s*["']?([^"'\n]+)["']?/m);
          const descMatch = content.match(/^description:\s*["']?([^"'\n]+)["']?/m);
          const skillName = (nameMatch?.[1] ?? ent.name).trim();
          if (!seen.has(skillName)) {
            seen.add(skillName);
            discovered.push({
              name: skillName,
              path: skillMdPath,
              description: descMatch?.[1]?.trim() || `Skill ${skillName}`,
            });
          }
          continue;
        } catch {
          // Not a leaf skill folder; recurse into subdirectories (e.g. synced/<bucket>/)
          await scanDir(full, depth + 1);
        }
      }
    };

    // Always include bundled project skills first, then user global skill directories
    const bundledSkillsDir = path.join(this.paths.repoRoot, 'skills');
    for (const rawDir of [bundledSkillsDir, ...globalSkillDirs]) {
      await scanDir(expandHome(rawDir), 0);
    }
    return discovered;
  }
}
