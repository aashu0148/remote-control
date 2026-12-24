import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome, type ActionSpeedMode } from '@steward/shared';
import type { StewardPaths } from './config.js';
import type { ControlManager } from './control.js';
import type { HelperDaemonClient } from './helper-daemon.js';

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
  | 'perceive'
  | 'act-mark'
  | 'batch-act'
  | 'menu-click'
  | 'annotate'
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
  'act-mark',
  'batch-act',
  'menu-click',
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

export interface ScriptRunnerOptions {
  helperDaemon?: HelperDaemonClient;
  getLocalUrl?: () => string;
  getActionSpeed?: () => ActionSpeedMode;
  getVerifyDelta?: () => boolean;
}

export class ScriptRunner {
  private readonly paths: StewardPaths;
  private readonly control: ControlManager;
  private readonly helperDaemon?: HelperDaemonClient;
  private readonly getLocalUrl?: () => string;
  private readonly getActionSpeed?: () => ActionSpeedMode;
  private readonly getVerifyDelta?: () => boolean;

  constructor(paths: StewardPaths, control: ControlManager, options: ScriptRunnerOptions = {}) {
    this.paths = paths;
    this.control = control;
    this.helperDaemon = options.helperDaemon;
    this.getLocalUrl = options.getLocalUrl;
    this.getActionSpeed = options.getActionSpeed;
    this.getVerifyDelta = options.getVerifyDelta;
  }

  /** Alternate focus transport when the script or its window enumeration fails. */
  public async focusViaHelper(pid: number, id: string, bundleId = ''): Promise<string> {
    this.control.assertCanAct();
    if (!this.helperDaemon || process.platform !== 'darwin' ||
        !(this.helperDaemon.isRunning() || this.helperDaemon.isAutoStartEnabled())) {
      throw new Error('Native focus helper unavailable');
    }
    const release = this.control.beginSyntheticAction();
    try {
      const result = await this.helperDaemon.request(['focus', String(pid), id, bundleId], { timeoutMs: 7000 });
      if (result.exitCode !== 0) throw new Error(result.stderr || 'Native focus failed');
      return result.stdout;
    } finally {
      release();
    }
  }

  public async runOsScript(
    action: OsScriptAction,
    args: string[] = [],
    timeoutMs = 15000,
    turn?: { signal: AbortSignal; channel?: string; localUrl?: string; readOnly: boolean },
  ): Promise<string> {
    turn?.signal.throwIfAborted();
    // Allow read-only chrome inspection queries (windows/url/get), read-only IDE inspections, read-only menu searches, and read-only recipe list/show/save even while Paused
    const isReadOnlyChrome = action === 'chrome' && ['windows', 'url', 'get', 'wait', 'list-tabs'].includes(args[0] ?? '');
    const isReadOnlyIde = action === 'ide-action' && ['inspect', 'read-reply', 'read-chats'].includes(args[0] ?? '');
    const isReadOnlyRecipe = action === 'recipe' && (args[0] ?? 'list') !== 'run';
    const isReadOnlyMenu = action === 'menu-click' && args[2] === '--search';
    const isMutating =
      MUTATING_ACTIONS.has(action) && !isReadOnlyChrome && !isReadOnlyIde && !isReadOnlyRecipe && !isReadOnlyMenu;
    let releaseSynthetic: (() => void) | null = null;
    if (isMutating) {
      this.control.assertCanAct();
      releaseSynthetic = this.control.beginSyntheticAction();
    }

    const actionSpeed = this.getActionSpeed?.() ?? 'balanced';
    const verifyDelta = this.getVerifyDelta?.() ?? true;

    try {
      // Zero-bash fast-path over warm Unix socket when helperDaemon is running or auto-managed on macOS
      if (
        process.platform === 'darwin' &&
        this.helperDaemon &&
        (this.helperDaemon.isRunning() || this.helperDaemon.isAutoStartEnabled())
      ) {
        if (action === 'list-windows' || action === 'screen-bounds' || action === 'idle-time') {
          const rpc = await this.helperDaemon.request([action], {
            timeoutMs,
            speed: actionSpeed,
            verifyDelta,
          });
          if (rpc.exitCode === 0 && rpc.stdout) {
            return rpc.stdout.trim();
          }
        } else if (action === 'inspect-ui' && args.length >= 1) {
          const rpc = await this.helperDaemon.request(['inspect-ui', ...args], {
            timeoutMs,
            speed: actionSpeed,
            verifyDelta,
          });
          if (rpc.exitCode === 0 && rpc.stdout) {
            return rpc.stdout.trim();
          }
        }
      }

      const dispatcher = path.join(this.paths.scriptsDir, 'steward-os.sh');
      const { stdout } = await execFileAsync(dispatcher, [action, ...args], {
        timeout: timeoutMs,
        signal: turn?.signal,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          STEWARD_HOME: this.paths.homeDir,
          ...(turn ? { STEWARD_ENFORCE_LIVE_PAUSE: '1' } : {}),
          ...(turn && (turn.readOnly || this.control.getState() !== 'active') ? { STEWARD_READ_ONLY_MODE: '1' } : {}),
          ...(turn?.channel ? { STEWARD_CHANNEL: turn.channel } : {}),
          ...(this.getLocalUrl ? { STEWARD_LOCAL_URL: this.getLocalUrl() } : {}),
          ...(turn?.localUrl ? { STEWARD_LOCAL_URL: turn.localUrl } : {}),
          STEWARD_ACTION_SPEED: actionSpeed,
          STEWARD_VERIFY_UI_DELTA: verifyDelta ? '1' : '0',
          ...(this.helperDaemon ? { STEWARD_HELPER_SOCK: this.helperDaemon.getSocketPath() } : {}),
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
