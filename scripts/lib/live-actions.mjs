#!/usr/bin/env node
/**
 * Live Computer-Use Action Helpers for Steward:
 *   - perceive [window-id] [pid]
 *   - act-mark <mark-id> [click|double|right] [--type "<text>"] [--enter]
 *   - batch-act [pid] [window-id] '<steps-json>'
 *   - annotate <callout|box|circle|pointer|clear> [args...]
 *
 * `batch-act` executes multi-step click + navigate + read workflows directly over the
 * warm `$STEWARD_HOME/.helper.sock` Unix socket (~0.2 ms RPC, zero child-process overhead),
 * supporting live AX element clicks (`ax` / `clickElement` / `sequence`), Set-of-Mark IDs
 * (`mark`), coordinates (`click`), menus (`menu`), keyboard (`type` / `hotkey`), and inline
 * AX screen text / element reads (`read` / `inspect`).
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { reportRefusal } from './cursor-events.mjs';
import { executePlaybookLifecycleStep, resolveOpenedApp, quitApp } from './live-playbook-steps.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const HELPER_BIN = process.env.STEWARD_HELPER_BIN || path.join(ROOT_DIR, 'native/macos/bin/steward-helper');
const STEWARD_HOME = path.resolve(process.env.STEWARD_HOME || path.join(os.homedir(), '.steward'));
const MARKS_PATH = path.join(STEWARD_HOME, 'live-marks.json');
const OVERLAYS_FALLBACK_PATH = path.join(STEWARD_HOME, 'overlays.json');
const BIDI_MARKS_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function resolveHelperSocketPath() {
  if (process.env.STEWARD_HELPER_NO_SOCKET === '1') return null;
  if (process.env.STEWARD_HELPER_SOCK) return process.env.STEWARD_HELPER_SOCK;
  const preferred = path.join(STEWARD_HOME, '.helper.sock');
  if (Buffer.byteLength(preferred, 'utf8') <= 96) return preferred;
  const digest = crypto.createHash('sha256').update(STEWARD_HOME).digest('hex').slice(0, 14);
  return path.join('/tmp', `stw-hlp-${digest}.sock`);
}

function parseJsonLine(raw) {
  const lines = String(raw || '')
    .trim()
    .split('\n')
    .filter((l) => l.trim().startsWith('{') || l.trim().startsWith('['));
  const last = lines.pop() || String(raw || '').trim();
  return JSON.parse(last);
}

function callHelperViaSocket(sockPath, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 10000;
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    let settled = false;
    let buf = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`helper_socket_timeout_${timeoutMs}ms`));
    }, timeoutMs);

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };

    sock.on('error', finishErr);
    sock.on('connect', () => {
      const payload = JSON.stringify({
        id: `b_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
        args,
        ...(options.speed ? { speed: options.speed } : {}),
        ...(typeof options.verifyDelta === 'boolean' ? { verifyDelta: options.verifyDelta } : {}),
      });
      sock.write(`${payload}\n`);
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.end();
      try {
        const res = JSON.parse(buf.slice(0, nl));
        resolve({
          exitCode: Number(res.exitCode ?? 0),
          stdout: String(res.stdout ?? '').trim(),
          stderr: String(res.stderr ?? '').trim(),
        });
      } catch (err) {
        reject(err);
      }
    });
    sock.on('close', () => {
      if (!settled) finishErr(new Error('helper_socket_closed_early'));
    });
  });
}

async function runHelperFull(args, timeoutMs = 10000, rpcOptions = {}) {
  // Unknown verbs fail closed on helpers predating pointer-free input.
  if (['click', 'right-click', 'move', 'drag', 'scroll', 'click-button', 'click-element', 'focus-chat-input', 'menu-click'].includes(args[0])) {
    args = ['safe-' + args[0], ...args.slice(1)];
  }
  const sockPath = resolveHelperSocketPath();
  if (sockPath && fsSync.existsSync(sockPath)) {
    try {
      const res = await callHelperViaSocket(sockPath, args, { ...rpcOptions, timeoutMs });
      if (res.exitCode !== 0) {
        const err = new Error(res.stderr || res.stdout || `helper_exit_${res.exitCode}`);
        err.exitCode = res.exitCode;
        err.stdout = res.stdout;
        err.stderr = res.stderr;
        throw err;
      }
      return res.stdout;
    } catch (err) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(err?.code)) throw err;
      // Socket connection failed; fall through to binary spawn
    }
  }
  const { stdout } = await execFileAsync(HELPER_BIN, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env,
      STEWARD_HOME,
      ...(rpcOptions.speed ? { STEWARD_ACTION_SPEED: rpcOptions.speed } : {}),
      ...(typeof rpcOptions.verifyDelta === 'boolean'
        ? { STEWARD_VERIFY_UI_DELTA: rpcOptions.verifyDelta ? '1' : '0' }
        : {}),
    },
  });
  return stdout.trim();
}

async function runHelper(args, timeoutMs = 10000, rpcOptions = {}) {
  return runHelperFull(args, timeoutMs, rpcOptions);
}

async function postInternalOverlay(method, body) {
  const baseUrl = process.env.STEWARD_LOCAL_URL || 'http://127.0.0.1:8443';
  let token = process.env.STEWARD_INTERNAL_TOKEN || '';
  if (!token) {
    token = (await fs.readFile(path.join(STEWARD_HOME, '.internal-token'), 'utf8').catch(() => '')).trim();
  }
  try {
    const res = await fetch(`${baseUrl}/internal/overlay`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-steward-internal-token': token } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(1200),
    });
    if (res.ok) {
      return await res.json();
    }
  } catch {
    // Host daemon not listening (e.g. standalone CLI test); persist fallback file
  }
  if (method === 'DELETE') {
    await fs.writeFile(OVERLAYS_FALLBACK_PATH, JSON.stringify({ overlays: [] }, null, 2) + '\n', 'utf8');
    return { ok: true, overlays: [] };
  }
  const existing = await fs
    .readFile(OVERLAYS_FALLBACK_PATH, 'utf8')
    .then((r) => JSON.parse(r))
    .catch(() => ({ overlays: [] }));
  const now = Date.now();
  const ttlMs = Number(body?.ttlMs ?? 8000);
  const item = {
    id: `ov_${now}_${Math.random().toString(16).slice(2, 6)}`,
    kind: body?.kind || 'callout',
    x: Number(body?.x ?? 0),
    y: Number(body?.y ?? 0),
    ...(body?.width !== undefined ? { width: Number(body.width) } : {}),
    ...(body?.height !== undefined ? { height: Number(body.height) } : {}),
    ...(body?.label ? { label: String(body.label) } : {}),
    color: body?.color || 'amber',
    ...(body?.windowId ? { windowId: String(body.windowId) } : {}),
    screenWidth: 1440,
    screenHeight: 900,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
  };
  const overlays = [...(Array.isArray(existing.overlays) ? existing.overlays : []), item].slice(-24);
  await fs.mkdir(STEWARD_HOME, { recursive: true });
  await fs.writeFile(OVERLAYS_FALLBACK_PATH, JSON.stringify({ overlays }, null, 2) + '\n', 'utf8');
  return { ok: true, annotation: item, overlays };
}

async function cmdPerceive(args) {
  let winId = '';
  let pid = '';
  for (const a of args) {
    if (/^\d+$/.test(a) && !pid) {
      pid = a;
    } else if (!winId) {
      winId = a;
    }
  }
  if (!pid && winId) {
    try {
      const wins = parseJsonLine(await runHelper(['list-windows'], 5000));
      const hit = Array.isArray(wins) ? wins.find((w) => w.id === winId) : null;
      if (hit?.pid) pid = String(hit.pid);
    } catch {}
  }

  const outDir = path.join(STEWARD_HOME, 'screenshots');
  await fs.mkdir(outDir, { recursive: true });
  const outImg = path.join(outDir, `perceive_${Date.now()}.jpg`);
  const raw = await runHelper(['perceive', pid, winId, outImg], 12000);
  const parsed = parseJsonLine(raw);
  await fs.mkdir(STEWARD_HOME, { recursive: true });
  await fs.writeFile(MARKS_PATH, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(parsed));
}

async function loadSavedMarks() {
  const raw = await fs.readFile(MARKS_PATH, 'utf8');
  return JSON.parse(raw);
}

function normalizeAxClickSpec(rawSpec) {
  if (typeof rawSpec === 'string') {
    const trimmed = rawSpec.trim();
    return { label: trimmed };
  }
  if (rawSpec && typeof rawSpec === 'object') {
    return rawSpec;
  }
  return null;
}

function stepRequiresForegroundFocus(step) {
  if (!step || typeof step !== 'object') return false;
  // A point or element must stand on its own. Never steal focus to make it work.
  if (step.mark !== undefined || step.click || step.ax || step.clickElement || step.sequence || step.menu) return false;
  return Boolean(step.focus || step.type || step.enter || step.hotkey);
}

async function runSingleAxClick(pid, windowId, specInput, verifyDelta = true) {
  const specObj = normalizeAxClickSpec(specInput);
  if (!specObj) {
    return { ok: false, abortedReason: 'Invalid AX clickElement spec' };
  }
  const invokeClick = async (specToUse) => {
    try {
      const raw = await runHelper(
        ['click-element', String(pid), String(windowId), JSON.stringify(specToUse)],
        6000,
        { verifyDelta },
      );
      return parseJsonLine(raw);
    } catch (err) {
      if (err?.stdout) {
        try {
          return { ...parseJsonLine(err.stdout), ok: false, clicked: false };
        } catch {}
      }
      return { ok: false, clicked: false, error: err?.stderr || err?.message || 'click_element_failed' };
    }
  };

  const res = await invokeClick(specObj);
  // A successful dispatch can have delayed effects. Never replay a click on
  // missing visual feedback. Attach a fresh read so the operator can reconcile.
  if (res?.ok && res.clicked && verifyDelta && res.delta?.uiChanged === false) {
    const observed = await readWindowAxClean(pid, windowId, 1200).catch(() => null);
    return {
      ok: false, label: res.label || specObj.label, delta: res.delta,
      text: observed?.text,
      abortedReason: 'Click dispatched but no UI change observed. Check the result before continuing. Do not replay this step.',
    };
  }

  if (!res?.ok || !res?.clicked) {
    return {
      ok: false,
      label: specObj.label || specObj.title || specObj.titleContains || specObj.description || specObj.identifier || '',
      abortedReason: res?.skipped ? res.reason : res?.error || res?.reason || 'click_element_not_matched',
    };
  }
  return {
    ok: true,
    label: res.label || specObj.label || specObj.title || '',
    method: res.method || 'ax_press',
    x: res.x,
    y: res.y,
    delta: res.delta,
  };
}

async function readWindowAxClean(pid, windowId, maxChars = 4000) {
  const invalidTarget = data => data?.trusted === false || data?.matchedWindow === false
    || (data?.windowId && data.windowId !== windowId) || (data?.pid && data.pid !== Number(pid));
  let parsed;
  try {
    parsed = parseJsonLine(await runHelper(['read-ax', String(pid), String(windowId)], 5000));
  } catch (err) {
    if (err.stdout) {
      try { parsed = parseJsonLine(err.stdout); } catch {}
    }
    parsed ??= { error: 'AX read failed' };
  }
  if (invalidTarget(parsed)) {
    return { ok: false, text: '', abortedReason: parsed.error || 'Untrusted or mismatched window' };
  }
  let cleanText = String(parsed?.text || '').replace(BIDI_MARKS_RE, '').trim();
  let recovery;
  if (parsed?.error || !cleanText) {
    // Re-read only the requested window, never the action that led here.
    const ui = parseJsonLine(await runHelper(['inspect-ui', String(pid), String(windowId), '--all'], 5000));
    if (invalidTarget(ui) || !ui?.matchedWindow || !ui.trusted || ui.error || !Array.isArray(ui.elements)) {
      return { ok: false, text: '', abortedReason: ui.error || 'Could not verify the fallback inspection' };
    }
    cleanText = ui.elements.filter(e => e.role !== 'AXSecureTextField' && e.subrole !== 'AXSecureTextField')
      .map(e => [e.title, e.description, e.value].filter(Boolean).join(' '))
      .filter(Boolean).join('\n').replace(BIDI_MARKS_RE, '').trim();
    if (!cleanText) return { ok: false, text: '', abortedReason: 'No readable text in either window reader' };
    recovery = { failed: 'read-ax', reason: parsed?.error || 'Empty window text', used: 'inspect-ui' };
  }
  const clipped = cleanText.length > maxChars ? cleanText.slice(-maxChars) : cleanText;
  return {
    ok: true,
    recovery,
    text: clipped,
    windowTitle: parsed?.focusedTitle || undefined,
    dialogs: Array.isArray(parsed?.dialogs) ? parsed.dialogs : [],
  };
}

async function executeSingleMarkOrStep(step, ctx) {
  const unsupported = ['drag', 'move', 'hover', 'scroll'].find(key => Object.hasOwn(step, key));
  if (unsupported) {
    await reportRefusal(unsupported === 'hover' ? 'move' : unsupported, 'requires_system_pointer');
    return { ok: false, action: unsupported, abortedReason: 'requires_system_pointer' };
  }
  if (step.click && step.mark === undefined && (!Number.isFinite(step.click.x) || !Number.isFinite(step.click.y))) {
    await reportRefusal('click', 'invalid_target');
    return { ok: false, action: 'click', abortedReason: 'invalid_target' };
  }
  const lifecycle = await executePlaybookLifecycleStep(step, ctx, runHelper);
  if (lifecycle.handled && !lifecycle.ok) {
    return {
      ok: false,
      action: lifecycle.action,
      abortedReason: lifecycle.abortedReason,
    };
  }
  if (lifecycle.handled && !lifecycle.hasMoreStepFields) {
    return {
      ok: true,
      action: lifecycle.action,
      ...(lifecycle.detail ? { detail: lifecycle.detail } : {}),
      ...(lifecycle.text !== undefined ? { text: lifecycle.text } : {}),
    };
  }

  const pid = step.pid || ctx.basePid || ctx.savedMarks?.pid;
  const windowId = step.windowId || ctx.baseWin || ctx.savedMarks?.windowId;
  let targetX = step.click?.x;
  let targetY = step.click?.y;
  const expected = [];
  let markLabel = '';

  if (step.mark !== undefined) {
    const marks = Array.isArray(ctx.savedMarks?.marks) ? ctx.savedMarks.marks : [];
    const found = marks.find((m) => Number(m.id) === Number(step.mark));
    if (!found) {
      await reportRefusal('click', 'stale_target');
      return { ok: false, action: `mark:${step.mark}`, abortedReason: `Mark #${step.mark} not found in latest perceive snapshot` };
    }
    const age = Date.now() - Date.parse(ctx.savedMarks?.capturedAt ?? '');
    if (!ctx.savedMarks?.ok || ctx.savedMarks.pid !== pid || ctx.savedMarks.windowId !== windowId ||
        !Number.isFinite(age) || age < 0 || age > 30000 || !found.enabled || !found.label) {
      await reportRefusal('click', 'stale_target');
      return { ok: false, action: 'mark', abortedReason: 'stale_target' };
    }
    // OCR text alone cannot authorize activation. The live AX hit must match too.
    expected.push('--expected-label', found.label);
    if (found.source === 'ax') {
      const { x, y, width, height } = found.bounds;
      expected.push('--expected-role', found.role, '--expected-frame', [x, y, width, height].join(','));
    }
    targetX = found.x;
    targetY = found.y;
    markLabel = found.label || found.role;
  }

  if (!pid || !windowId) {
    return {
      ok: false,
      action: 'resolve_target',
      abortedReason: 'Missing target pid or windowId (pass pid/windowId to batch-act or run perceive first)',
    };
  }

  if (stepRequiresForegroundFocus(step) && !ctx.focusState.focused) {
    const focus = parseJsonLine(await runHelper(['focus', String(pid), String(windowId)], 6000));
    if (!focus.verified) return { ok: false, action: 'focus', abortedReason: 'Could not verify focus' };
    ctx.focusState.focused = true;
  }

  const actionsTaken = lifecycle.handled && lifecycle.action ? [lifecycle.action] : [];
  let lastDetail = undefined;
  let lastDelta = undefined;
  let readTextOut = undefined;
  let elementsOut = undefined;

  // Calculator exposes the arithmetic keys as Add and Subtract in its AX tree.
  const axLabel = input => {
    if (ctx.baseApp !== 'Calculator' || pid !== ctx.basePid || typeof input !== 'string') return input;
    if (/^clear$/i.test(input)) return { containsLabels: ['Clear'] };
    return /^(plus|\+)$/i.test(input) ? 'Add' : /^(minus|-)$/i.test(input) ? 'Subtract' : input;
  };

  if (Array.isArray(step.sequence) && step.sequence.length > 0) {
    const labels = [];
    for (let idx = 0; idx < step.sequence.length; idx++) {
      const item = step.sequence[idx];
      // Fast delta strategy: skip 65ms ScreenCaptureKit luma polls on intermediate sequence steps,
      // and verify UI delta on the final item of the sequence!
      const verify = idx === step.sequence.length - 1;
      const r = await runSingleAxClick(pid, windowId, axLabel(item), verify);
      if (!r.ok) {
        return {
          ok: false,
          action: `sequence[${idx}]:${r.label || 'element'}`,
          detail: labels.length > 0 ? `completed before failure: ${labels.join(' -> ')}` : undefined,
          delta: r.delta, text: r.text,
          abortedReason: r.abortedReason,
        };
      }
      labels.push(r.label || `#${idx + 1}`);
      lastDelta = r.delta || lastDelta;
    }
    actionsTaken.push(`sequence(${labels.join(' -> ')})`);
    lastDetail = `${step.sequence.length} AX clicks`;
  }

  const singleAx = step.clickElement ?? step.ax;
  if (singleAx !== undefined) {
    const r = await runSingleAxClick(pid, windowId, axLabel(singleAx), true);
    if (!r.ok) {
      return {
        ok: false,
        action: `click-element:${r.label || 'element'}`,
        delta: r.delta, text: r.text,
        abortedReason: r.abortedReason,
      };
    }
    actionsTaken.push(`click-element:${r.label || 'element'}`);
    lastDetail = `${r.method} (${Math.round(r.x ?? 0)}, ${Math.round(r.y ?? 0)})`;
    lastDelta = r.delta || lastDelta;
  }

  if (step.menu) {
    const menuRaw = await runHelper(['menu-click', String(pid), String(step.menu)], 6000);
    const menuJson = parseJsonLine(menuRaw);
    if (!menuJson.ok || !menuJson.clicked) {
      return {
        ok: false,
        action: `menu:${step.menu}`,
        detail: menuJson.matchedPath || menuJson.error,
        abortedReason: menuJson.error || 'menu_click_failed',
      };
    }
    actionsTaken.push(`menu:${step.menu}`);
    lastDetail = menuJson.matchedPath;
  }

  if (targetX !== undefined && targetY !== undefined) {
    const helperCmd = step.click?.right ? 'right-click' : 'click';
    const clickArgs = [helperCmd, String(Math.round(targetX)), String(Math.round(targetY))];
    if (!step.click?.right && step.click?.double) {
      clickArgs.push('double');
    }
    clickArgs.push('--pid', String(pid), '--window', String(windowId));
    try {
      const receipt = parseJsonLine(await runHelper([...clickArgs, ...expected], 6000));
      if (!receipt?.ok || !receipt.clicked || (step.type && receipt.method !== 'ax_focus')) {
        return { ok: false, action: helperCmd, abortedReason: 'unverified' };
      }
      ctx.focusState.focused = true;
    } catch (err) {
      return {
        ok: false,
        action: step.mark !== undefined ? `act-mark:${step.mark}` : 'click',
        abortedReason: err.stdout?.trim() || err.stderr?.trim() || err.message || 'click_refused',
      };
    }
    actionsTaken.push(step.mark !== undefined ? `act-mark:${step.mark}${markLabel ? ` (${markLabel})` : ''}` : 'click');
    lastDetail = `(${Math.round(targetX)}, ${Math.round(targetY)})`;
  }

  if (typeof step.type === 'string' && step.type.length > 0) {
    const typeArgs = ['type', step.type, '--pid', String(pid), '--window', String(windowId)];
    if (step.enter) typeArgs.push('--enter');
    try {
      await runHelper(typeArgs, 8000);
    } catch (err) {
      return {
        ok: false,
        action: 'type',
        abortedReason: err.stderr?.trim() || err.message || 'type_refused',
      };
    }
    actionsTaken.push('type');
  } else if (step.enter && targetX !== undefined) {
    try {
      await runHelper(['hotkey', 'return', '--pid', String(pid), '--window', String(windowId)], 4000);
    } catch (err) {
      return { ok: false, action: 'enter', abortedReason: err.message };
    }
    actionsTaken.push('enter');
  }

  if (step.hotkey) {
    try {
      await runHelper(['hotkey', String(step.hotkey), '--pid', String(pid), '--window', String(windowId)], 5000);
    } catch (err) {
      return {
        ok: false,
        action: `hotkey:${step.hotkey}`,
        abortedReason: err.stderr?.trim() || err.message || 'hotkey_refused',
      };
    }
    actionsTaken.push(`hotkey:${step.hotkey}`);
  }

  if (step.waitMs && Number(step.waitMs) > 0) {
    await new Promise((r) => setTimeout(r, Math.min(5000, Number(step.waitMs))));
  }

  if (step.read) {
    const readOpts = typeof step.read === 'object' ? step.read : {};
    const maxChars = Number(readOpts.maxChars ?? 4000);
    const rd = await readWindowAxClean(pid, windowId, maxChars);
    if (!rd.ok) {
      return {
        ok: false,
        action: actionsTaken.length > 0 ? `${actionsTaken.join('+')}+read` : 'read',
        abortedReason: rd.abortedReason,
      };
    }
    readTextOut = rd.text;
    actionsTaken.push(readOpts.label ? `read:${readOpts.label}` : 'read');
    ctx.readings.push({
      stepIndex: ctx.stepIndex,
      ...(rd.recovery ? { recovery: rd.recovery } : {}),
      ...(readOpts.label ? { label: String(readOpts.label) } : {}),
      text: rd.text,
      ...(rd.windowTitle ? { windowTitle: rd.windowTitle } : {}),
    });
  }

  if (step.inspect) {
    const inspOpts = typeof step.inspect === 'object' ? step.inspect : {};
    const inspArgs = ['inspect-ui', String(pid), String(windowId)];
    if (inspOpts.all) inspArgs.push('--all');
    const inspRaw = await runHelper(inspArgs, 6000);
    const inspJson = parseJsonLine(inspRaw);
    const maxEls = Number(inspOpts.maxElements ?? 80);
    elementsOut = Array.isArray(inspJson?.elements) ? inspJson.elements.slice(0, maxEls) : [];
    actionsTaken.push('inspect');
  }

  if (!actionsTaken.length && !step.waitMs && !step.focus) {
    return { ok: false, action: 'step', abortedReason: 'No supported action in step' };
  }
  return {
    ok: true,
    action: actionsTaken.join('+') || (step.focus ? 'focus' : 'wait'),
    ...(lastDetail ? { detail: lastDetail } : {}),
    ...(readTextOut !== undefined ? { text: readTextOut } : {}),
    ...(elementsOut !== undefined ? { elements: elementsOut } : {}),
    ...(lastDelta ? { delta: lastDelta } : {}),
  };
}

async function cmdActMark(args) {
  const markId = Number(args[0]);
  if (!Number.isInteger(markId) || markId <= 0) {
    console.log(JSON.stringify({ ok: false, error: 'Usage: act-mark <mark-id> [click|double|right] [--type "<text>"] [--enter]' }));
    process.exit(1);
  }
  let doubleClick = false;
  let rightClick = false;
  let typeText = undefined;
  let pressEnter = false;

  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === 'double' || a === '--double') doubleClick = true;
    else if (a === 'right' || a === '--right') rightClick = true;
    else if (a === '--enter') pressEnter = true;
    else if ((a === 'type' || a === '--type') && i + 1 < args.length) typeText = args[++i];
  }

  const saved = await loadSavedMarks().catch(() => null);
  if (!saved) {
    console.log(JSON.stringify({ ok: false, error: 'No perceive snapshot found. Run `steward-os.sh perceive` first.' }));
    process.exit(1);
  }

  const focusState = { focused: false };

  const res = await executeSingleMarkOrStep(
    {
      mark: markId,
      click: { x: 0, y: 0, double: doubleClick, right: rightClick },
      type: typeText,
      enter: pressEnter,
    },
    { savedMarks: saved, basePid: saved.pid, baseWin: saved.windowId, focusState, readings: [], stepIndex: 0 },
  );
  console.log(JSON.stringify(res));
  process.exit(res.ok ? 0 : 1);
}

function parseBatchCliArgs(args) {
  // Supports:
  //   batch-act '<steps-json>'
  //   batch-act <pid> <window-id> '<steps-json>'
  //   batch-act <window-id> '<steps-json>'
  let cliPid = undefined;
  let cliWin = undefined;
  let rawJson = '';
  for (const a of args) {
    const t = String(a || '').trim();
    if (!t) continue;
    if (t.startsWith('[')) {
      rawJson = t;
    } else if (/^\d+$/.test(t) && !cliPid) {
      cliPid = Number(t);
    } else if (!cliWin) {
      cliWin = t;
    }
  }
  return { cliPid, cliWin, rawJson };
}

async function cmdBatchAct(args) {
  const started = Date.now();
  const { cliPid, cliWin, rawJson } = parseBatchCliArgs(args);
  let steps;
  try {
    steps = JSON.parse(rawJson);
    if (!Array.isArray(steps) || !steps.length || steps.some(s => !s || typeof s !== 'object' || Array.isArray(s))) {
      throw new Error('Expected a non-empty array of step objects');
    }
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: `Invalid batch-act steps JSON: ${err.message}` }));
    process.exit(1);
  }

  const startsWithLifecycle =
    steps[0]?.openApp !== undefined ||
    steps[0]?.switchWindow !== undefined ||
    steps[0]?.closeApp !== undefined ||
    steps[0]?.chrome !== undefined;
  const saved = startsWithLifecycle && !cliPid && !cliWin ? null : await loadSavedMarks().catch(() => null);
  let basePid = cliPid || steps[0].pid || saved?.pid;
  let baseWin = cliWin || steps[0].windowId || saved?.windowId;
  if (!basePid && baseWin) {
    try {
      const wins = parseJsonLine(await runHelper(['list-windows'], 4000));
      const hit = Array.isArray(wins) ? wins.find((w) => w.id === baseWin) : null;
      if (hit?.pid) basePid = Number(hit.pid);
    } catch {}
  }

  const focusState = { focused: false };
  const outcomes = [];
  const readings = [];
  const stepCtx = { savedMarks: saved, basePid, baseWin, focusState, readings };
  let abortedEarly = false;
  let abortedReason = undefined;

  for (let i = 0; i < steps.length; i++) {
    // A label selector can appear as its own step between two sequences.
    // Only normalize a standalone selector, never fields on another action.
    const raw = steps[i];
    const st = Object.keys(raw).length === 1 && Array.isArray(raw.containsLabels)
      ? { ax: raw }
      : raw;
    const hasLifecycleTargetSwitch =
      st.openApp !== undefined || st.switchWindow !== undefined || st.closeApp !== undefined || st.chrome !== undefined;
    const checkPid = st.pid || basePid;
    const checkWin = st.windowId || baseWin;
    if (i > 0 && !hasLifecycleTargetSwitch && focusState.focused && stepRequiresForegroundFocus(st) && checkPid && checkWin) {
      try {
        const focusRaw = await runHelper(['verify-focus', String(checkPid), String(checkWin)], 3000);
        const focusJson = parseJsonLine(focusRaw);
        if (!focusJson.verified) {
          abortedEarly = true;
          abortedReason = `Focus shifted before step ${i + 1} (${focusJson.reason || 'unverified'})`;
          outcomes.push({ stepIndex: i, ok: false, action: 'focus-guard', abortedReason });
          break;
        }
      } catch (err) {
        abortedEarly = true;
        abortedReason = `Could not verify focus before step ${i + 1}`;
        outcomes.push({ stepIndex: i, ok: false, action: 'focus-guard', abortedReason });
        break;
      }
    }

    stepCtx.stepIndex = i;
    const start = performance.now();
    const out = await executeSingleMarkOrStep(st, stepCtx).catch(err => ({
      ok: false, action: 'step', abortedReason: err.message,
    }));
    basePid = stepCtx.basePid;
    baseWin = stepCtx.baseWin;
    outcomes.push({ stepIndex: i, durationMs: Math.round(performance.now() - start), ...out });
    if (!out.ok) {
      abortedEarly = true;
      abortedReason = out.abortedReason || `Step ${i + 1} failed`;
      break;
    }
  }

  const completedCount = outcomes.filter((o) => o.ok).length;
  const result = {
    ok: !abortedEarly && completedCount === steps.length,
    completedCount,
    totalSteps: steps.length,
    abortedEarly,
    abortedReason,
    outcomes,
    ...(readings.length > 0 ? { readings } : {}),
    durationMs: Date.now() - started,
  };
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}

async function cmdAnnotate(args) {
  const sub = (args[0] || '').toLowerCase();
  if (!sub || sub === 'clear') {
    const res = await postInternalOverlay('DELETE');
    console.log(JSON.stringify(res));
    return;
  }

  if (sub.startsWith('{')) {
    const body = JSON.parse(args[0]);
    const res = await postInternalOverlay('POST', body);
    console.log(JSON.stringify(res));
    return;
  }

  let color = 'amber';
  let ttlMs = 10000;
  let windowId = undefined;
  const pos = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--color' && i + 1 < args.length) color = args[++i];
    else if (args[i] === '--ttl' && i + 1 < args.length) ttlMs = Number(args[++i]);
    else if (args[i] === '--window' && i + 1 < args.length) windowId = args[++i];
    else pos.push(args[i]);
  }

  const x = Number(pos[0]);
  const y = Number(pos[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    console.log(JSON.stringify({ ok: false, error: 'Usage: annotate <callout|box|circle|pointer|clear> <x> <y> ...' }));
    process.exit(1);
  }

  let body;
  if (sub === 'box') {
    body = {
      kind: 'box',
      x,
      y,
      width: Number(pos[2] || 120),
      height: Number(pos[3] || 48),
      label: pos[4],
      color,
      ttlMs,
      windowId,
    };
  } else if (sub === 'circle') {
    const r = Number(pos[2] || 36);
    body = {
      kind: 'circle',
      x,
      y,
      width: r * 2,
      height: r * 2,
      label: pos[3],
      color,
      ttlMs,
      windowId,
    };
  } else {
    body = {
      kind: sub === 'pointer' ? 'pointer' : 'callout',
      x,
      y,
      label: pos[2],
      color,
      ttlMs,
      windowId,
    };
  }

  const res = await postInternalOverlay('POST', body);
  console.log(JSON.stringify(res));
}

const topCmd = process.argv[2];
const restArgs = process.argv.slice(3);
switch (topCmd) {
  case 'quit-app': {
    const start = performance.now();
    const result = await quitApp(restArgs[0], restArgs[1], runHelper);
    console.log(JSON.stringify({ ...result, elapsedMs: Math.round(performance.now() - start) }));
    break;
  }
  case 'resolve-open-app': {
    const result = await resolveOpenedApp(restArgs[0], runHelper);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    break;
  }
  case 'perceive':
    await cmdPerceive(restArgs);
    break;
  case 'act-mark':
    await cmdActMark(restArgs);
    break;
  case 'batch-act':
    await cmdBatchAct(restArgs);
    break;
  case 'annotate':
    await cmdAnnotate(restArgs);
    break;
  default:
    console.log(JSON.stringify({ ok: false, error: `Unknown live-actions command: ${topCmd || '(none)'}` }));
    process.exit(1);
}
