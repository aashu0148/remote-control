import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ScreenshotPair, StructuredOutput } from '@steward/shared';
import type { AuditAndJournalStore } from './audit.js';
import type { StewardPaths } from './config.js';
import type { ControlManager } from './control.js';
import type { WindowInventory } from './inventory.js';
import type { ScriptRunner } from './scripts-runner.js';

export interface RelayResult {
  delivered: boolean;
  windowId: string;
  app: string;
  message: string;
  reply?: StructuredOutput | null;
  screenshots?: ScreenshotPair;
  modalHandled?: string;
}

/**
 * Normalizes natural phone relay phrasing (J5) before typing into the target coding agent:
 * e.g., "tell it to fix the failing login test, and send me a screenshot"
 * -> { cleanMessage: "fix the failing login test", wantsScreenshot: true }
 */
export function cleanRelayMessage(raw: string): { cleanMessage: string; wantsScreenshot: boolean } {
  let text = raw.trim();
  const wantsScreenshot = /\b(?:and\s+)?(?:send|take|show)(?:\s+me)?\s+(?:a\s+)?screenshot\b/i.test(text);
  text = text.replace(/^(?:please\s+)?(?:tell|ask)\s+(?:it|them|the agent|claude|codex|antigravity|chatgpt|cursor)\s+to\s+/i, '');
  text = text.replace(/^(?:please\s+)?have\s+it\s+/i, '');
  if (wantsScreenshot) {
    text = text.replace(/[,.;]?\s*\b(?:and\s+)?(?:send|take|show)(?:\s+me)?\s+(?:a\s+)?screenshot\b\.?/gi, '').trim();
  }
  return { cleanMessage: text || raw.trim(), wantsScreenshot };
}

export class RelayEngine {
  private readonly paths: StewardPaths;
  private readonly runner: ScriptRunner;
  private readonly inventory: WindowInventory;
  private readonly control: ControlManager;
  private readonly store: AuditAndJournalStore;

  constructor(
    paths: StewardPaths,
    runner: ScriptRunner,
    inventory: WindowInventory,
    control: ControlManager,
    store: AuditAndJournalStore,
  ) {
    this.paths = paths;
    this.runner = runner;
    this.inventory = inventory;
    this.control = control;
    this.store = store;
  }

  public async takeScreenshot(windowId?: string): Promise<{ filename: string; url: string; filePath: string }> {
    await fs.mkdir(this.paths.screenshotsDir, { recursive: true });
    const filename = `shot_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.png`;
    const filePath = path.join(this.paths.screenshotsDir, filename);
    const args = windowId ? [filePath, windowId] : [filePath];
    await this.runner.runOsScript('screenshot', args, 10000);
    return {
      filename,
      url: `/api/screenshots/${filename}`,
      filePath,
    };
  }

  /**
   * Computer-use fallback for unexpected dialogs, permission prompts, or system popups blocking a flow (Risks):
   * 1) Checks target app AX dialogs AND system popup windows (UserNotificationCenter, CoreServicesUIAgent, SecurityAgent, polkit).
   * 2) Captures screenshot + runs OCR on the modal to read its actual text before deciding.
   * 3) Holds & reports sensitive login/password/keychain prompts (never auto-bypasses credentials).
   * 4) Dismisses benign update/info/permission dialogs via Escape/click and logs exactly what was done.
   */
  private async handleBlockingModalIfPresent(windowId: string): Promise<string | undefined> {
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
      await this.store.logAudit({
        actor: 'agent',
        action: 'modal_sensitive_blocked',
        target: windowId,
        summary: `Sensitive auth/login modal detected (${dialogs.join(', ')}) — paused for user`,
        outcome: 'blocked',
        controlState: this.control.getState(),
        screenshots: modalShot ? { beforeUrl: modalShot.url, capturedAt: new Date().toISOString() } : undefined,
      });
      return `Blocked by sensitive login/auth dialog (${dialogs.join(', ')}) — user action required via Live View or at the host.`;
    }

    const targetWin = systemModalWin ?? this.inventory.getWindow(windowId);
    if (targetWin) {
      await this.runner.runOsScript('focus-window', [String(targetWin.pid), targetWin.app, targetWin.id]).catch(() => undefined);
      // 1. Try precise Accessibility button press first (OK / Allow / Continue / Not Now / Later / Dismiss)
      const btnRaw = await this.runner
        .runOsScript('click-button', [String(targetWin.pid), 'OK,Allow,Continue,Not Now,Later,Dismiss,Close'], 4000)
        .catch(() => '');
      let clickedMethod = '';
      try {
        const parsed = btnRaw ? (JSON.parse(btnRaw) as { clicked?: boolean; label?: string }) : {};
        if (parsed.clicked) clickedMethod = `clicked AX button "${parsed.label}"`;
      } catch {
        // ignore
      }
      // 2. Fallback to Escape hotkey + coordinate click if AX button wasn't exposed
      if (!clickedMethod) {
        await this.runner.runOsScript('hotkey', ['escape']).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 150));
        const clickX = Math.round(targetWin.bounds.x + targetWin.bounds.width * 0.5);
        const clickY = Math.round(targetWin.bounds.y + targetWin.bounds.height * 0.55);
        await this.runner.runOsScript('mouse-click', [String(clickX), String(clickY)]).catch(() => undefined);
        clickedMethod = `Escape/click at (${clickX}, ${clickY})`;
      }
      const afterShot = await this.takeScreenshot(targetWin.id).catch(() => null);
      await this.store.logAudit({
        actor: 'agent',
        action: 'modal_fallback_click',
        target: `${targetWin.app} (${targetWin.id})`,
        summary: `Dismissed unexpected dialog "${dialogs.join(', ')}" via ${clickedMethod}`,
        outcome: 'ok',
        controlState: this.control.getState(),
        screenshots:
          modalShot || afterShot
            ? { beforeUrl: modalShot?.url, afterUrl: afterShot?.url, capturedAt: new Date().toISOString() }
            : undefined,
      });
      return `Detected and dismissed unexpected dialog (${dialogs.join(', ')}) — ${clickedMethod}`;
    }
    return undefined;
  }

  public async relayToWindow(
    windowId: string,
    message: string,
    options: { liveViewActive?: boolean; actor?: 'phone' | 'agent' | 'watchdog' | 'scheduler' } = {},
  ): Promise<RelayResult> {
    this.control.assertCanAct();
    const win = this.inventory.getWindow(windowId);
    if (!win) {
      throw new Error(`Window ${windowId} not found in live inventory.`);
    }

    const liveViewActive = Boolean(options.liveViewActive);
    let beforeUrl: string | undefined;
    let afterUrl: string | undefined;

    // V3: capture before screenshot when live view is off
    if (!liveViewActive) {
      const before = await this.takeScreenshot(win.id).catch(() => null);
      beforeUrl = before?.url;
    }

    const beforeOut = await this.inventory.readWindowOutput(win.id).catch(() => null);
    const modalHandled = await this.handleBlockingModalIfPresent(win.id);

    const { cleanMessage } = cleanRelayMessage(message);

    // Dispatch relay script (focus -> focus-chat-input -> paste/type -> Enter)
    await this.runner.runOsScript('relay-message', [String(win.pid), win.app, cleanMessage], 12000);

    // Wait briefly for target app to accept input & reflect delivery
    await new Promise((r) => setTimeout(r, 450));
    const afterOut = await this.inventory.readWindowOutput(win.id).catch(() => null);

    // Confirm delivery: output hash changed OR message snippet appears in text OR script reported sent
    const snippet = cleanMessage.trim().slice(0, 24).toLowerCase();
    const delivered =
      !beforeOut ||
      !afterOut ||
      beforeOut.contentHash !== afterOut.contentHash ||
      afterOut.rawText.toLowerCase().includes(snippet);

    if (!liveViewActive) {
      const after = await this.takeScreenshot(win.id).catch(() => null);
      afterUrl = after?.url;
    }

    const screenshots: ScreenshotPair | undefined =
      beforeUrl || afterUrl ? { beforeUrl, afterUrl, capturedAt: new Date().toISOString() } : undefined;

    await this.store.logAudit({
      actor: options.actor ?? 'phone',
      action: 'relay_message',
      target: `${win.app} — ${win.title}`,
      summary: `Relayed message to ${win.app}: "${message.slice(0, 100)}" (${delivered ? 'confirmed' : 'sent'})`,
      details: { windowId: win.id, pid: win.pid, delivered, modalHandled },
      outcome: 'ok',
      controlState: this.control.getState(),
      screenshots,
    });

    await this.store.logJournal({
      request: `Relay to ${win.app}: ${message}`,
      channel: `window:${win.id}`,
      intent: 'relay_message',
      steps: ['focus-window', 'relay-message', 'verify-delivery'],
      skillsUsed: ['relay-message'],
      outcome: 'ok',
      summary: `Delivered message to ${win.app} (${win.title})`,
      durationMs: 600,
    });

    await this.store.appendWorkingMemory(`Relayed to ${win.app} (${win.title}): "${message.slice(0, 120)}"`);

    return {
      delivered,
      windowId: win.id,
      app: win.app,
      message,
      reply: afterOut,
      screenshots,
      modalHandled,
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
    const maxWaitMs = options.maxWaitMs ?? 90_000;
    const startedAt = Date.now();
    let lastHash = baselineHash;
    let sawChange = false;
    let stopped = false;

    const timer = setInterval(async () => {
      if (stopped || Date.now() - startedAt > maxWaitMs) {
        clearInterval(timer);
        return;
      }
      const out = await this.inventory.readWindowOutput(windowId, { allowOcr: false }).catch(() => null);
      if (!out) return;
      if (lastHash && out.contentHash !== lastHash) {
        sawChange = true;
        lastHash = out.contentHash;
        if (out.status === 'waiting_for_input' || out.status === 'error') {
          stopped = true;
          clearInterval(timer);
          const shotUrl = wantsScreenshot ? (await this.takeScreenshot(windowId).catch(() => null))?.url : undefined;
          onReply(out, shotUrl);
        }
        return;
      }
      if (sawChange && (out.status === 'idle' || out.status === 'waiting_for_input' || out.status === 'error')) {
        stopped = true;
        clearInterval(timer);
        const shotUrl = wantsScreenshot ? (await this.takeScreenshot(windowId).catch(() => null))?.url : undefined;
        onReply(out, shotUrl);
      }
    }, pollMs);

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  public async openApp(
    appName: string,
    folderPath?: string,
    options: { liveViewActive?: boolean; actor?: 'phone' | 'agent' } = {},
  ): Promise<{ opened: boolean; screenshots?: ScreenshotPair }> {
    this.control.assertCanAct();
    let beforeUrl: string | undefined;
    let afterUrl: string | undefined;

    if (!options.liveViewActive) {
      beforeUrl = (await this.takeScreenshot().catch(() => null))?.url;
    }

    const args = folderPath ? [appName, folderPath] : [appName];
    await this.runner.runOsScript('open-app', args, 12000);
    await new Promise((r) => setTimeout(r, 700));
    await this.inventory.refresh(false);

    if (!options.liveViewActive) {
      afterUrl = (await this.takeScreenshot().catch(() => null))?.url;
    }

    const screenshots: ScreenshotPair | undefined =
      beforeUrl || afterUrl ? { beforeUrl, afterUrl, capturedAt: new Date().toISOString() } : undefined;

    if (folderPath) {
      const projectName = path.basename(folderPath.replace(/\/+$/, '')) || folderPath;
      const line = `- ${projectName}: ${folderPath} | ${appName} | opened via Steward | updated: ${new Date().toISOString()}\n`;
      await fs.appendFile(this.paths.projectsMemoryPath, line, 'utf8').catch(() => undefined);
    }

    await this.store.logAudit({
      actor: options.actor ?? 'phone',
      action: 'open_app',
      target: folderPath ? `${appName} (${folderPath})` : appName,
      summary: folderPath ? `Opened ${appName} on ${folderPath}` : `Opened ${appName}`,
      outcome: 'ok',
      controlState: this.control.getState(),
      screenshots,
    });

    await this.store.logJournal({
      request: folderPath ? `Open ${appName} on ${folderPath}` : `Open ${appName}`,
      channel: 'general',
      intent: 'open_app',
      steps: ['open-app', 'refresh-inventory'],
      skillsUsed: ['open-project'],
      outcome: 'ok',
      summary: `Opened ${appName}${folderPath ? ` on ${folderPath}` : ''}`,
      durationMs: 800,
    });

    await this.store.appendWorkingMemory(`Opened ${appName}${folderPath ? ` on ${folderPath}` : ''}`);
    return { opened: true, screenshots };
  }

  public async closeApp(
    appName: string,
    pid?: number,
    options: { liveViewActive?: boolean; actor?: 'phone' | 'agent' } = {},
  ): Promise<{ closed: boolean; screenshots?: ScreenshotPair }> {
    this.control.assertCanAct();
    let beforeUrl: string | undefined;
    let afterUrl: string | undefined;

    if (!options.liveViewActive) {
      beforeUrl = (await this.takeScreenshot().catch(() => null))?.url;
    }

    const args = pid ? [appName, String(pid)] : [appName];
    await this.runner.runOsScript('close-app', args, 10000);
    await new Promise((r) => setTimeout(r, 500));
    await this.inventory.refresh(false);

    if (!options.liveViewActive) {
      afterUrl = (await this.takeScreenshot().catch(() => null))?.url;
    }

    const screenshots: ScreenshotPair | undefined =
      beforeUrl || afterUrl ? { beforeUrl, afterUrl, capturedAt: new Date().toISOString() } : undefined;

    await this.store.logAudit({
      actor: options.actor ?? 'phone',
      action: 'close_app',
      target: appName,
      summary: `Closed ${appName}`,
      outcome: 'ok',
      controlState: this.control.getState(),
      screenshots,
    });

    await this.store.logJournal({
      request: `Close ${appName}`,
      channel: 'general',
      intent: 'close_app',
      steps: ['close-app', 'refresh-inventory'],
      skillsUsed: ['close-app'],
      outcome: 'ok',
      summary: `Closed ${appName}`,
      durationMs: 600,
    });

    await this.store.appendWorkingMemory(`Closed ${appName}`);
    return { closed: true, screenshots };
  }
}
