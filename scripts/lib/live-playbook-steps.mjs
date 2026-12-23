import { execFile } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveWindowFromList } from './fast-flows.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MACOS_SCRIPTS_DIR = path.resolve(__dirname, '../macos');

function parseLastJson(raw) {
  const lines = String(raw || '')
    .trim()
    .split('\n')
    .filter((l) => l.trim().startsWith('{') || l.trim().startsWith('['));
  const last = lines.pop() || String(raw || '').trim();
  return JSON.parse(last);
}

// LaunchServices can return before a window exists. Poll only the requested
// app and never attach a later click to an unrelated, previously active window.
export async function resolveOpenedApp(app, runHelper) {
  const needle = path.basename(app, '.app').toLowerCase();
  const deadline = performance.now() + 3500;
  do {
    const wins = parseLastJson(await runHelper(['list-windows', '--app', needle], 4000));
    const exact = wins.filter(w => w.app.toLowerCase() === needle || w.bundleId?.toLowerCase() === needle);
    const candidates = exact.length ? exact : wins.filter(w => {
      const name = w.app.toLowerCase();
      return name && (name.includes(needle) || needle.includes(name));
    });
    if (new Set(candidates.map(w => w.pid)).size > 1) throw new Error('Ambiguous launched app');
    const hit = candidates.find(w => w.focused) || (candidates.length === 1 ? candidates[0] : undefined);
    if (!hit && candidates.length > 1) throw new Error('Multiple app windows. Select one by window ID before continuing.');
    if (hit?.pid && hit.id) {
      return { ok: true, opened: true, app: hit.app, pid: hit.pid, windowId: hit.id,
        title: hit.title || '', focused: !!hit.focused, onCurrentSpace: hit.onCurrentSpace !== false };
    }
    await delay(40);
  } while (performance.now() < deadline);
  return { ok: false, opened: true, app, error: 'Launched but no window appeared' };
}

// Poll outside the serial helper so a slow app quit doesn't block focus,
// inventory or other channels. Signal 0 only checks that the process exists.
export async function quitApp(app, pid, runHelper) {
  const raw = await runHelper(['quit-app', app, pid, '--async-wait'], 4000);
  const result = parseLastJson(raw);
  if (pid && Number(pid) !== result?.pid) throw new Error('Quit result does not match requested process');
  if (result?.ok && result.closed && result.terminated) {
    if (result.pid === 0 && !pid) return result; // No running app with this name.
    if (!Number.isInteger(result.pid) || result.pid < 1) throw new Error('Missing process ID after quit');
    try {
      process.kill(result.pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') return result;
      throw err;
    }
    throw new Error('Process still running despite reported termination');
  }
  if (result?.terminated !== false || !Number.isInteger(result.pid) || result.pid < 1) {
    throw new Error('App quit not verified');
  }
  const deadline = performance.now() + 7500;
  do {
    try {
      process.kill(result.pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') return { ...result, ok: true, closed: true, terminated: true };
      throw err;
    }
    await delay(35);
  } while (performance.now() < deadline);
  throw new Error('App is still running after quit request');
}

/**
 * Executes cross-app (`openApp`, `closeApp`), cross-desktop (`switchWindow`), and
 * browser (`chrome`) steps inside `batch-act`, dynamically updating `ctx.basePid`,
 * `ctx.baseWin`, `ctx.focusState`, and `ctx.lastChromeTabId` so subsequent steps
 * in the same batch seamlessly operate on the new window or tab!
 */
export async function executePlaybookLifecycleStep(step, ctx, runHelper) {
  const outcomes = [];
  // Give each lifecycle action a distinct outcome. A partially executed
  // compound step cannot otherwise be resumed without repeating work.
  if (['openApp', 'switchWindow', 'closeApp', 'chrome'].filter(k => step[k] !== undefined).length > 1) {
    return { handled: true, ok: false, action: 'lifecycle', abortedReason: 'Use one lifecycle action per step in the same batch' };
  }

  if (step.openApp !== undefined) {
    const spec = typeof step.openApp === 'string' ? { app: step.openApp } : step.openApp;
    const appName = String(spec?.app || '').trim();
    if (!appName) {
      return { handled: true, ok: false, action: 'openApp', abortedReason: 'openApp requires an app name' };
    }
    const args = [appName];
    if (spec.target) args.push(String(spec.target));
    if (spec.background) args.push('--background');
    try {
      await execFileAsync(path.join(MACOS_SCRIPTS_DIR, 'open-app.sh'), args, {
        timeout: 8000, env: { ...process.env, STEWARD_BATCH_LAUNCH: '1' },
      });
      const parsed = await resolveOpenedApp(appName, runHelper);
      if (!parsed.ok) throw new Error(parsed.error);
      ctx.basePid = Number(parsed.pid);
      ctx.baseWin = String(parsed.windowId);
      ctx.baseApp = parsed.app;
      ctx.savedMarks = undefined;
      ctx.focusState.focused = parsed.focused && !spec.background;
      outcomes.push(`openApp:${parsed?.app || appName}${parsed?.windowId ? ` (${parsed.windowId})` : ''}`);
    } catch (err) {
      return {
        handled: true,
        ok: false,
        action: `openApp:${appName}`,
        abortedReason: err.stderr?.trim() || err.message || 'open_app_failed',
      };
    }
  }

  if (step.switchWindow !== undefined) {
    const query = String(step.switchWindow || '').trim();
    if (!query) {
      return { handled: true, ok: false, action: 'switchWindow', abortedReason: 'switchWindow query is empty' };
    }
    let wins = [];
    try {
      const id = /^mac-\d+$/i.test(query) ? query.toLowerCase() : undefined;
      const args = id ? ['list-windows', '--window', id] : ['list-windows'];
      wins = parseLastJson(await runHelper(args, 4000));
      if (!Array.isArray(wins)) throw new Error('Invalid window inventory');
      if (id) {
        if (!wins.some(w => w.id === id)) wins = parseLastJson(await runHelper(['list-windows'], 4000));
        if (!Array.isArray(wins)) throw new Error('Invalid window inventory');
        wins = wins.filter(w => w.id === id);
      }
    } catch (err) {
      return { handled: true, ok: false, action: 'switchWindow', abortedReason:
        `Window inventory failed (${String(err.code || err.message).slice(0, 120)}). Use steward_focus_window with the known window ID.` };
    }
    const resolved = resolveWindowFromList(Array.isArray(wins) ? wins : [], query);
    if (!resolved.best) {
      return {
        handled: true,
        ok: false,
        action: `switchWindow:${query}`,
        abortedReason: resolved.ambiguous ? `Ambiguous window query "${query}"` : `No open window matched "${query}"`,
      };
    }
    const target = resolved.best;
    ctx.basePid = Number(target.pid);
    ctx.baseWin = String(target.id);
    ctx.baseApp = target.app;
    ctx.savedMarks = undefined;
    // Switch desktop / focus by default unless `focus: false` was requested for background AX inspection
    if (step.focus !== false) {
      try {
        const focusRaw = await runHelper(
          ['focus', String(target.pid), String(target.id), String(target.bundleId || '')],
          7000,
        );
        const focusJson = parseLastJson(focusRaw);
        if (focusJson?.verified !== true || focusJson.onCurrentSpace === false || focusJson.focused === false
            || (focusJson.frontmostPid != null && focusJson.frontmostPid !== target.pid)
            || (focusJson.targetWindowId != null && focusJson.targetWindowId !== target.id)) {
          return {
            handled: true,
            ok: false,
            action: `switchWindow:${target.app}`,
            abortedReason: focusJson.reason || `Could not verify focus on ${target.app} (${target.id})`,
          };
        }
        ctx.focusState.focused = true;
      } catch (err) {
        return {
          handled: true,
          ok: false,
          action: `switchWindow:${target.app}`,
          abortedReason: err.stderr?.trim() || err.message || 'switch_window_failed',
        };
      }
    } else {
      ctx.focusState.focused = Boolean(target.focused);
    }
    outcomes.push(`switchWindow:${target.app} (${target.id})`);
  }

  if (step.closeApp !== undefined) {
    const spec = typeof step.closeApp === 'string' ? { app: step.closeApp } : step.closeApp;
    const appName = spec?.app ? String(spec.app).trim() : '';
    const pidStr = spec?.pid ? String(spec.pid) :
      (ctx.basePid && appName && appName.toLowerCase() === ctx.baseApp?.toLowerCase() ? String(ctx.basePid) : '');
    if ((!pidStr && !appName) || (pidStr && !/^[1-9]\d*$/.test(pidStr))) {
      return { handled: true, ok: false, action: 'closeApp', abortedReason: 'Missing app or invalid pid' };
    }
    try {
      const parsed = await quitApp(appName, pidStr, runHelper);
      if (ctx.basePid && parsed?.pid && Number(ctx.basePid) === Number(parsed.pid)) {
        ctx.basePid = undefined;
        ctx.baseWin = undefined;
        ctx.baseApp = undefined;
        ctx.savedMarks = undefined;
        ctx.focusState.focused = false;
      }
      outcomes.push(`closeApp:${parsed?.app || appName || pidStr}`);
    } catch (err) {
      return {
        handled: true,
        ok: false,
        action: `closeApp:${appName || pidStr}`,
        abortedReason: err.stderr?.trim() || err.message || 'close_app_failed',
      };
    }
  }

  if (step.chrome !== undefined) {
    const c = step.chrome;
    const chromeSh = path.join(MACOS_SCRIPTS_DIR, 'chrome.sh');
    const op = c?.op;
    if (step.inspect || step.sequence || step.ax || step.hotkey || step.menu || step.clickElement || step.click || step.type || step.mark !== undefined) {
      return { handled: true, ok: false, action: 'chrome', abortedReason: 'Use a separate targeted step for native controls' };
    }
    try {
      if (op === 'open') {
        if (!c.url) return { handled: true, ok: false, action: 'chrome:open', abortedReason: 'chrome.url is required' };
        const cArgs = ['open-url', String(c.url)];
        if (c.foreground) cArgs.push('--front');
        const read = c.read || step.read;
        if (read) cArgs.push('--read');
        const { stdout } = await execFileAsync(chromeSh, cArgs, { timeout: 12000, env: process.env });
        const parsed = parseLastJson(stdout);
        if (!parsed?.ok || !parsed.tabId) throw new Error('Chrome did not return a new tab');
        ctx.lastChromeTabId = String(parsed.tabId);
        if (!read) (ctx.pendingChromeTabs ??= new Set()).add(ctx.lastChromeTabId);
        if (c.foreground) {
          ctx.baseWin = ctx.basePid = ctx.baseApp = ctx.savedMarks = undefined;
          ctx.focusState.focused = false;
        }
        const textOut = parsed?.text || parsed?.title || '';
        if ((read || c.label) && textOut) {
          ctx.readings.push({
            stepIndex: ctx.stepIndex,
            ...(c.label ? { label: String(c.label) } : {}),
            text: parsed?.title && parsed?.text ? `${parsed.title}\n${parsed.text}` : textOut,
            windowTitle: parsed?.title || parsed?.url,
          });
        }
        return {
          handled: true,
          hasMoreStepFields: false,
          ok: true,
          action: [...outcomes, `chrome:open(${c.url})`].join('+'),
          detail: parsed?.tabId ? `tab=${parsed.tabId}${parsed.title ? ` "${parsed.title}"` : ''}` : c.url,
          ...(textOut ? { text: parsed?.title && parsed?.text ? `${parsed.title}\n${parsed.text}` : textOut } : {}),
        };
      }

      if (op === 'list-tabs') {
        const { stdout } = await execFileAsync(chromeSh, ['list-tabs'], { timeout: 6000, env: process.env });
        const tabs = JSON.parse(stdout);
        if (!Array.isArray(tabs)) throw new Error('Invalid browser tab list');
        const compact = tabs.map(({ browser, tabId, windowIndex, active, title, url }) => ({
          browser, tabId, windowIndex, active, title: title?.slice(0, 65), url: url?.slice(0, 100),
        }));
        let used = 2;
        const shown = [];
        for (const tab of compact) {
          used += JSON.stringify(tab).length + 1;
          if (used > 4000) break;
          shown.push(tab);
        }
        const text = JSON.stringify(shown.length < tabs.length ? { tabs: shown, total: tabs.length, truncated: true } : shown);
        ctx.readings.push({
          stepIndex: ctx.stepIndex,
          ...(c.label ? { label: String(c.label) } : { label: 'chrome_tabs' }),
          text,
        });
        return {
          handled: true,
          hasMoreStepFields: false,
          ok: true,
          action: [...outcomes, 'chrome:list-tabs'].join('+'),
          text,
        };
      }

      const tabId = String(c.tabId || ctx.lastChromeTabId || '').trim();
      if (!tabId) {
        return {
          handled: true,
          ok: false,
          action: `chrome:${op}`,
          abortedReason: `chrome.${op} requires tabId (or a preceding chrome.open step in the same batch)`,
        };
      }

      if (op === 'goto') {
        await execFileAsync(chromeSh, ['goto', tabId, String(c.url || '')], { timeout: 8000, env: process.env });
        await execFileAsync(chromeSh, ['wait', tabId], { timeout: 8000, env: process.env });
        ctx.pendingChromeTabs?.delete(tabId);
        return { handled: true, hasMoreStepFields: false, ok: true, action: [...outcomes, `chrome:goto(${c.url})`].join('+') };
      }

      if (op === 'front') {
        await execFileAsync(chromeSh, ['front', tabId], { timeout: 6000, env: process.env });
        ctx.baseWin = ctx.basePid = ctx.baseApp = ctx.savedMarks = undefined;
        ctx.focusState.focused = false;
        return { handled: true, hasMoreStepFields: false, ok: true, action: [...outcomes, `chrome:front(${tabId})`].join('+') };
      }

      if (op === 'close') {
        const { stdout } = await execFileAsync(chromeSh, ['close', tabId], { timeout: 5000, env: process.env });
        if (stdout.trim() !== 'ok') throw new Error('Could not verify tab closure');
        ctx.pendingChromeTabs?.delete(tabId);
        if (ctx.lastChromeTabId === tabId) ctx.lastChromeTabId = undefined;
        return { handled: true, hasMoreStepFields: false, ok: true, action: [...outcomes, `chrome:close(${tabId})`].join('+') };
      }

      if (op === 'read') {
        // Loading and reading share one tab lookup, including for existing tabs.
        const { stdout } = await execFileAsync(chromeSh, ['read', tabId], { timeout: 8000 });
        const text = stdout.trim();
        const page = JSON.parse(text);
        if (!page?.url || typeof page.text !== 'string') throw new Error('Invalid Chrome page read');
        ctx.pendingChromeTabs?.delete(tabId);
        ctx.readings.push({ stepIndex: ctx.stepIndex, ...(c.label ? { label: String(c.label) } : {}), text });
        return { handled: true, ok: true, action: `chrome:read(${tabId})`, text };
      }

      if (op === 'js') {
        if (!c.code) throw new Error('Missing Chrome JavaScript expression');
        if (ctx.pendingChromeTabs?.has(tabId)) {
          await execFileAsync(chromeSh, ['wait', tabId], { timeout: 8000 });
          ctx.pendingChromeTabs?.delete(tabId);
        }
        const jsExpr = String(c.code);
        const { stdout } = await new Promise((resolve, reject) => {
          const child = execFile(chromeSh, ['js', tabId, '-'], { timeout: 8000, env: process.env }, (err, out) => {
            if (err) reject(err);
            else resolve({ stdout: out });
          });
          child.stdin?.end(jsExpr);
        });
        const text = String(stdout || '').trim();
        ctx.readings.push({
          stepIndex: ctx.stepIndex,
          ...(c.label ? { label: String(c.label) } : {}),
          text,
        });
        return {
          handled: true,
          hasMoreStepFields: false,
          ok: true,
          action: [...outcomes, `chrome:${op}(${tabId})`].join('+'),
          text,
        };
      }
      throw new Error('Unsupported Chrome operation');
    } catch (err) {
      return {
        handled: true,
        ok: false,
        action: `chrome:${op}`,
        abortedReason: err.stderr?.trim() || err.message || 'chrome_step_failed',
      };
    }
  }

  if (outcomes.length === 0) {
    return { handled: false, ok: true, action: '' };
  }

  const hasMore = Boolean(
    step.sequence ||
      step.clickElement ||
      step.ax ||
      step.mark !== undefined ||
      step.click ||
      step.menu ||
      step.type ||
      step.hotkey ||
      step.read ||
      step.inspect ||
      step.waitMs,
  );
  return {
    handled: true,
    hasMoreStepFields: hasMore,
    ok: true,
    action: outcomes.join('+'),
  };
}
