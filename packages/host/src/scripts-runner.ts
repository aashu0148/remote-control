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
  | 'relay-message'
  | 'open-app'
  | 'close-app'
  | 'screenshot'
  | 'mouse-click'
  | 'click-button'
  | 'type-text'
  | 'hotkey'
  | 'screen-bounds'
  | 'idle-time'
  | 'ocr'
  | 'host-health';

const MUTATING_ACTIONS = new Set<OsScriptAction>([
  'focus-window',
  'relay-message',
  'open-app',
  'close-app',
  'mouse-click',
  'click-button',
  'type-text',
  'hotkey',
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
    const isMutating = MUTATING_ACTIONS.has(action);
    if (isMutating) {
      this.control.assertCanAct();
      this.control.markSyntheticInput();
    }

    const dispatcher = path.join(this.paths.scriptsDir, 'steward-os.sh');
    try {
      const { stdout } = await execFileAsync(dispatcher, [action, ...args], {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (isMutating) {
        this.control.markSyntheticInput();
      }
      return stdout.trim();
    } catch (err) {
      if (isMutating) {
        this.control.markSyntheticInput();
      }
      throw err;
    }
  }

  public async discoverGlobalSkills(globalSkillDirs: string[]): Promise<GlobalSkillInfo[]> {
    const discovered: GlobalSkillInfo[] = [];
    for (const rawDir of globalSkillDirs) {
      const dir = expandHome(rawDir);
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const ent of entries) {
          if (!ent.isDirectory()) continue;
          const skillMdPath = path.join(dir, ent.name, 'SKILL.md');
          try {
            const content = await fs.readFile(skillMdPath, 'utf8');
            const descMatch = content.match(/description:\s*(.+)/i);
            discovered.push({
              name: ent.name,
              path: skillMdPath,
              description: descMatch?.[1]?.trim() || `Global skill ${ent.name}`,
            });
          } catch {
            // Not a skill dir
          }
        }
      } catch {
        // Skill dir doesn't exist or isn't readable
      }
    }
    return discovered;
  }
}
