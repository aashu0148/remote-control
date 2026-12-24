import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createStewardHost,
  detectFixedCoordinateCalls,
  formatRecipesPromptSection,
  listSavedRecipes,
  RecipeHealthManager,
  recordRecipeOutcome,
  repairOrDeleteBrokenRecipe,
  saveRecipe,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(process.cwd());
const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function createSandboxScripts(rootDir: string, stateFile: string) {
  const scriptsDir = path.join(rootDir, 'scripts');
  const libDir = path.join(scriptsDir, 'lib');
  const macDir = path.join(scriptsDir, 'macos');
  await fs.mkdir(libDir, { recursive: true });
  await fs.mkdir(macDir, { recursive: true });

  await fs.copyFile(path.join(REPO_ROOT, 'scripts/steward-os.sh'), path.join(scriptsDir, 'steward-os.sh'));
  await fs.chmod(path.join(scriptsDir, 'steward-os.sh'), 0o755);
  await fs.copyFile(path.join(REPO_ROOT, 'scripts/lib/fast-flows.mjs'), path.join(libDir, 'fast-flows.mjs'));
  await fs.copyFile(path.join(REPO_ROOT, 'scripts/steward-tool-guard.mjs'), path.join(scriptsDir, 'steward-tool-guard.mjs'));
  await fs.copyFile(path.join(REPO_ROOT, 'scripts/lib/repo-context.mjs'), path.join(libDir, 'repo-context.mjs'));
  await fs.copyFile(path.join(REPO_ROOT, 'scripts/macos/ide-adapters.mjs'), path.join(macDir, 'ide-adapters.mjs'));
  await fs.copyFile(path.join(REPO_ROOT, 'scripts/lib/ide-chat-summaries.mjs'), path.join(libDir, 'ide-chat-summaries.mjs'));

  const writeStub = async (name: string, body: string) => {
    const p = path.join(macDir, `${name}.sh`);
    await fs.writeFile(p, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
  };

  // Dynamic list-windows backed by stateFile so tests can move/resize the window between calls!
  await writeStub(
    'list-windows',
    `node -e 'const fs = require("node:fs"); const st = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(JSON.stringify([st.window]));' "${stateFile}"`,
  );

  await writeStub(
    'focus-window',
    `echo '{"focused":true,"verified":true,"onCurrentSpace":true}'`,
  );

  // Bounds-enforcing mouse-click stub (mirrors StewardHelper.swift click_outside_window_bounds!)
  await writeStub(
    'mouse-click',
    `node -e '
const fs = require("node:fs");
const args = process.argv.slice(1);
const statePath = args[0];
const x = Number(args[1]);
const y = Number(args[2]);
const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
const w = st.window;
const inside = x >= w.x && x <= w.x + w.width && y >= w.y && y <= w.y + w.height;
if (!inside) {
  const err = { ok: false, refused: true, reason: "click_outside_window_bounds", error: "Refused click: coordinates (" + x + ", " + y + ") are outside target window bounds (" + w.x + "," + w.y + " " + w.width + "x" + w.height + ") — window may have moved or resized" };
  console.log(JSON.stringify(err));
  console.error(err.error);
  process.exit(4);
}
st.clicks = st.clicks || [];
st.clicks.push({ x, y, windowX: w.x, windowY: w.y, windowWidth: w.width, windowHeight: w.height });
fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
console.log(JSON.stringify({ ok: true, clicked: true, x, y }));
' "${stateFile}" "$@"`,
  );

  // Accessibility click-element stub
  await writeStub(
    'click-element',
    `node -e '
const fs = require("node:fs");
const [statePath, pid, winId, specRaw] = process.argv.slice(1);
const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
const spec = JSON.parse(specRaw || "{}");
st.axClicks = st.axClicks || [];
st.axClicks.push({ pid: Number(pid), winId, spec });
fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
console.log(JSON.stringify({ ok: true, clicked: true, method: "ax_press", label: (spec.exactLabels || spec.containsLabels || ["Button"])[0] }));
' "${stateFile}" "$@"`,
  );

  await writeStub(
    'inspect-ui',
    `node -e 'const fs = require("node:fs"); const st = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(JSON.stringify(st.ui || { trusted: true, elements: [] }));' "${stateFile}"`,
  );

  return scriptsDir;
}

describe('Recipe Self-Healing: Detect, Non-Blocking Fallback, Repair (AX / Window-Relative), and Delete', () => {
  it('detects fixed-coord failure when a window moves, flags recipe broken after 1 failure, hides it from prompt, and repairs to AX click-element (preferred over coords)', async () => {
    const tmpRoot = await makeTempDir('steward-heal-ax-');
    const tmpHome = path.join(tmpRoot, 'home');
    const recipesDir = path.join(tmpHome, 'recipes');
    const stateFile = path.join(tmpRoot, 'state.json');

    // Window starts at (100, 100, 600, 400) -> button at (250, 180) (rx=0.25, ry=0.20)
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        window: { id: 'mac-500', app: 'DemoApp', pid: 4242, title: 'Workspace', bundleId: 'com.demo.app', x: 100, y: 100, width: 600, height: 400 },
        ui: {
          trusted: true,
          windowX: 100,
          windowY: 100,
          windowWidth: 600,
          windowHeight: 400,
          elements: [{ role: 'AXButton', title: 'Refresh', x: 220, y: 166, width: 60, height: 28, enabled: true }],
        },
      }),
      'utf8',
    );
    const scriptsDir = await createSandboxScripts(tmpRoot, stateFile);
    const osSh = path.join(scriptsDir, 'steward-os.sh');
    const env = { ...process.env, STEWARD_HOME: tmpHome };

    // Save a fragile fixed-coordinate script
    await saveRecipe(recipesDir, {
      name: 'demo-refresh',
      description: 'Click Refresh button in DemoApp',
      usage: 'steward-os.sh recipe run demo-refresh',
      body: [
        '# target-app: DemoApp',
        '# saved-bounds: 100,100,600,400',
        '"$OS_SH" focus-window 4242 "DemoApp" mac-500 >/dev/null',
        '"$OS_SH" mouse-click 250 180 --pid 4242 --window mac-500',
      ].join('\n'),
    });

    // 1. Before moving window: succeeds
    const okRun = await execFileAsync(osSh, ['recipe', 'run', 'demo-refresh'], { env });
    expect(JSON.parse(okRun.stdout.trim()).clicked).toBe(true);

    // 2. User moves the window to (800, 350, 600, 400) — button moves to (920, 416)
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        window: { id: 'mac-500', app: 'DemoApp', pid: 4242, title: 'Workspace', bundleId: 'com.demo.app', x: 800, y: 350, width: 600, height: 400 },
        ui: {
          trusted: true,
          windowX: 800,
          windowY: 350,
          windowWidth: 600,
          windowHeight: 400,
          elements: [{ role: 'AXButton', title: 'Refresh', x: 920, y: 416, width: 60, height: 28, enabled: true }],
        },
      }),
      'utf8',
    );

    // 3. Running fixed-coord script now FAILS and immediately flags it broken!
    let failedStderr = '';
    try {
      await execFileAsync(osSh, ['recipe', 'run', 'demo-refresh'], { env });
      throw new Error('Expected fixed-coord recipe to fail after window moved');
    } catch (err: unknown) {
      const e = err as { stderr?: string };
      failedStderr = e.stderr ?? '';
    }
    expect(failedStderr).toContain('flagged broken');
    expect(failedStderr).toContain('Fall back to normal steward-os.sh commands immediately');

    const afterFail = await listSavedRecipes(recipesDir);
    const brokenRecipe = afterFail.find((r) => r.name === 'demo-refresh')!;
    expect(brokenRecipe.status).toBe('broken');
    expect(brokenRecipe.failureCount).toBe(1);
    expect(brokenRecipe.consecutiveFailures).toBe(1);
    expect(brokenRecipe.brokenReason).toBe('window_moved_or_resized');

    // Prompt section MUST exclude broken recipes so future requests don't re-run them!
    const promptSec = formatRecipesPromptSection(afterFail, scriptsDir);
    expect(promptSec).not.toContain('- **demo-refresh**');
    expect(promptSec).toContain('1 recipe is currently flagged broken');
    expect(promptSec).toContain('NON-BLOCKING FALLBACK RULE');

    // 4. Repair engine prefers Accessibility `click-element` over fixed screen coords!
    const stateObj = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    const repairOutcome = await repairOrDeleteBrokenRecipe(recipesDir, 'demo-refresh', {
      listWindows: async () => [stateObj.window],
      inspectUi: async () => stateObj.ui,
    });
    expect(repairOutcome.action).toBe('repaired');
    expect(repairOutcome.strategy).toBe('fixed_coords -> click-element');
    expect(repairOutcome.recipe?.status).toBe('healthy');
    expect(repairOutcome.recipe?.consecutiveFailures).toBe(0);
    expect(repairOutcome.recipe?.repairCount).toBe(1);

    const healedScript = await fs.readFile(path.join(recipesDir, 'demo-refresh.sh'), 'utf8');
    expect(healedScript).toContain('click-element');
    expect(healedScript).toContain('Refresh');
    expect(detectFixedCoordinateCalls(healedScript)).toHaveLength(0);

    // 5. Healed script SUCCEEDS on the moved window!
    const healedRun = await execFileAsync(osSh, ['recipe', 'run', 'demo-refresh'], { env });
    expect(JSON.parse(healedRun.stdout.trim()).clicked).toBe(true);
    const finalState = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    expect(finalState.axClicks).toHaveLength(1);
    expect(finalState.axClicks[0].spec.exactLabels).toEqual(['Refresh']);
  });

  it('falls back to dynamic window-relative targeting when no AX element exists, and succeeds even after moving AND resizing the window', async () => {
    const tmpRoot = await makeTempDir('steward-heal-rel-');
    const tmpHome = path.join(tmpRoot, 'home');
    const recipesDir = path.join(tmpHome, 'recipes');
    const stateFile = path.join(tmpRoot, 'state.json');

    // Canvas app with NO AX elements, moved & resized from (100,100 600x400) -> (700,300 800x500)
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        window: { id: 'mac-601', app: 'CanvasApp', pid: 5151, title: 'Board', bundleId: 'com.canvas.app', x: 700, y: 300, width: 800, height: 500 },
        ui: { trusted: true, windowX: 700, windowY: 300, windowWidth: 800, windowHeight: 500, elements: [] },
      }),
      'utf8',
    );
    const scriptsDir = await createSandboxScripts(tmpRoot, stateFile);
    const osSh = path.join(scriptsDir, 'steward-os.sh');
    const env = { ...process.env, STEWARD_HOME: tmpHome };

    // Original click (250, 200) inside (100,100 600x400) => rx = 150/600 = 0.25, ry = 100/400 = 0.25
    await saveRecipe(recipesDir, {
      name: 'canvas-tool',
      description: 'Click brush tool in CanvasApp',
      usage: 'steward-os.sh recipe run canvas-tool',
      body: [
        '# target-app: CanvasApp',
        '# saved-bounds: 100,100,600,400',
        '"$OS_SH" focus-window 5151 "CanvasApp" mac-601 >/dev/null',
        '"$OS_SH" mouse-click 250 200 --pid 5151 --window mac-601',
      ].join('\n'),
    });

    // Fails after move -> flagged broken
    await expect(execFileAsync(osSh, ['recipe', 'run', 'canvas-tool'], { env })).rejects.toThrow();

    // Repair -> upgrades to dynamic window-relative coordinates!
    const stateObj = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    const repairOutcome = await repairOrDeleteBrokenRecipe(recipesDir, 'canvas-tool', {
      listWindows: async () => [stateObj.window],
      inspectUi: async () => stateObj.ui,
    });
    expect(repairOutcome.action).toBe('repaired');
    expect(repairOutcome.strategy).toBe('fixed_coords -> window_relative');

    // Run healed script at moved+resized (700,300 800x500): expected (700 + 800*0.25, 300 + 500*0.25) = (900, 425)!
    const run1 = await execFileAsync(osSh, ['recipe', 'run', 'canvas-tool'], { env });
    expect(JSON.parse(run1.stdout.trim())).toMatchObject({ ok: true, clicked: true, x: 900, y: 425 });

    // Move window AGAIN to (200, 500, 400, 200): expected (200 + 400*0.25, 500 + 200*0.25) = (300, 550)!
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        window: { id: 'mac-601', app: 'CanvasApp', pid: 5151, title: 'Board', bundleId: 'com.canvas.app', x: 200, y: 500, width: 400, height: 200 },
        ui: { trusted: true, elements: [] },
      }),
      'utf8',
    );
    const run2 = await execFileAsync(osSh, ['recipe', 'run', 'canvas-tool'], { env });
    expect(JSON.parse(run2.stdout.trim())).toMatchObject({ ok: true, clicked: true, x: 300, y: 550 });
  });

  it('never blocks the user request on recipe failure: falls back immediately and heals the script in parallel in the background', async () => {
    const tmpRoot = await makeTempDir('steward-nonblock-');
    const tmpHome = path.join(tmpRoot, 'home');
    const stateFile = path.join(tmpRoot, 'state.json');
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        window: { id: 'mac-777', app: 'DemoApp', pid: 7777, title: 'Demo', bundleId: 'com.demo.app', x: 750, y: 300, width: 600, height: 400 },
        ui: {
          trusted: true,
          windowX: 750,
          windowY: 300,
          windowWidth: 600,
          windowHeight: 400,
          elements: [{ role: 'AXButton', title: 'Sync', x: 870, y: 366, width: 60, height: 28, enabled: true }],
        },
      }),
      'utf8',
    );
    await createSandboxScripts(tmpRoot, stateFile);

    // Fake Claude CLI that:
    //  1) tries `recipe run demo-sync` -> fails (tool_result with is_error:true + steward-recipe banner)
    //  2) immediately falls back to normal `click-element` -> succeeds and replies in < 60ms!
    const fakeClaudePath = path.join(tmpRoot, 'fake-claude.mjs');
    await fs.writeFile(
      fakeClaudePath,
      [
        '#!/usr/bin/env node',
        'const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "scripts/steward-os.sh recipe run demo-sync" } }] } });',
        'emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "[steward-recipe] Recipe \\"demo-sync\\" failed (window_moved_or_resized) and was flagged broken." }] } });',
        'emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "scripts/steward-os.sh click-element 7777 mac-777 \'{\\"roles\\":[\\"AXButton\\"],\\"exactLabels\\":[\\"Sync\\"]}\'" } }] } });',
        'emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: false, content: "{\\"ok\\":true,\\"clicked\\":true}" }] } });',
        'emit({ type: "result", subtype: "success", is_error: false, result: "Synced DemoApp right away via fallback." });',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    await fs.mkdir(tmpHome, { recursive: true });
    await fs.writeFile(
      path.join(tmpHome, 'config.json'),
      JSON.stringify({
        claude: { binary: fakeClaudePath, skipPermissions: true, timeoutMs: 10000 },
        startupState: 'active',
      }),
      'utf8',
    );

    // Save broken fixed-coord recipe BEFORE booting host
    await saveRecipe(path.join(tmpHome, 'recipes'), {
      name: 'demo-sync',
      description: 'Click Sync button in DemoApp',
      usage: 'steward-os.sh recipe run demo-sync',
      body: [
        '# target-app: DemoApp',
        '# saved-bounds: 100,100,600,400',
        '"$OS_SH" focus-window 7777 "DemoApp" mac-777 >/dev/null',
        '"$OS_SH" mouse-click 250 180 --pid 7777 --window mac-777',
      ].join('\n'),
    });

    // Make inspect-ui intentionally slow (1200ms) to PROVE handleRequest returns WITHOUT waiting for background repair!
    const slowInspectPath = path.join(tmpRoot, 'scripts/macos/inspect-ui.sh');
    await fs.writeFile(
      slowInspectPath,
      `#!/usr/bin/env bash\nsleep 1.2\nnode -e 'const fs = require("node:fs"); const st = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(JSON.stringify(st.ui));' "${stateFile}"\n`,
      { mode: 0o755 },
    );

    const host = await createStewardHost({
      homeDir: tmpHome,
      repoRoot: tmpRoot,
      port: 0,
      disableBackgroundLoops: true,
    });
    runtimes.push(host);
    host.control.resume('test');

    // Pre-mark as broken as fast-flows.mjs would during the failing recipe run
    await recordRecipeOutcome(host.paths.recipesDir, 'demo-sync', {
      ok: false,
      reason: 'window_moved_or_resized',
      error: 'click_outside_window_bounds',
    });

    const t0 = Date.now();
    const reply = await host.agent.handleRequest('Sync DemoApp now', { channel: 'general' });
    const reqElapsedMs = Date.now() - t0;

    // Request finished immediately via fallback WITHOUT waiting on the 1200ms background repair!
    expect(reply.markdown).toContain('Synced DemoApp right away via fallback.');
    expect(reqElapsedMs).toBeLessThan(1100);
    expect(host.recipeHealth.isRepairing('demo-sync')).toBe(true);

    // Now wait for background healer to finish in parallel
    await host.recipeHealth.waitForIdle();

    const recipesAfter = await listSavedRecipes(host.paths.recipesDir);
    const healed = recipesAfter.find((r) => r.name === 'demo-sync')!;
    expect(healed.status).toBe('healthy');
    expect(healed.repairedFrom).toBe('fixed_coords -> click-element');
    expect(healed.repairCount).toBe(1);

    const audit = await host.store.readAuditLog(20);
    expect(audit.some((a) => a.action === 'recipe_auto_repaired' && a.target === 'demo-sync')).toBe(true);
  });

  it('deletes broken recipes that are superseded by built-ins/other recipes, unrepairable, or fail repeatedly after repair', async () => {
    const tmpHome = await makeTempDir('steward-heal-delete-');
    const recipesDir = path.join(tmpHome, 'recipes');

    // Case 1: Superseded by built-in fast path (`hand-task` already verifies in 1 call)
    await saveRecipe(recipesDir, {
      name: 'old-hand-and-read',
      description: 'Hand task and read reply',
      body: '"$OS_SH" hand-task "$1" "$2"\n"$OS_SH" ide-action read-reply antigravity 1 "Antigravity" "$1"',
      sourceSequence: ['hand-task', 'ide-action:read-reply'],
    });
    await recordRecipeOutcome(recipesDir, 'old-hand-and-read', { ok: false, error: 'failed' });
    const del1 = await repairOrDeleteBrokenRecipe(recipesDir, 'old-hand-and-read');
    expect(del1.action).toBe('deleted');
    expect(del1.reason).toContain('superseded');

    // Case 2: Superseded by another HEALTHY recipe with the same sequence
    await saveRecipe(recipesDir, {
      name: 'focus-and-read',
      description: 'Healthy curated focus and read',
      body: '"$OS_SH" focus-window "$1" "$2" "$3"\n"$OS_SH" read-window "$1" "$2" "$3" --no-ocr',
      sourceSequence: ['focus-window', 'read-window'],
    });
    await saveRecipe(recipesDir, {
      name: 'dup-focus-read',
      description: 'Duplicate broken focus and read',
      body: '"$OS_SH" focus-window 1 "X" mac-1\n"$OS_SH" read-window 1 "X" mac-1',
      sourceSequence: ['focus-window', 'read-window'],
    });
    await recordRecipeOutcome(recipesDir, 'dup-focus-read', { ok: false, error: 'window_not_matched' });
    const del2 = await repairOrDeleteBrokenRecipe(recipesDir, 'dup-focus-read');
    expect(del2.action).toBe('deleted');
    expect(del2.reason).toBe('superseded_by_healthy_recipe:focus-and-read');

    // Case 3: Unrepairable fixed-coord script with no target window, bounds, AX label, or fallback
    await saveRecipe(recipesDir, {
      name: 'mystery-click',
      description: 'Click some spot on screen',
      body: '"$OS_SH" mouse-click 412 319 --pid 999 --window mac-999',
    });
    await recordRecipeOutcome(recipesDir, 'mystery-click', { ok: false, error: 'click_outside_window_bounds' });
    const del3 = await repairOrDeleteBrokenRecipe(recipesDir, 'mystery-click', {
      listWindows: async () => [],
    });
    expect(del3.action).toBe('deleted');
    expect(del3.reason).toBe('unrepairable_fixed_coordinates');

    // Case 4: Repeatedly breaks even after >= 2 previous repairs -> deleted!
    await saveRecipe(recipesDir, {
      name: 'flaky-script',
      description: 'Flaky action in DemoApp',
      body: '# target-app: DemoApp\n# saved-bounds: 0,0,500,400\n"$OS_SH" mouse-click 200 200 --pid 1 --window mac-1',
      repairCount: 2,
    });
    await recordRecipeOutcome(recipesDir, 'flaky-script', { ok: false, error: 'still broken' });
    const del4 = await repairOrDeleteBrokenRecipe(recipesDir, 'flaky-script');
    expect(del4.action).toBe('deleted');
    expect(del4.reason).toBe('repeated_post_repair_failure');

    // Verify background RecipeHealthManager deletes broken scripts asynchronously via scheduleRepairInBackground
    await saveRecipe(recipesDir, {
      name: 'bg-obsolete',
      description: 'Old hand-task wrapper',
      body: '"$OS_SH" hand-task "$1" "$2"',
    });
    await recordRecipeOutcome(recipesDir, 'bg-obsolete', { ok: false, error: 'obsolete' });
    const outcomes: string[] = [];
    const mgr = new RecipeHealthManager(recipesDir, {
      onOutcome: (o) => {
        outcomes.push(`${o.slug}:${o.action}`);
      },
    });
    mgr.scheduleRepairInBackground('bg-obsolete');
    await mgr.waitForIdle();
    expect(outcomes).toEqual(['bg-obsolete:deleted']);

    // Only the healthy curated recipe should remain!
    const remaining = await listSavedRecipes(recipesDir);
    expect(remaining.map((r) => r.name)).toEqual(['focus-and-read']);
  });
});
