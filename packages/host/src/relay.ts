import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  chatTitlesMatch,
  isIdeQuickActionKind,
  normalizeChatPanel,
  stripRoutingPreamble,
  type IdeActionKind,
  type IdeActionResult,
  type ScreenshotPair,
  type StewardConfig,
  type StripRoutingPreambleOptions,
  type StructuredOutput,
  type WindowEntry,
  type WindowFocusResponse,
  type WindowFocusVerification,
} from '@steward/shared';
import type { AuditAndJournalStore } from './audit.js';
import type { StewardPaths } from './config.js';
import type { ControlManager } from './control.js';
import type { WindowInventory } from './inventory.js';
import { appsMatch, verifyWindowForRepo } from './repo-context.js';
import type { ScriptRunner } from './scripts-runner.js';

export type ScreenshotMode = 'none' | 'single' | 'before_after';

export interface RelayResult {
  delivered: boolean;
  refused?: boolean;
  alreadyDelivered?: boolean;
  recoveredAfterError?: boolean;
  reason?: string;
  error?: string;
  expectedRepo?: string;
  expectedApp?: string;
  actualProjectPath?: string | null;
  selectedChat?: string;
  panel?: string;
  expectedChat?: string;
  actualChat?: string;
  availableChats?: string[];
  windowId: string;
  app: string;
  message: string;
  reply?: StructuredOutput | null;
  screenshots?: ScreenshotPair;
  screenshotUrl?: string;
  modalHandled?: string;
}

function normalizeMatchText(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function buildTextProbes(message: string): string[] {
  const normFull = normalizeMatchText(message);
  if (!normFull) return [];
  const probes: string[] = [];
  const add = (candidate: string) => {
    const clean = normalizeMatchText(candidate);
    if (!clean) return;
    if (normFull.length >= 12 && clean.length < 8) return;
    if (!probes.includes(clean)) probes.push(clean);
  };
  if (normFull.length <= 80) {
    add(normFull);
  } else {
    let head80 = normFull.slice(0, 80);
    const sp80 = head80.lastIndexOf(' ');
    if (sp80 >= 40) head80 = head80.slice(0, sp80);
    add(head80);
  }
  if (normFull.length > 40) {
    let head36 = normFull.slice(0, 36);
    const sp36 = head36.lastIndexOf(' ');
    if (sp36 >= 16) head36 = head36.slice(0, sp36);
    add(head36);
    const firstLine = String(message || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length >= 8);
    if (firstLine) add(firstLine.slice(0, 80));
    let tail = normFull.slice(-40);
    const spTail = tail.indexOf(' ');
    if (spTail > 0 && tail.length - spTail >= 16) tail = tail.slice(spTail + 1);
    add(tail);
  }
  return probes;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!haystack || !needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1;
    idx += needle.length;
  }
  return count;
}

export function messageAlreadyInText(rawText: string | undefined, message: string): boolean {
  const normFull = normalizeMatchText(message);
  if (!normFull || !rawText) return false;
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  const isShort = normFull.length < 24;
  const recent = normalizeMatchText(lines.slice(isShort ? -4 : -40).join('\n'));
  if (!recent) return false;
  if (isShort) return recent.includes(normFull);

  let head80 = normFull.slice(0, 80);
  if (normFull.length > 80) {
    const sp = head80.lastIndexOf(' ');
    if (sp >= 40) head80 = head80.slice(0, sp);
  }
  if (recent.includes(head80)) return true;

  const firstLine = normalizeMatchText(
    message
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length >= 24) ?? '',
  ).slice(0, 80);
  if (firstLine.length >= 24 && recent.includes(firstLine)) return true;

  let head48 = normFull.slice(0, 48);
  if (normFull.length > 48) {
    const sp = head48.lastIndexOf(' ');
    if (sp >= 24) head48 = head48.slice(0, sp);
  }
  return head48.length >= 24 && recent.includes(head48);
}

export function messageNewlyAppearedInText(
  beforeRaw: string | undefined,
  afterRaw: string | undefined,
  message: string,
): boolean {
  const probes = buildTextProbes(message);
  if (probes.length === 0) return false;
  const beforeNorm = normalizeMatchText(beforeRaw ?? '');
  const afterNorm = normalizeMatchText(afterRaw ?? '');
  if (!afterNorm) return false;
  for (const probe of probes) {
    const afterCount = countOccurrences(afterNorm, probe);
    if (afterCount === 0) continue;
    const beforeCount = countOccurrences(beforeNorm, probe);
    if (afterCount > beforeCount) return true;
  }
  return false;
}

/**
 * Detects whether a user's message explicitly requests a screenshot, a before/after
 * comparison, or explicitly opts out of screenshots.
 */
export function detectScreenshotIntent(text: string): ScreenshotMode {
  const trimmed = text.trim();
  if (!trimmed) return 'none';

  // Explicit opt-out ("no screenshot", "don't send a screenshot", "without screenshots")
  if (
    /\b(?:no|don't|dont|do not|without|skip|never)\s+(?:send|take|attach|include|show)?\s*(?:me\s+)?(?:a\s+|any\s+)?(?:before\s*(?:and|&|\/|\+)\s*after\s+)?(?:screenshots?|screen\s*shots?)\b/i.test(
      trimmed,
    )
  ) {
    return 'none';
  }

  // Explicit before/after visual comparison request
  if (/\b(?:before\s*(?:and|&|\/|\+)\s*after|after\s*(?:and|&|\/)\s*before)\b/i.test(trimmed)) {
    return 'before_after';
  }

  // Strip references to a user-provided/attached screenshot (e.g. "use this screenshot", "in my screenshot")
  // so talking about an uploaded phone screenshot doesn't falsely trigger capturing the host desktop.
  const withoutUserShotRef = trimmed.replace(
    /\b(?:this|that|my|the\s+attached|attached|uploaded|shared)\s+(?:screenshots?|screen\s*shots?)\b/gi,
    'attachment',
  );

  // Explicit screenshot / screen-view request
  if (
    /\b(?:screenshots?|screen\s*shots?|screen\s*cap|capture\s+(?:the\s+|my\s+|a\s+)?(?:screen|window|desktop)|show\s+(?:me\s+)?(?:the\s+|my\s+)?(?:screen|desktop|window)|send\s+(?:me\s+)?(?:a\s+)?(?:pic|picture|image|snap|snapshot|screenshot)|let\s+me\s+see\s+(?:the\s+|my\s+)?(?:screen|window|desktop)|visual\s+(?:proof|check|confirmation))\b/i.test(
      withoutUserShotRef,
    )
  ) {
    return 'single';
  }

  return 'none';
}

/**
 * Normalizes natural phone relay phrasing (J5) and strips Steward routing preambles
 * before typing into the target coding agent:
 * e.g., "tell it to fix the failing login test, and send me a screenshot"
 * -> { cleanMessage: "fix the failing login test", wantsScreenshot: true, screenshotMode: "single" }
 */
export function cleanRelayMessage(
  raw: string,
  options?: StripRoutingPreambleOptions,
): {
  cleanMessage: string;
  wantsScreenshot: boolean;
  screenshotMode: ScreenshotMode;
} {
  let text = raw.trim();
  const screenshotMode = detectScreenshotIntent(text);
  const wantsScreenshot = screenshotMode !== 'none';
  text = stripRoutingPreamble(text, options).text;
  if (wantsScreenshot) {
    text = text
      .replace(
        /[,.;]?\s*\b(?:and\s+|with\s+)?(?:send|take|show|include|attach)(?:\s+me)?\s+(?:a\s+)?(?:before\s*(?:and|&|\/|\+)\s*after\s+)?screenshots?\b\.?/gi,
        '',
      )
      .replace(/[,.;]?\s*\b(?:and\s+|with\s+)?before\s*(?:and|&|\/|\+)\s*after(?:\s+screenshots?)?\b\.?/gi, '')
      .trim();
  }
  return { cleanMessage: text || raw.trim(), wantsScreenshot, screenshotMode };
}

export class RelayEngine {
  private readonly paths: StewardPaths;
  private readonly runner: ScriptRunner;
  private readonly inventory: WindowInventory;
  private readonly control: ControlManager;
  private readonly store: AuditAndJournalStore;
  private readonly getScreenshotConfig?: () => StewardConfig['screenshots'];

  constructor(
    paths: StewardPaths,
    runner: ScriptRunner,
    inventory: WindowInventory,
    control: ControlManager,
    store: AuditAndJournalStore,
    getScreenshotConfig?: () => StewardConfig['screenshots'],
  ) {
    this.paths = paths;
    this.runner = runner;
    this.inventory = inventory;
    this.control = control;
    this.store = store;
    this.getScreenshotConfig = getScreenshotConfig;
  }

  public async takeScreenshot(
    windowId?: string,
    opts?: { format?: 'auto' | 'webp' | 'jpeg' | 'png'; maxDimension?: number; quality?: number; autoFocus?: boolean },
  ): Promise<{ filename: string; url: string; filePath: string; windowId?: string; focused?: boolean }> {
    await fs.mkdir(this.paths.screenshotsDir, { recursive: true });
    const cfg = this.getScreenshotConfig?.() ?? { format: 'auto', maxDimension: 1600, quality: 80 };
    const format = opts?.format ?? cfg.format ?? 'auto';
    const maxDimension = opts?.maxDimension ?? cfg.maxDimension ?? 1600;
    const quality = opts?.quality ?? cfg.quality ?? 80;
    const ext = format === 'png' ? 'png' : format === 'jpeg' ? 'jpg' : 'webp';
    const targetWinId = windowId && windowId !== 'fullscreen' ? windowId : undefined;
    let focusedByUs = false;

    if (targetWinId && opts?.autoFocus !== false) {
      const win = await this.inventory.resolveWindow(targetWinId);
      if (win && (win.onCurrentSpace === false || win.minimized)) {
        if (this.control.getStatus().effectiveActing) {
          const focusRes = await this.focusWindow(targetWinId, {
            captureScreenshot: false,
            readOutput: false,
            actor: 'phone',
          });
          if (!focusRes.verified) {
            throw new Error(
              focusRes.error ||
                `Could not switch to ${win.app} on another Desktop before capturing its screenshot.`,
            );
          }
          focusedByUs = true;
        }
      }
    }

    const requestedName = `shot_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.${ext}`;
    const requestedPath = path.join(this.paths.screenshotsDir, requestedName);
    const args = [requestedPath, targetWinId ?? '', String(maxDimension), String(quality)];
    let rawOut: string;
    try {
      rawOut = await this.runner.runOsScript('screenshot', args, 10000);
    } catch (err) {
      if (targetWinId) {
        const win = this.inventory.getWindow(targetWinId);
        const appLabel = win?.app ?? targetWinId;
        if (win && (win.onCurrentSpace === false || win.minimized) && !this.control.getStatus().effectiveActing) {
          throw new Error(
            `${appLabel} is on another macOS Desktop or minimized while Steward is paused. Resume Steward to switch to it and capture its screenshot.`,
          );
        }
        throw new Error(
          err instanceof Error && err.message
            ? `Screenshot of ${appLabel} failed: ${err.message}`
            : `Could not capture ${appLabel} (${targetWinId}).`,
        );
      }
      throw err;
    }

    // The OS screenshot script echoes the actual written path (e.g. if .webp fell back to .jpg)
    const returnedPath = rawOut.split('\n').pop()?.trim() || requestedPath;
    const resolvedDir = path.resolve(this.paths.screenshotsDir);
    const resolvedReturned = path.resolve(returnedPath);
    const filePath = resolvedReturned.startsWith(resolvedDir + path.sep) ? resolvedReturned : requestedPath;
    const filename = path.basename(filePath);
    return {
      filename,
      url: `/api/screenshots/${filename}`,
      filePath,
      windowId: targetWinId,
      focused: focusedByUs || this.inventory.getWindow(targetWinId ?? '')?.focused,
    };
  }

  /**
   * Switches macOS focus to the exact target window (including across Spaces/Desktops and unminimizing),
   * verifies that the target app/window is genuinely frontmost and on the current Space, refreshes
   * window inventory, and optionally captures a verified screenshot + latest output of THAT window.
   */
  public async focusWindow(
    windowId: string,
    options: {
      expectedWindow?: Pick<WindowEntry, 'pid' | 'app'>;
      captureScreenshot?: boolean;
      readOutput?: boolean;
      actor?: 'phone' | 'agent';
    } = {},
  ): Promise<WindowFocusResponse> {
    this.control.assertCanAct();
    const win = await this.inventory.resolveWindow(windowId, { fresh: true });
    if (!win || (options.expectedWindow &&
        (options.expectedWindow.pid !== win.pid || options.expectedWindow.app !== win.app))) {
      throw new Error(`Window ${windowId} not found (it may have been closed).`);
    }

    let raw = '';
    let scriptError: string | undefined;
    try {
      raw = await this.runner.runOsScript(
        'focus-window',
        [String(win.pid), win.app, win.id, win.bundleId ?? ''],
        10000,
      );
    } catch (err) {
      const execErr = err as { stdout?: string; stderr?: string; message?: string };
      raw = (execErr.stdout ?? '').trim();
      scriptError = (execErr.stderr ?? execErr.message ?? 'Focus command failed').trim();
    }

    let focusInfo: WindowFocusVerification | undefined;
    if (raw) {
      try {
        const lastLine = raw.split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? raw;
        focusInfo = JSON.parse(lastLine) as WindowFocusVerification;
      } catch {
        // non-JSON output from older or mocked script
      }
    }

    // A process can have windows on several desktops. Check the actual window
    // after the command, including when the tool reports success or times out.
    let observationError: string | undefined;
    const observe = async () => {
      const rows = await this.inventory.refresh(false, { requireFresh: true }).catch(err => {
        observationError = err instanceof Error ? err.message : 'Window inventory unavailable';
        return [];
      });
      return rows.find(w => w.id === win.id && w.pid === win.pid && w.app === win.app);
    };
    const isFront = (w?: WindowEntry) => Boolean(w?.focused && w.onCurrentSpace !== false && !w.minimized && !w.hidden);
    let observed = await observe();
    let verified = isFront(observed);
    const initialFailure = scriptError || observationError || focusInfo?.reason || (verified ? undefined : 'target_not_in_front');
    if (initialFailure) {
      const canRetry = !verified && observed && process.platform === 'darwin'
        && !['invalid_window_id', 'window_pid_mismatch'].includes(focusInfo?.reason ?? '');
      let fallbackError: string | undefined;
      if (canRetry) {
        try {
          const retry = await this.runner.focusViaHelper(win.pid, win.id, win.bundleId);
          focusInfo = JSON.parse(retry) as WindowFocusVerification;
        } catch (err) {
          fallbackError = err instanceof Error ? err.message : 'Native focus failed';
        }
        observed = await observe();
        verified = isFront(observed);
      }
      await this.store.logAudit({
        actor: options.actor ?? 'phone', action: 'focus_window_recovery', target: win.id,
        summary: `Window switch issue in ${win.app}. ${verified ? 'Verified recovery.' : 'Target still not in front.'}`,
        details: { windowId: win.id, pid: win.pid, reason: initialFailure.slice(0, 320),
          fallback: canRetry ? 'native_helper' : 'verify_only', fallbackError: fallbackError?.slice(0, 240), recovered: verified },
        outcome: 'error', controlState: this.control.getState(),
      });
    }
    const updatedWin = observed ?? win;
    if (verified && !focusInfo?.verified) focusInfo = undefined;

    if (!verified) {
      const frontApp = focusInfo?.frontmostApp || this.inventory.getWindows().find((w) => w.focused)?.app;
      const reasonDetail = focusInfo?.reason
        ? ` (${focusInfo.reason.replace(/_/g, ' ')})`
        : frontApp && frontApp !== win.app
          ? ` (frontmost window is still ${frontApp})`
          : scriptError
            ? ` (${scriptError})`
            : '';
      const errorMsg = observationError
        ? `Could not verify the switch to ${win.app}. The window list was unavailable.`
        : `Could not switch to ${win.app}${reasonDetail}.`;

      await this.store.logAudit({
        actor: options.actor ?? 'phone',
        action: 'focus_window',
        target: `${win.app} — ${win.title}`,
        summary: errorMsg,
        details: { windowId: win.id, pid: win.pid, focusInfo },
        outcome: 'error',
        controlState: this.control.getState(),
      });

      return {
        ok: false,
        focused: false,
        verified: false,
        window: updatedWin,
        focus: focusInfo ?? {
          focused: false,
          verified: false,
          targetPid: win.pid,
          targetWindowId: win.id,
          frontmostApp: frontApp,
          reason: scriptError || 'focus_not_verified',
        },
        error: errorMsg,
      };
    }

    let screenshotUrl: string | undefined;
    let screenshotError: string | undefined;
    if (options.captureScreenshot) {
      try {
        const shot = await this.takeScreenshot(win.id, { autoFocus: false });
        screenshotUrl = shot.url;
      } catch (err) {
        screenshotError = err instanceof Error ? err.message : 'Screenshot failed after switching window';
      }
    }

    let output: StructuredOutput | null | undefined;
    if (options.readOutput) {
      output = await this.inventory.readWindowOutput(win.id, { allowOcr: false }).catch(() => null);
    }

    await this.store.logAudit({
      actor: options.actor ?? 'phone',
      action: 'focus_window',
      target: `${updatedWin.app} — ${updatedWin.title}`,
      summary: `Switched focus to ${updatedWin.app} (${updatedWin.title})`,
      details: { windowId: updatedWin.id, pid: updatedWin.pid, verified: true, hasScreenshot: Boolean(screenshotUrl) },
      outcome: 'ok',
      controlState: this.control.getState(),
      screenshots: screenshotUrl ? { afterUrl: screenshotUrl, capturedAt: new Date().toISOString() } : undefined,
    });

    return {
      ok: true,
      focused: true,
      verified: true,
      window: updatedWin,
      screenshotUrl,
      screenshotError,
      output,
      focus: focusInfo ?? {
        focused: true,
        verified: true,
        targetPid: updatedWin.pid,
        targetWindowId: updatedWin.id,
        onCurrentSpace: true,
        minimized: false,
        windowTitle: updatedWin.title,
      },
    };
  }

  /**
   * Executes a direct per-app IDE quick action (new-chat, list-chats, switch-chat, send-message, read-reply)
   * using scripts/steward-os.sh ide-action (NO AI agent!). Verifies the action succeeded, captures a fresh
   * verified window screenshot & output, and logs the action to the audit log.
   */
  public async runIdeQuickAction(
    windowId: string,
    params: {
      action: IdeActionKind;
      panel?: string;
      chatTitle?: string;
      chatIndex?: number;
      message?: string;
      mediaPaths?: string[];
      captureScreenshot?: boolean;
      actor?: 'phone' | 'agent';
      expectedProjectPath?: string;
      expectedApp?: string;
      allowProjectMismatch?: boolean;
    },
  ): Promise<IdeActionResult> {
    const isReadOnly = params.action === 'read-reply';
    if (!isReadOnly) {
      this.control.assertCanAct();
    }

    const win = await this.inventory.resolveWindow(windowId, { fresh: !isReadOnly });
    if (!win) {
      throw new Error(`Window ${windowId} not found (it may have been closed).`);
    }

    if (!isIdeQuickActionKind(win.agentKind)) {
      return {
        ok: false,
        verified: false,
        action: params.action,
        adapter: win.agentKind,
        windowId: win.id,
        app: win.app,
        error: `IDE quick actions are not available for ${win.app}.`,
      };
    }

    // Pre-send workspace/app match guard: refuse by default when the window's project or app
    // does not match the intended repo (explicit allowProjectMismatch override only).
    if (
      (params.action === 'send-message' || params.action === 'new-chat') &&
      (params.expectedProjectPath || params.expectedApp) &&
      !params.allowProjectMismatch
    ) {
      const check = verifyWindowForRepo(win, {
        expectedProjectPath: params.expectedProjectPath,
        expectedApp: params.expectedApp,
        allowProjectMismatch: false,
      });
      if (!check.ok) {
        await this.store.logAudit({
          actor: params.actor ?? 'phone',
          action: `ide_${params.action.replace(/-/g, '_')}`,
          target: `${win.app} — ${win.title}`,
          summary: check.detail,
          details: {
            windowId: win.id,
            reason: check.reason,
            expectedRepo: check.expectedRepo,
            expectedApp: check.expectedApp,
            actualApp: win.app,
            actualProjectPath: check.actualProjectPath,
          },
          outcome: 'blocked',
          controlState: this.control.getState(),
        });
        return {
          ok: false,
          verified: false,
          refused: true,
          ...(params.action === 'send-message' ? { delivered: false } : {}),
          reason: check.reason,
          expectedRepo: check.expectedRepo,
          expectedApp: check.expectedApp,
          actualProjectPath: check.actualProjectPath,
          action: params.action,
          adapter: win.agentKind,
          windowId: win.id,
          app: win.app,
          error: check.detail,
        };
      }
    }

    const sanitizedMessage =
      params.action === 'send-message' && typeof params.message === 'string' && params.message.trim()
        ? stripRoutingPreamble(params.message, {
            targetProjectPath: win.projectPath,
            targetProjectName: win.projectName,
            targetWindowTitle: win.title,
          }).text
        : params.message;

    const extra: Record<string, unknown> = {};
    if (params.panel) extra.panel = params.panel;
    if (params.chatTitle !== undefined) extra.chatTitle = params.chatTitle;
    if (params.chatIndex !== undefined) extra.chatIndex = params.chatIndex;
    if (sanitizedMessage !== undefined) extra.message = sanitizedMessage;
    if (params.mediaPaths && params.mediaPaths.length > 0) extra.mediaPaths = params.mediaPaths;
    if (params.expectedProjectPath) extra.expectedProjectPath = params.expectedProjectPath;
    if (params.expectedApp) extra.expectedApp = params.expectedApp;
    if (params.allowProjectMismatch) extra.allowProjectMismatch = true;
    if (win.projectPath) extra.windowProjectPath = win.projectPath;
    if (win.documentPath) extra.documentPath = win.documentPath;
    if (win.title) extra.windowTitle = win.title;

    const beforeSendOut =
      params.action === 'send-message' && sanitizedMessage?.trim()
        ? await this.inventory.readWindowOutput(win.id, { allowOcr: false }).catch(() => null)
        : null;

    let raw = '';
    let execErrMsg: string | undefined;
    let parsedFromJson = false;
    try {
      raw = await this.runner.runOsScript(
        'ide-action',
        [params.action, win.agentKind, String(win.pid), win.app, win.id, win.bundleId ?? '', JSON.stringify(extra)],
        20000,
      );
    } catch (err) {
      const execErr = err as { stdout?: string; stderr?: string; message?: string };
      raw = (execErr.stdout ?? '').trim();
      execErrMsg = (execErr.stderr ?? execErr.message ?? 'IDE action failed').trim();
    }

    let parsed: IdeActionResult;
    try {
      const jsonLine = raw.split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? raw;
      parsed = JSON.parse(jsonLine) as IdeActionResult;
      parsedFromJson = true;
    } catch {
      parsed = {
        ok: false,
        verified: false,
        action: params.action,
        adapter: win.agentKind,
        windowId: win.id,
        app: win.app,
        error: execErrMsg || `IDE action "${params.action}" returned invalid response.`,
      };
    }

    // Refresh window inventory after mutating IDE actions so window title & focused state stay fresh
    if (!isReadOnly) {
      await this.inventory.refresh(false).catch(() => undefined);
    }

    // Read updated window output (zero-OCR fast read)
    const output = await this.inventory.readWindowOutput(win.id, { allowOcr: false }).catch(() => null);

    // If send-message crashed/timed out with no structured JSON response, verify against live window output
    // before reporting failure so callers don't blindly retry and duplicate a message that landed!
    if (
      params.action === 'send-message' &&
      !parsedFromJson &&
      !parsed.ok &&
      sanitizedMessage?.trim() &&
      output?.rawText &&
      messageNewlyAppearedInText(beforeSendOut?.rawText, output.rawText, sanitizedMessage.trim())
    ) {
      parsed = {
        ...parsed,
        ok: true,
        verified: true,
        delivered: true,
        method: 'post_error_output_verified',
        detail: `Confirmed message appeared in ${win.app} after script error — not retrying.`,
        error: undefined,
      };
    }

    // Capture a fresh verified screenshot of THAT exact window so the phone immediately sees the result
    let screenshotUrl: string | undefined;
    if (params.captureScreenshot !== false) {
      const shot = await this.takeScreenshot(win.id, { autoFocus: false }).catch(() => null);
      screenshotUrl = shot?.url;
    }

    // Reconcile ide-adapters binary `agentStatus` with output-analyzer `output.status` so a single
    // IdeActionResult never reports contradictory states (e.g. agentStatus='working' + output.status='waiting_for_input').
    const reconciledOutput = output
      ? (() => {
          if (parsed.agentStatus === 'working' && (output.status === 'idle' || output.status === 'unknown')) {
            return { ...output, status: 'working' as const, oneLineStatus: output.oneLineStatus || 'Working…' };
          }
          return output;
        })()
      : null;
    const parsedBinaryAgentStatus: 'working' | 'idle' | undefined =
      parsed.agentStatus === 'working' || parsed.agentStatus === 'idle' ? parsed.agentStatus : undefined;
    const reconciledAgentStatus: 'working' | 'idle' | undefined =
      reconciledOutput?.status === 'working'
        ? 'working'
        : reconciledOutput?.status === 'idle' || reconciledOutput?.status === 'waiting_for_input' || reconciledOutput?.status === 'error'
          ? (parsedBinaryAgentStatus === 'working' && reconciledOutput.status === 'idle' ? 'working' : 'idle')
          : parsedBinaryAgentStatus;

    const finalResult: IdeActionResult = {
      ...parsed,
      agentStatus: reconciledAgentStatus,
      windowId: win.id,
      app: win.app,
      screenshotUrl: screenshotUrl ?? parsed.screenshotUrl,
      output: reconciledOutput,
    };

    // Remember which app this repo uses on verified send-message
    if (params.action === 'send-message' && finalResult.ok && finalResult.verified && win.projectPath) {
      await this.store.upsertProjectMemory({
        name: win.projectName ?? path.basename(win.projectPath),
        projectPath: win.projectPath,
        tool: win.app,
        branch: win.gitBranch,
        rootEntries: win.rootEntries,
        state: 'used via hand-off',
        explicit: true,
      });
    }

    await this.store.logAudit({
      actor: params.actor ?? 'phone',
      action: `ide_${params.action.replace(/-/g, '_')}`,
      target: `${win.app} — ${win.title}`,
      summary: finalResult.ok && finalResult.verified
        ? finalResult.detail || `IDE ${params.action} succeeded in ${win.app}`
        : finalResult.error || `IDE ${params.action} failed in ${win.app}`,
      details: {
        windowId: win.id,
        adapter: finalResult.adapter,
        panel: finalResult.panel,
        verified: finalResult.verified,
        buttonClicked: finalResult.buttonClicked,
        selectedChat: finalResult.selectedChat,
      },
      outcome: finalResult.ok && finalResult.verified ? 'ok' : 'error',
      controlState: this.control.getState(),
      screenshots: screenshotUrl ? { afterUrl: screenshotUrl, capturedAt: new Date().toISOString() } : undefined,
    });

    if (!isReadOnly) {
      const chatNote = finalResult.selectedChat ? ` [chat: "${finalResult.selectedChat}"]` : '';
      const panelNote = finalResult.panel ? ` [${finalResult.panel}]` : '';
      const outcomeLabel = finalResult.ok && finalResult.verified ? 'confirmed' : `failed: ${finalResult.error || 'unverified'}`;
      await this.store
        .appendWorkingMemory(
          `IDE ${params.action} on ${win.app} [${win.id}]${chatNote}${panelNote} (${outcomeLabel})${params.message ? `: "${params.message.slice(0, 100)}"` : ''}`,
        )
        .catch(() => undefined);
    }

    return finalResult;
  }

  /**
   * Computer-use fallback for unexpected dialogs, permission prompts, or system popups blocking a flow (Risks):
   * 1) Checks target app AX dialogs AND system popup windows (UserNotificationCenter, CoreServicesUIAgent, SecurityAgent, polkit).
   * 2) Captures screenshot + runs OCR on the modal to read its actual text before deciding.
   * 3) Holds & reports sensitive login/password/keychain prompts (never auto-bypasses credentials).
   * 4) Dismisses benign update/info/permission dialogs via Escape/click and logs exactly what was done.
   */
  private async handleBlockingModalIfPresent(
    windowId: string,
  ): Promise<{ note: string; screenshots?: ScreenshotPair } | undefined> {
    const dialogs = [...this.inventory.getDialogs(windowId)];
    const systemModalWin = this.inventory
      .getWindows()
      .find((w) => /^(UserNotificationCenter|CoreServicesUIAgent|SecurityAgent|polkit)/i.test(w.app));
    if (systemModalWin) {
      dialogs.push(`${systemModalWin.app}: ${systemModalWin.title}`);
    }
    if (dialogs.length === 0) return undefined;

    // Inspect modal visually with OCR to catch credential/login text even if AX title is generic
    let ocrSnippet = '';
    const modalShot = await this.takeScreenshot(systemModalWin?.id ?? windowId).catch(() => null);
    if (modalShot) {
      ocrSnippet = await this.runner.runOsScript('ocr', [modalShot.filePath], 5000).catch(() => '');
    }

    const joined = `${dialogs.join(', ')} ${ocrSnippet}`.trim();
    if (/\b(password|sign in|log in|keychain|touch id|authenticate|passphrase|2fa|two-factor)\b/i.test(joined)) {
      const screenshots = modalShot ? { beforeUrl: modalShot.url, capturedAt: new Date().toISOString() } : undefined;
      await this.store.logAudit({
        actor: 'agent',
        action: 'modal_sensitive_blocked',
        target: windowId,
        summary: `Sensitive auth/login modal detected (${dialogs.join(', ')}) — paused for user`,
        outcome: 'blocked',
        controlState: this.control.getState(),
        screenshots,
      });
      return {
        note: `Blocked by sensitive login/auth dialog (${dialogs.join(', ')}) — user action required via Live View or at the host.`,
        screenshots,
      };
    }

    const targetWin = systemModalWin ?? this.inventory.getWindow(windowId);
    if (targetWin) {
      await this.runner.runOsScript('focus-window', [String(targetWin.pid), targetWin.app, targetWin.id]).catch(() => undefined);
      // 1. Try precise Accessibility button press first (OK / Allow / Continue / Not Now / Later / Dismiss)
      const btnRaw = await this.runner
        .runOsScript('click-button', [String(targetWin.pid), 'OK,Allow,Continue,Not Now,Later,Dismiss,Close', targetWin.id], 4000)
        .catch(() => '');
      let clickedMethod = '';
      try {
        const parsed = btnRaw ? (JSON.parse(btnRaw) as { clicked?: boolean; label?: string }) : {};
        if (parsed.clicked) clickedMethod = `clicked AX button "${parsed.label}"`;
      } catch {
        // ignore
      }
      // 2. Fallback to Escape hotkey + coordinate click if AX button wasn't exposed (target-guarded!)
      if (!clickedMethod) {
        await this.runner
          .runOsScript('hotkey', ['escape', '--pid', String(targetWin.pid), '--window', targetWin.id])
          .catch(() => undefined);
        await new Promise((r) => setTimeout(r, 150));
        const clickX = Math.round(targetWin.bounds.x + targetWin.bounds.width * 0.5);
        const clickY = Math.round(targetWin.bounds.y + targetWin.bounds.height * 0.55);
        await this.runner
          .runOsScript('mouse-click', [String(clickX), String(clickY), '--pid', String(targetWin.pid), '--window', targetWin.id])
          .catch(() => undefined);
        clickedMethod = `Escape/click at (${clickX}, ${clickY})`;
      }
      const afterShot = await this.takeScreenshot(targetWin.id).catch(() => null);
      const screenshots =
        modalShot || afterShot
          ? { beforeUrl: modalShot?.url, afterUrl: afterShot?.url, capturedAt: new Date().toISOString() }
          : undefined;
      await this.store.logAudit({
        actor: 'agent',
        action: 'modal_fallback_click',
        target: `${targetWin.app} (${targetWin.id})`,
        summary: `Dismissed unexpected dialog "${dialogs.join(', ')}" via ${clickedMethod}`,
        outcome: 'ok',
        controlState: this.control.getState(),
        screenshots,
      });
      return {
        note: `Detected and dismissed unexpected dialog (${dialogs.join(', ')}) — ${clickedMethod}`,
        screenshots,
      };
    }
    return undefined;
  }

  public async pasteMediaToWindow(
    windowId: string,
    filePath: string,
    options: { actor?: 'phone' | 'agent' } = {},
  ): Promise<{ pasted: boolean; windowId: string; app: string; filePath: string }> {
    this.control.assertCanAct();
    const win = await this.inventory.resolveWindow(windowId, { fresh: true });
    if (!win) {
      throw new Error(`Window ${windowId} not found in live inventory (stale or closed window ID).`);
    }
    const raw = await this.runner.runOsScript(
      'paste-media',
      [String(win.pid), win.app, filePath, win.id, win.bundleId ?? ''],
      12000,
    );
    let pasted = false;
    try {
      const jsonLine = raw.split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? raw;
      const parsed = JSON.parse(jsonLine) as { pasted?: boolean; refused?: boolean; ok?: boolean };
      pasted = parsed.pasted === true && parsed.refused !== true && parsed.ok !== false;
    } catch {
      pasted = false;
    }
    await this.store.logAudit({
      actor: options.actor ?? 'phone',
      action: 'paste_media',
      target: `${win.app} — ${win.title}`,
      summary: pasted
        ? `Injected media "${path.basename(filePath)}" into ${win.app}`
        : `Failed to inject media "${path.basename(filePath)}" into ${win.app}`,
      details: { windowId: win.id, pid: win.pid, filePath, pasted },
      outcome: pasted ? 'ok' : 'error',
      controlState: this.control.getState(),
    });
    return { pasted, windowId: win.id, app: win.app, filePath };
  }

  public async relayToWindow(
    windowId: string,
    message: string,
    options: {
      liveViewActive?: boolean;
      actor?: 'phone' | 'agent' | 'watchdog' | 'scheduler';
      screenshotMode?: 'auto' | ScreenshotMode;
      mediaPaths?: string[];
      expectedProjectPath?: string;
      expectedApp?: string;
      allowProjectMismatch?: boolean;
      chatTitle?: string;
      chatPanel?: string;
    } = {},
  ): Promise<RelayResult> {
    this.control.assertCanAct();
    const win = await this.inventory.resolveWindow(windowId, { fresh: true });
    if (!win) {
      throw new Error(`Window ${windowId} not found in live inventory (stale or closed window ID).`);
    }

    if ((options.expectedProjectPath || options.expectedApp) && !options.allowProjectMismatch) {
      const check = verifyWindowForRepo(win, {
        expectedProjectPath: options.expectedProjectPath,
        expectedApp: options.expectedApp,
        allowProjectMismatch: false,
      });
      if (!check.ok) {
        await this.store.logAudit({
          actor: options.actor ?? 'phone',
          action: 'relay_message',
          target: `${win.app} — ${win.title}`,
          summary: check.detail,
          details: {
            windowId: win.id,
            pid: win.pid,
            refused: true,
            reason: check.reason,
            expectedRepo: check.expectedRepo,
            expectedApp: check.expectedApp,
            actualApp: win.app,
            actualProjectPath: check.actualProjectPath,
          },
          outcome: 'blocked',
          controlState: this.control.getState(),
        });
        return {
          delivered: false,
          refused: true,
          reason: check.reason,
          error: check.detail,
          expectedRepo: check.expectedRepo,
          expectedApp: check.expectedApp,
          actualProjectPath: check.actualProjectPath,
          windowId: win.id,
          app: win.app,
          message,
        };
      }
    }

    let verifiedChatTitle: string | undefined;
    let verifiedChatPanel: string | undefined = normalizeChatPanel(options.chatPanel);

    // Pre-send bound-chat guard: switch to the bound chat first, verify the active chat title matches,
    // and refuse (never type/send) on mismatch, the same way app/folder mismatch is refused above.
    if (options.chatTitle && isIdeQuickActionKind(win.agentKind)) {
      const switchRes = await this.runIdeQuickAction(win.id, {
        action: 'switch-chat',
        chatTitle: options.chatTitle,
        panel: verifiedChatPanel,
        captureScreenshot: false,
        actor: options.actor === 'phone' ? 'phone' : 'agent',
      });
      const activeAfterSwitch = switchRes.selectedChat;
      const chatMatched = Boolean(
        switchRes.ok &&
          switchRes.verified &&
          activeAfterSwitch &&
          chatTitlesMatch(options.chatTitle, activeAfterSwitch),
      );
      if (!chatMatched) {
        const refusalReason = switchRes.reason || 'chat_mismatch';
        const actualChat = switchRes.actualChat || switchRes.selectedChat;
        const refusalDetail =
          switchRes.error ||
          `Refused to send: active chat "${actualChat || 'unknown'}" in ${win.app} does not match bound chat "${options.chatTitle}".`;
        await this.store.logAudit({
          actor: options.actor ?? 'phone',
          action: 'relay_message',
          target: `${win.app} — ${win.title}`,
          summary: refusalDetail,
          details: {
            windowId: win.id,
            pid: win.pid,
            refused: true,
            reason: refusalReason,
            expectedChat: options.chatTitle,
            actualChat,
            availableChats: switchRes.availableChats,
          },
          outcome: 'blocked',
          controlState: this.control.getState(),
        });
        return {
          delivered: false,
          refused: true,
          reason: refusalReason,
          error: refusalDetail,
          expectedChat: options.chatTitle,
          actualChat,
          availableChats: switchRes.availableChats,
          windowId: win.id,
          app: win.app,
          message,
        };
      }
      verifiedChatTitle = activeAfterSwitch;
      verifiedChatPanel = normalizeChatPanel(switchRes.panel ?? verifiedChatPanel);
    }

    const liveViewActive = Boolean(options.liveViewActive);
    const mediaPaths = (options.mediaPaths ?? []).filter((p) => typeof p === 'string' && p.trim().length > 0);
    const { cleanMessage, screenshotMode: detectedMode } = message.trim()
      ? cleanRelayMessage(message, {
          targetProjectPath: win.projectPath,
          targetProjectName: win.projectName,
          targetWindowTitle: win.title,
        })
      : { cleanMessage: '', screenshotMode: 'none' as ScreenshotMode };
    const requestedMode: ScreenshotMode =
      options.screenshotMode && options.screenshotMode !== 'auto'
        ? options.screenshotMode
        : detectedMode;

    let beforeUrl: string | undefined;
    let afterUrl: string | undefined;

    // Only capture a "before" screenshot when explicitly asked for before/after comparison
    if (!liveViewActive && requestedMode === 'before_after') {
      const before = await this.takeScreenshot(win.id).catch(() => null);
      beforeUrl = before?.url;
    }

    const beforeOut = await this.inventory.readWindowOutput(win.id, { allowOcr: false }).catch(() => null);

    // Pre-send cross-workspace conversation guard: refuse by default when the visible conversation
    // belongs to a different workspace than this window's folder (unless allowProjectMismatch is set).
    if (beforeOut?.workspaceMismatch && !options.allowProjectMismatch) {
      const detail =
        `Refused to send: active conversation${beforeOut.chatTitle ? ` "${beforeOut.chatTitle}"` : ''} in ${win.app} ` +
        `belongs to a different workspace${beforeOut.conversationWorkspace ? ` ("${beforeOut.conversationWorkspace}")` : ''}. ` +
        `Switch to a conversation in this window's workspace, open a new chat, or pass allowProjectMismatch: true to override.`;
      await this.store.logAudit({
        actor: options.actor ?? 'phone',
        action: 'relay_message',
        target: `${win.app} — ${win.title}`,
        summary: detail,
        details: {
          windowId: win.id,
          pid: win.pid,
          refused: true,
          reason: 'conversation_workspace_mismatch',
          actualChat: beforeOut.chatTitle,
          conversationWorkspace: beforeOut.conversationWorkspace,
        },
        outcome: 'blocked',
        controlState: this.control.getState(),
      });
      return {
        delivered: false,
        refused: true,
        reason: 'conversation_workspace_mismatch',
        error: detail,
        actualChat: beforeOut.chatTitle,
        actualProjectPath: beforeOut.conversationWorkspace ?? null,
        windowId: win.id,
        app: win.app,
        message,
      };
    }

    // Pre-send idempotency check: if the message (or its first ~80 chars) is ALREADY in the target chat,
    // skip resending and report already delivered!
    if (cleanMessage && beforeOut?.rawText && messageAlreadyInText(beforeOut.rawText, cleanMessage)) {
      await this.store.logAudit({
        actor: options.actor ?? 'phone',
        action: 'relay_message',
        target: `${win.app} — ${win.title}`,
        summary: `Skipped duplicate relay to ${win.app}: "${message.slice(0, 100)}" (already delivered)`,
        details: { windowId: win.id, pid: win.pid, delivered: true, alreadyDelivered: true },
        outcome: 'ok',
        controlState: this.control.getState(),
      });
      return {
        delivered: true,
        alreadyDelivered: true,
        ...(verifiedChatTitle ? { selectedChat: verifiedChatTitle } : {}),
        ...(verifiedChatPanel ? { panel: verifiedChatPanel } : {}),
        windowId: win.id,
        app: win.app,
        message,
        reply: beforeOut,
      };
    }

    const modalResult = await this.handleBlockingModalIfPresent(win.id);
    const modalHandled = modalResult?.note;

    // Dispatch relay script (focus exact window -> focus-chat-input -> paste media -> paste/type -> Enter)
    const relayArgs = [String(win.pid), win.app, cleanMessage, win.id, win.bundleId ?? ''];
    if (mediaPaths.length > 0) {
      relayArgs.push(JSON.stringify(mediaPaths));
    }

    let relayRaw = '';
    let relayErr: Error | null = null;
    try {
      relayRaw = await this.runner.runOsScript('relay-message', relayArgs, mediaPaths.length > 0 ? 18000 : 12000);
    } catch (err) {
      relayErr = err instanceof Error ? err : new Error(String(err));
      const execErr = err as { stdout?: string };
      relayRaw = (execErr.stdout ?? '').trim();
    }

    let relayJson: {
      sent?: boolean;
      delivered?: boolean;
      alreadyDelivered?: boolean;
      recoveredAfterFocusLoss?: boolean;
      refused?: boolean;
      reason?: string;
      error?: string;
    } = {};
    if (relayRaw) {
      try {
        const line = relayRaw.split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? relayRaw;
        relayJson = JSON.parse(line) as typeof relayJson;
      } catch {
        // ignore unparseable stdout
      }
    }

    // Wait briefly for target app to accept input & reflect delivery
    await new Promise((r) => setTimeout(r, 450));
    let afterOut = await this.inventory.readWindowOutput(win.id, { allowOcr: false }).catch(() => null);

    // Check ground-truth screen state even if relay-message threw/refused (in case focus was stolen AFTER Enter!)
    let appearedInChat = Boolean(
      cleanMessage && afterOut?.rawText && messageNewlyAppearedInText(beforeOut?.rawText, afterOut.rawText, cleanMessage),
    );
    if (!appearedInChat && cleanMessage && !relayErr && relayJson.sent !== false && !relayJson.alreadyDelivered) {
      // One brief settle check for slow Electron rendering
      await new Promise((r) => setTimeout(r, 450));
      afterOut = await this.inventory.readWindowOutput(win.id, { allowOcr: false }).catch(() => afterOut);
      appearedInChat = Boolean(
        afterOut?.rawText && messageNewlyAppearedInText(beforeOut?.rawText, afterOut.rawText, cleanMessage),
      );
    }

    const alreadyDelivered = Boolean(relayJson.alreadyDelivered);
    const recoveredAfterError = Boolean((relayErr || relayJson.sent === false || relayJson.refused) && appearedInChat) ||
      Boolean(relayJson.recoveredAfterFocusLoss);

    if ((relayErr || relayJson.sent === false || relayJson.refused) && !appearedInChat && !alreadyDelivered && !recoveredAfterError) {
      const failReason = relayJson.error || relayErr?.message || `Failed to relay message to ${win.app} (${win.id}).`;
      await this.store
        .logAudit({
          actor: options.actor ?? 'phone',
          action: 'relay_message',
          target: `${win.app} — ${win.title}`,
          summary: `Relay failed for ${win.app} [${win.id}]: ${failReason.slice(0, 140)}`,
          details: {
            windowId: win.id,
            pid: win.pid,
            delivered: false,
            selectedChat: verifiedChatTitle,
            panel: verifiedChatPanel,
            error: failReason,
          },
          outcome: 'error',
          controlState: this.control.getState(),
        })
        .catch(() => undefined);
      await this.store
        .appendWorkingMemory(
          `Relay FAILED to ${win.app} [${win.id}]${verifiedChatTitle ? ` [chat: "${verifiedChatTitle}"]` : ''}: "${message.slice(0, 100)}" (${failReason.slice(0, 100)})`,
        )
        .catch(() => undefined);
      throw new Error(failReason);
    }

    // Strict verification: never mark delivered=true merely because beforeOut/afterOut is null or a chrome hash ticked!
    const delivered = cleanMessage
      ? alreadyDelivered || recoveredAfterError || appearedInChat
      : mediaPaths.length > 0 && relayJson.sent !== false && !relayJson.refused;
    const reason = delivered
      ? undefined
      : !afterOut?.rawText?.trim()
        ? 'chat_unreadable_empty'
        : 'message_not_seen_in_chat';

    let screenshots: ScreenshotPair | undefined;
    let screenshotUrl: string | undefined;

    if (!liveViewActive) {
      if (requestedMode === 'before_after') {
        const after = await this.takeScreenshot(win.id).catch(() => null);
        afterUrl = after?.url;
        if (beforeUrl || afterUrl) {
          screenshots = { beforeUrl, afterUrl, capturedAt: new Date().toISOString() };
        }
      } else if (modalResult?.screenshots) {
        // Unexpected modal/auth dialog encountered — visual evidence is necessary
        screenshots = modalResult.screenshots;
      } else if (requestedMode === 'single' || !delivered) {
        // User explicitly asked for a screenshot, or delivery couldn't be confirmed via text
        const after = await this.takeScreenshot(win.id).catch(() => null);
        screenshotUrl = after?.url;
      }
    }

    const auditScreenshots: ScreenshotPair | undefined =
      screenshots ?? (screenshotUrl ? { afterUrl: screenshotUrl, capturedAt: new Date().toISOString() } : undefined);

    const mediaSummary =
      mediaPaths.length > 0
        ? ` + ${mediaPaths.length} media (${mediaPaths.map((p) => path.basename(p)).join(', ')})`
        : '';

    const deliveryLabel = alreadyDelivered
      ? 'already delivered'
      : recoveredAfterError
        ? 'confirmed after error'
        : delivered
          ? 'confirmed'
          : 'unverified';

    const chatLabel = verifiedChatTitle ? ` [chat: "${verifiedChatTitle}"]` : '';
    const panelLabel = verifiedChatPanel ? ` [${verifiedChatPanel}]` : '';

    await this.store.logAudit({
      actor: options.actor ?? 'phone',
      action: 'relay_message',
      target: `${win.app} — ${win.title}`,
      summary: `Relayed to ${win.app} [${win.id}]${chatLabel}${panelLabel}: "${message.slice(0, 100)}"${mediaSummary} (${deliveryLabel})`,
      details: {
        windowId: win.id,
        pid: win.pid,
        delivered,
        alreadyDelivered,
        recoveredAfterError,
        reason,
        selectedChat: verifiedChatTitle,
        panel: verifiedChatPanel,
        modalHandled,
        mediaCount: mediaPaths.length,
      },
      outcome: delivered ? 'ok' : 'error',
      controlState: this.control.getState(),
      screenshots: auditScreenshots,
    });

    await this.store.logJournal({
      request: `Relay to ${win.app}: ${message}${mediaSummary}`,
      channel: `window:${win.id}`,
      intent: 'relay_message',
      steps: mediaPaths.length > 0 ? ['focus-window', 'paste-media', 'relay-message', 'verify-delivery'] : ['focus-window', 'relay-message', 'verify-delivery'],
      skillsUsed: ['relay-message'],
      outcome: delivered ? 'ok' : 'error',
      summary: delivered
        ? `Delivered message${mediaSummary} to ${win.app} [${win.id}]${chatLabel}${panelLabel}`
        : `Sent message${mediaSummary} to ${win.app} [${win.id}]${chatLabel}${panelLabel} but delivery could not be verified (${reason})`,
      durationMs: 600,
    });

    await this.store.appendWorkingMemory(
      `Relayed to ${win.app} [${win.id}] (${win.title})${chatLabel}${panelLabel}: "${message.slice(0, 120)}"${mediaSummary} (${deliveryLabel}${reason ? `: ${reason}` : ''})`,
    );

    if (delivered && win.projectPath) {
      await this.store.upsertProjectMemory({
        name: win.projectName ?? path.basename(win.projectPath),
        projectPath: win.projectPath,
        tool: win.app,
        branch: win.gitBranch,
        rootEntries: win.rootEntries,
        state: 'used via hand-off',
        explicit: true,
      });
    }

    return {
      delivered,
      ...(alreadyDelivered ? { alreadyDelivered: true } : {}),
      ...(recoveredAfterError ? { recoveredAfterError: true } : {}),
      ...(reason ? { reason } : {}),
      ...(verifiedChatTitle ? { selectedChat: verifiedChatTitle } : {}),
      ...(verifiedChatPanel ? { panel: verifiedChatPanel } : {}),
      windowId: win.id,
      app: win.app,
      message,
      reply: afterOut,
      screenshots,
      screenshotUrl,
      modalHandled,
    };
  }

  /**
   * Fast-path "hand task to agent X": focuses the target window, optionally starts a new chat
   * via `ide-action new-chat`, and delivers the task message + optional media attachments.
   */
  public async handTaskToWindow(
    windowId: string,
    message: string,
    options: {
      newChat?: boolean;
      panel?: string;
      chatTitle?: string;
      liveViewActive?: boolean;
      actor?: 'phone' | 'agent' | 'watchdog' | 'scheduler';
      screenshotMode?: 'auto' | ScreenshotMode;
      mediaPaths?: string[];
      expectedProjectPath?: string;
      expectedApp?: string;
      allowProjectMismatch?: boolean;
    } = {},
  ): Promise<RelayResult & { newChatOpened: boolean; title: string }> {
    this.control.assertCanAct();
    const win = await this.inventory.resolveWindow(windowId, { fresh: true });
    if (!win) {
      throw new Error(`Window ${windowId} not found in live inventory (stale or closed window ID).`);
    }

    if ((options.expectedProjectPath || options.expectedApp) && !options.allowProjectMismatch) {
      const check = verifyWindowForRepo(win, {
        expectedProjectPath: options.expectedProjectPath,
        expectedApp: options.expectedApp,
        allowProjectMismatch: false,
      });
      if (!check.ok) {
        await this.store.logAudit({
          actor: options.actor ?? 'phone',
          action: 'hand_task',
          target: `${win.app} — ${win.title}`,
          summary: check.detail,
          details: {
            windowId: win.id,
            pid: win.pid,
            refused: true,
            reason: check.reason,
            expectedRepo: check.expectedRepo,
            expectedApp: check.expectedApp,
            actualApp: win.app,
            actualProjectPath: check.actualProjectPath,
          },
          outcome: 'blocked',
          controlState: this.control.getState(),
        });
        return {
          delivered: false,
          refused: true,
          reason: check.reason,
          error: check.detail,
          expectedRepo: check.expectedRepo,
          expectedApp: check.expectedApp,
          actualProjectPath: check.actualProjectPath,
          windowId: win.id,
          app: win.app,
          message,
          newChatOpened: false,
          title: win.title,
        };
      }
    }

    let newChatOpened = false;
    let openedChatTitle: string | undefined;
    let resolvedPanel: string | undefined = normalizeChatPanel(options.panel);
    if (options.newChat && isIdeQuickActionKind(win.agentKind)) {
      // Check-before-retry guard: if the exact message is ALREADY visible in the active chat of this window
      // (e.g. a previous attempt opened a new chat and delivered it right before a host restart),
      // do NOT open a second blank chat and re-send it.
      const { cleanMessage } = message.trim()
        ? cleanRelayMessage(message, {
            targetProjectPath: win.projectPath,
            targetProjectName: win.projectName,
            targetWindowTitle: win.title,
          })
        : { cleanMessage: '' };
      if (cleanMessage) {
        const existingOut = await this.inventory.readWindowOutput(win.id, { allowOcr: false }).catch(() => null);
        if (!existingOut?.workspaceMismatch && existingOut?.rawText && messageAlreadyInText(existingOut.rawText, cleanMessage)) {
          await this.store.logAudit({
            actor: options.actor ?? 'phone',
            action: 'relay_message',
            target: `${win.app} — ${win.title}`,
            summary: `Skipped duplicate new-chat relay to ${win.app}: "${message.slice(0, 100)}" (already delivered)`,
            details: { windowId: win.id, pid: win.pid, delivered: true, alreadyDelivered: true },
            outcome: 'ok',
            controlState: this.control.getState(),
          });
          return {
            delivered: true,
            alreadyDelivered: true,
            windowId: win.id,
            app: win.app,
            message,
            reply: existingOut,
            newChatOpened: false,
            title: win.title,
          };
        }
      }

      const ncRes = await this.runIdeQuickAction(win.id, {
        action: 'new-chat',
        panel: options.panel,
        captureScreenshot: false,
        actor: options.actor === 'agent' ? 'agent' : 'phone',
        expectedProjectPath: options.expectedProjectPath,
        expectedApp: options.expectedApp,
        allowProjectMismatch: options.allowProjectMismatch,
      });
      if (!ncRes.ok || !ncRes.verified) {
        throw new Error(ncRes.error || `Could not open a new chat in ${win.app}.`);
      }
      newChatOpened = true;
      if (ncRes.selectedChat) openedChatTitle = ncRes.selectedChat;
      if (ncRes.panel) resolvedPanel = normalizeChatPanel(ncRes.panel) ?? resolvedPanel;
    }

    const relayRes = await this.relayToWindow(win.id, message, {
      liveViewActive: options.liveViewActive,
      actor: options.actor,
      screenshotMode: options.screenshotMode,
      mediaPaths: options.mediaPaths,
      expectedProjectPath: options.expectedProjectPath,
      expectedApp: options.expectedApp,
      allowProjectMismatch: options.allowProjectMismatch,
      chatTitle: options.chatTitle,
      chatPanel: resolvedPanel,
    });

    return {
      ...relayRes,
      selectedChat: relayRes.selectedChat ?? openedChatTitle,
      panel: relayRes.panel ?? resolvedPanel,
      newChatOpened,
      title: win.title,
    };
  }

  /**
   * Watches a relayed window asynchronously (J5.3) until the target agent produces a settled reply,
   * then invokes onReply with the structured Markdown output (and an optional screenshot if requested).
   */
  public watchForAgentReply(
    windowId: string,
    baselineHash: string | undefined,
    wantsScreenshot: boolean,
    onReply: (output: StructuredOutput, screenshotUrl?: string) => void,
    options: { pollMs?: number; maxWaitMs?: number } = {},
  ): () => void {
    const pollMs = options.pollMs ?? 3000;
    const maxWaitMs = options.maxWaitMs ?? 5 * 60_000;
    const startedAt = Date.now();
    let lastHash = baselineHash;
    let sawChange = false;
    let stopped = false;

    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      this.inventory.off('output', onInventoryOutput);
    };

    const handleObserved = async (out: StructuredOutput) => {
      if (stopped) return;
      if (lastHash && out.contentHash !== lastHash) {
        sawChange = true;
        lastHash = out.contentHash;
        if (out.status === 'waiting_for_input' || out.status === 'error') {
          cleanup();
          const shotUrl = wantsScreenshot ? (await this.takeScreenshot(windowId).catch(() => null))?.url : undefined;
          void this.store
            .appendWorkingMemory(
              `Observed ${out.app} [${windowId}]${out.chatTitle ? ` [chat: "${out.chatTitle}"]` : ''} ${out.status}: ${out.oneLineStatus.slice(0, 140)}`,
            )
            .catch(() => undefined);
          onReply(out, shotUrl);
        }
        return;
      }
      if (sawChange && (out.status === 'idle' || out.status === 'waiting_for_input' || out.status === 'error')) {
        cleanup();
        const shotUrl = wantsScreenshot ? (await this.takeScreenshot(windowId).catch(() => null))?.url : undefined;
        void this.store
          .appendWorkingMemory(
            `Observed reply from ${out.app} [${windowId}]${out.chatTitle ? ` [chat: "${out.chatTitle}"]` : ''} (${out.status}): ${out.oneLineStatus.slice(0, 140)}`,
          )
          .catch(() => undefined);
        onReply(out, shotUrl);
      }
    };

    const onInventoryOutput = (ev: { window: WindowEntry; output: StructuredOutput }) => {
      if (ev.window.id === windowId) {
        void handleObserved(ev.output);
      }
    };
    this.inventory.on('output', onInventoryOutput);

    const timer = setInterval(async () => {
      if (stopped || Date.now() - startedAt > maxWaitMs) {
        cleanup();
        return;
      }
      const out = await this.inventory.readWindowOutput(windowId, { allowOcr: false }).catch(() => null);
      if (out) {
        await handleObserved(out);
      }
    }, pollMs);

    return cleanup;
  }

  private async verifyAppAction(action: 'open-app' | 'close-app', app: string, args: string[],
      actor: 'phone' | 'agent' = 'phone', pid?: number) {
    const opening = action === 'open-app';
    try {
      const raw = await this.runner.runOsScript(action, args, opening ? 12000 : 10000);
      if (process.platform !== 'darwin') {
        // Linux launchers acknowledge dispatch before the window manager updates.
        await new Promise(resolve => setTimeout(resolve, opening ? 700 : 500));
        await this.inventory.refresh(false);
        return;
      }
      const result = JSON.parse(raw);
      const failed = new Error(`Could not verify ${opening ? 'opening' : 'closing'} ${app}`);
      if (result?.ok !== true || (pid && result.pid != null && result.pid !== pid)) throw failed;
      const windows = await this.inventory.refresh(false, { requireFresh: true });
      if (opening) {
        if (!result.opened || !windows.some(w => w.id === result.windowId && w.pid === result.pid &&
          (appsMatch(app, w.app) || w.bundleId === app))) throw failed;
      } else if (!result.terminated || !result.closed ||
          windows.some(w => pid ? w.pid === pid : appsMatch(app, w.app))) {
        throw failed;
      }
    } catch (error) {
      await this.store.logAudit({ actor, action: opening ? 'open_app' : 'close_app',
        target: app, summary: `Could not verify ${action} for ${app}. Check current state before retrying.`,
        outcome: 'error', controlState: this.control.getState() });
      throw error;
    }
  }

  public async openApp(
    appName: string,
    folderPath?: string,
    options: { liveViewActive?: boolean; actor?: 'phone' | 'agent'; screenshotMode?: ScreenshotMode } = {},
  ): Promise<{ opened: boolean; screenshots?: ScreenshotPair; screenshotUrl?: string }> {
    const started = Date.now();
    this.control.assertCanAct();
    const screenshotMode = options.screenshotMode ?? 'none';
    let beforeUrl: string | undefined;
    let afterUrl: string | undefined;

    if (!options.liveViewActive && screenshotMode === 'before_after') {
      beforeUrl = (await this.takeScreenshot().catch(() => null))?.url;
    }

    const args = folderPath ? [appName, folderPath] : [appName];
    await this.verifyAppAction('open-app', appName, args, options.actor);

    let screenshots: ScreenshotPair | undefined;
    let screenshotUrl: string | undefined;

    if (!options.liveViewActive) {
      if (screenshotMode === 'before_after') {
        afterUrl = (await this.takeScreenshot().catch(() => null))?.url;
        if (beforeUrl || afterUrl) {
          screenshots = { beforeUrl, afterUrl, capturedAt: new Date().toISOString() };
        }
      } else if (screenshotMode === 'single') {
        screenshotUrl = (await this.takeScreenshot().catch(() => null))?.url;
      }
    }

    if (folderPath) {
      const projectName = path.basename(folderPath.replace(/\/+$/, '')) || folderPath;
      await this.store.upsertProjectMemory({
        name: projectName,
        projectPath: folderPath,
        tool: appName,
        state: 'opened via Steward',
        explicit: true,
      });
    }

    await this.store.logAudit({
      actor: options.actor ?? 'phone',
      action: 'open_app',
      target: folderPath ? `${appName} (${folderPath})` : appName,
      summary: folderPath ? `Opened ${appName} on ${folderPath}` : `Opened ${appName}`,
      outcome: 'ok',
      controlState: this.control.getState(),
      screenshots:
        screenshots ?? (screenshotUrl ? { afterUrl: screenshotUrl, capturedAt: new Date().toISOString() } : undefined),
    });

    await this.store.logJournal({
      request: folderPath ? `Open ${appName} on ${folderPath}` : `Open ${appName}`,
      channel: 'general',
      intent: 'open_app',
      steps: ['open-app', 'refresh-inventory'],
      skillsUsed: ['open-project'],
      outcome: 'ok',
      summary: `Opened ${appName}${folderPath ? ` on ${folderPath}` : ''}`,
      durationMs: Date.now() - started,
    });

    await this.store.appendWorkingMemory(`Opened ${appName}${folderPath ? ` on ${folderPath}` : ''}`);
    return { opened: true, screenshots, screenshotUrl };
  }

  public async closeApp(
    appName: string,
    pid?: number,
    options: { liveViewActive?: boolean; actor?: 'phone' | 'agent'; screenshotMode?: ScreenshotMode } = {},
  ): Promise<{ closed: boolean; screenshots?: ScreenshotPair; screenshotUrl?: string }> {
    const started = Date.now();
    this.control.assertCanAct();
    const screenshotMode = options.screenshotMode ?? 'none';
    let beforeUrl: string | undefined;
    let afterUrl: string | undefined;

    if (!options.liveViewActive && screenshotMode === 'before_after') {
      beforeUrl = (await this.takeScreenshot().catch(() => null))?.url;
    }

    const args = pid ? [appName, String(pid)] : [appName];
    await this.verifyAppAction('close-app', appName, args, options.actor, pid);

    let screenshots: ScreenshotPair | undefined;
    let screenshotUrl: string | undefined;

    if (!options.liveViewActive) {
      if (screenshotMode === 'before_after') {
        afterUrl = (await this.takeScreenshot().catch(() => null))?.url;
        if (beforeUrl || afterUrl) {
          screenshots = { beforeUrl, afterUrl, capturedAt: new Date().toISOString() };
        }
      } else if (screenshotMode === 'single') {
        screenshotUrl = (await this.takeScreenshot().catch(() => null))?.url;
      }
    }

    await this.store.logAudit({
      actor: options.actor ?? 'phone',
      action: 'close_app',
      target: appName,
      summary: `Closed ${appName}`,
      outcome: 'ok',
      controlState: this.control.getState(),
      screenshots:
        screenshots ?? (screenshotUrl ? { afterUrl: screenshotUrl, capturedAt: new Date().toISOString() } : undefined),
    });

    await this.store.logJournal({
      request: `Close ${appName}`,
      channel: 'general',
      intent: 'close_app',
      steps: ['close-app', 'refresh-inventory'],
      skillsUsed: ['close-app'],
      outcome: 'ok',
      summary: `Closed ${appName}`,
      durationMs: Date.now() - started,
    });

    await this.store.appendWorkingMemory(`Closed ${appName}`);
    return { closed: true, screenshots, screenshotUrl };
  }
}
