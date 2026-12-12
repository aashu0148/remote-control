import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {
  analyzeAgentOutput,
  classifyAgentApp,
  isIdeQuickActionKind,
  sanitizeBoundChatTitle,
  type ReaderSource,
  type StructuredOutput,
  type WindowEntry,
  type WindowStatus,
  type WorkspaceUiElementHint,
} from '@steward/shared';
import type { ScriptRunner } from './scripts-runner.js';
import type { WindowContextEnricher } from './window-context.js';

interface RawWindowRow {
  id: string;
  app: string;
  bundleId?: string;
  pid: number;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  focused: boolean;
  onCurrentSpace?: boolean;
  minimized?: boolean;
  documentPath?: string | null;
}

export interface WindowTransitionEvent {
  window: WindowEntry;
  previousStatus: WindowStatus;
  nextStatus: WindowStatus;
  reason?: string;
}

export interface WindowOutputEvent {
  window: WindowEntry;
  output: StructuredOutput;
  contentChanged: boolean;
  previousStatus: WindowStatus;
}

export class WindowInventory extends EventEmitter {
  private readonly runner: ScriptRunner;
  private readonly contextEnricher?: WindowContextEnricher;
  private readonly onProjectObserved?: (win: WindowEntry) => void;
  private windows: WindowEntry[] = [];
  private screenBounds: { width: number; height: number } = { width: 1440, height: 900 };
  private readonly outputs = new Map<string, StructuredOutput>();
  private readonly lastChangedByWin = new Map<string, number>();
  private readonly lastHashByWin = new Map<string, string>();
  private readonly prevStatusByWin = new Map<string, WindowStatus>();
  private readonly lastDialogsByWin = new Map<string, string[]>();
  private pollTimer: NodeJS.Timeout | null = null;
  private pollCount = 0;
  private listInFlight: Promise<WindowEntry[]> | null = null;
  private isReadingOutputs = false;

  constructor(
    runner: ScriptRunner,
    options: {
      contextEnricher?: WindowContextEnricher;
      onProjectObserved?: (win: WindowEntry) => void;
    } = {},
  ) {
    super();
    this.runner = runner;
    this.contextEnricher = options.contextEnricher;
    this.onProjectObserved = options.onProjectObserved;
  }

  public getWindows(): WindowEntry[] {
    return this.windows;
  }

  public getScreenBounds(): { width: number; height: number } {
    return this.screenBounds;
  }

  public getWindow(windowId: string): WindowEntry | undefined {
    return this.windows.find((w) => w.id === windowId);
  }

  public async resolveWindow(
    windowId: string,
    options: { fresh?: boolean } = {},
  ): Promise<WindowEntry | undefined> {
    if (!options.fresh) {
      const cached = this.getWindow(windowId);
      if (cached) return cached;
    }
    await this.refresh(false);
    return this.getWindow(windowId);
  }

  public findWindowsByApp(appQuery: string): WindowEntry[] {
    const q = appQuery.toLowerCase();
    const exact = this.windows.filter((w) => w.app.toLowerCase() === q);
    if (exact.length > 0) return exact;
    return this.windows.filter((w) => w.app.toLowerCase().includes(q) || w.title.toLowerCase().includes(q));
  }

  public findWindowByApp(appQuery: string): WindowEntry | undefined {
    return this.findWindowsByApp(appQuery)[0];
  }

  public getCachedOutput(windowId: string): StructuredOutput | undefined {
    return this.outputs.get(windowId);
  }

  public getDialogs(windowId: string): string[] {
    return this.lastDialogsByWin.get(windowId) ?? [];
  }

  public start(intervalMs = 2500): void {
    this.stop();
    void this.refreshScreenBounds();
    void this.refresh(true);
    this.pollTimer = setInterval(() => {
      this.pollCount++;
      // Every 3rd tick (~7.5s), automatically poll active agent window text (zero-token, no-OCR)
      // so Glance statuses & Push Notifications update automatically while away (W1, W4, M5).
      const shouldReadAgents = this.pollCount % 3 === 0;
      void this.refresh(shouldReadAgents);
    }, intervalMs);
  }

  public stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public async refreshScreenBounds(): Promise<{ width: number; height: number }> {
    try {
      const raw = await this.runner.runOsScript('screen-bounds', [], 3000);
      if (raw) {
        const parsed = JSON.parse(raw) as { width?: number; height?: number };
        if (parsed.width && parsed.height) {
          this.screenBounds = { width: parsed.width, height: parsed.height };
        }
      }
    } catch {
      // keep default
    }
    return this.screenBounds;
  }

  private encodeClaudeProjectDirName(projectPath: string): string {
    return path.resolve(projectPath).replace(/[^a-zA-Z0-9-]/g, '-');
  }

  private async tryReadClaudeTranscript(
    projectPath?: string,
    allowUnscopedFallback = true,
  ): Promise<string | null> {
    try {
      if (!projectPath && !allowUnscopedFallback) return null;
      const projectsDir = path.join(os.homedir(), '.claude', 'projects');
      const dirs = await fs.readdir(projectsDir, { withFileTypes: true });
      const expectedDirName = projectPath ? this.encodeClaudeProjectDirName(projectPath).toLowerCase() : null;
      let newestFile: { path: string; mtime: number } | null = null;
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        if (expectedDirName && d.name.toLowerCase() !== expectedDirName) continue;
        const sub = path.join(projectsDir, d.name);
        const files = await fs.readdir(sub).catch(() => []);
        for (const f of files) {
          if (!f.endsWith('.jsonl')) continue;
          const full = path.join(sub, f);
          const st = await fs.stat(full).catch(() => null);
          if (st && (!newestFile || st.mtimeMs > newestFile.mtime)) {
            newestFile = { path: full, mtime: st.mtimeMs };
          }
        }
      }
      if (!newestFile || Date.now() - newestFile.mtime > 30 * 60 * 1000) return null;
      const content = await fs.readFile(newestFile.path, 'utf8');
      const lines = content.trim().split('\n').slice(-20);
      const turns: string[] = [];
      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } };
          const role = obj.message?.role;
          if (role === 'assistant' || role === 'user') {
            const c = obj.message?.content;
            let text = '';
            if (typeof c === 'string') {
              text = c.trim();
            } else if (Array.isArray(c)) {
              text = c
                .filter((b): b is { type: string; text?: string } => typeof b === 'object' && b !== null && 'type' in b && b.type === 'text')
                .map((b) => b.text ?? '')
                .filter(Boolean)
                .join('\n')
                .trim();
            }
            if (text) {
              turns.push(`${role === 'user' ? '## You' : '## Claude'}\n${text}`);
            }
          }
        } catch {
          // ignore malformed line
        }
      }
      return turns.length > 0 ? turns.slice(-6).join('\n\n') : null;
    } catch {
      return null;
    }
  }

  private async codexSessionMatchesProject(filePath: string, projectPath: string): Promise<boolean> {
    try {
      const fh = await fs.open(filePath, 'r');
      try {
        const buf = Buffer.alloc(8192);
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        const head = buf.subarray(0, bytesRead).toString('utf8');
        const resolvedTarget = path.resolve(projectPath);
        for (const line of head.split('\n').slice(0, 10)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed) as { cwd?: string; payload?: { cwd?: string } };
            const cwd = obj.payload?.cwd ?? obj.cwd;
            if (typeof cwd === 'string' && cwd.trim()) {
              const resolvedCwd = path.resolve(cwd.trim());
              return (
                resolvedCwd === resolvedTarget ||
                resolvedCwd.startsWith(resolvedTarget + path.sep) ||
                resolvedTarget.startsWith(resolvedCwd + path.sep)
              );
            }
          } catch {
            // ignore malformed line
          }
        }
      } finally {
        await fh.close();
      }
    } catch {
      // ignore
    }
    return false;
  }

  private async tryReadCodexTranscript(
    projectPath?: string,
    allowUnscopedFallback = true,
  ): Promise<string | null> {
    try {
      if (!projectPath && !allowUnscopedFallback) return null;
      const sessionsRoot = path.join(os.homedir(), '.codex', 'sessions');
      const candidates: Array<{ path: string; mtime: number }> = [];
      const walk = async (dir: string, depth: number) => {
        if (depth > 4) return;
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            await walk(full, depth + 1);
          } else if (e.name.endsWith('.jsonl')) {
            const st = await fs.stat(full).catch(() => null);
            if (st) {
              candidates.push({ path: full, mtime: st.mtimeMs });
            }
          }
        }
      };
      await walk(sessionsRoot, 0);
      candidates.sort((a, b) => b.mtime - a.mtime);

      let newest: { path: string; mtime: number } | null = null;
      for (const c of candidates.slice(0, 20)) {
        if (Date.now() - c.mtime > 30 * 60 * 1000) break;
        if (projectPath) {
          if (await this.codexSessionMatchesProject(c.path, projectPath)) {
            newest = c;
            break;
          }
        } else {
          newest = c;
          break;
        }
      }
      if (!newest) return null;
      const raw = await fs.readFile(newest.path, 'utf8');
      const lines = raw.trim().split('\n').slice(-25);
      const turns: string[] = [];
      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as {
            type?: string;
            payload?: { role?: string; content?: Array<{ text?: string }> | string };
            content?: string;
          };
          const role = obj.payload?.role;
          if (role === 'assistant' || role === 'user') {
            const c = obj.payload?.content;
            let text = '';
            if (typeof c === 'string') text = c.trim();
            else if (Array.isArray(c)) {
              text = c.map((x) => x.text ?? '').filter(Boolean).join('\n').trim();
            }
            if (text) {
              turns.push(`${role === 'user' ? '## You' : '## Codex'}\n${text}`);
            }
          } else if (obj.type === 'agent_message' && typeof obj.content === 'string' && obj.content.trim()) {
            turns.push(`## Codex\n${obj.content.trim()}`);
          }
        } catch {
          // ignore malformed line
        }
      }
      return turns.length > 0 ? turns.slice(-6).join('\n\n') : null;
    } catch {
      return null;
    }
  }

  /**
   * Real Electron/Chromium CDP DOM text extraction over webSocketDebuggerUrl (W2),
   * reconstructing headings, lists, and fenced code blocks directly from the live DOM.
   * For multi-window apps, strictly matches the target window's title/project so sibling windows never cross-read.
   */
  public async tryReadElectronDom(
    appName: string,
    portsOrOptions:
      | number[]
      | {
          ports?: number[];
          windowTitle?: string;
          projectName?: string;
          allowUnscopedFallback?: boolean;
        } = [9222, 9223, 9229],
  ): Promise<string | null> {
    const opts = Array.isArray(portsOrOptions) ? { ports: portsOrOptions } : portsOrOptions;
    const ports = opts.ports ?? [9222, 9223, 9229];
    const allowUnscopedFallback = opts.allowUnscopedFallback ?? true;
    const targetTitle = opts.windowTitle?.trim().toLowerCase() ?? '';
    const targetProject = opts.projectName?.trim().toLowerCase() ?? '';

    const matchTargetPage = (
      targets: Array<{ title?: string; url?: string; webSocketDebuggerUrl?: string; type?: string }>,
    ) => {
      const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (pages.length === 0) return undefined;

      if (targetTitle) {
        const exactTitle = pages.find((t) => (t.title ?? '').trim().toLowerCase() === targetTitle);
        if (exactTitle) return exactTitle;
        const containsTitle = pages.find((t) => {
          const tt = (t.title ?? '').trim().toLowerCase();
          return tt.length > 0 && (tt.includes(targetTitle) || targetTitle.includes(tt));
        });
        if (containsTitle) return containsTitle;
      }

      if (targetProject && targetProject.length >= 2) {
        const byProject = pages.find((t) => (t.title ?? '').toLowerCase().includes(targetProject));
        if (byProject) return byProject;
      }

      if (!allowUnscopedFallback) {
        // Multi-window app: never blindly fall back to an arbitrary sibling page
        return undefined;
      }

      return (
        pages.find((t) => (t.title ?? '').toLowerCase().includes(appName.toLowerCase())) ??
        (pages.length === 1 ? pages[0] : undefined)
      );
    };

    for (const port of ports) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(400) });
        if (!res.ok) continue;
        const targets = (await res.json()) as Array<{ title?: string; url?: string; webSocketDebuggerUrl?: string; type?: string }>;
        const match = matchTargetPage(targets);
        if (!match?.webSocketDebuggerUrl) continue;

        const domMarkdown = await new Promise<string | null>((resolve) => {
          const ws = new WebSocket(match.webSocketDebuggerUrl!);
          const timer = setTimeout(() => {
            ws.terminate();
            resolve(null);
          }, 1200);

          ws.on('open', () => {
            const expression = `(() => {
              const nodes = document.querySelectorAll('pre, code, h1, h2, h3, li, p, [data-message-author-role], .markdown, .prose');
              if (!nodes.length) return (document.body?.innerText || '').slice(-4000);
              const out = [];
              const seen = new Set();
              for (const el of Array.from(nodes).slice(-80)) {
                if (el.tagName === 'CODE' && el.parentElement?.tagName === 'PRE') continue;
                const txt = (el.innerText || '').trim();
                if (!txt || seen.has(txt)) continue;
                seen.add(txt);
                if (el.tagName === 'PRE') out.push('\`\`\`\\n' + txt + '\\n\`\`\`');
                else if (el.tagName === 'H1' || el.tagName === 'H2' || el.tagName === 'H3') out.push('## ' + txt);
                else if (el.tagName === 'LI') out.push('- ' + txt);
                else out.push(txt);
              }
              return out.slice(-40).join('\\n\\n');
            })()`;
            ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
          });

          ws.on('message', (data) => {
            try {
              const msg = JSON.parse(data.toString('utf8')) as { id?: number; result?: { result?: { value?: string } } };
              if (msg.id === 1) {
                clearTimeout(timer);
                ws.close();
                const val = msg.result?.result?.value;
                resolve(typeof val === 'string' && val.trim().length > 0 ? val.trim() : null);
              }
            } catch {
              // ignore
            }
          });

          ws.on('error', () => {
            clearTimeout(timer);
            resolve(null);
          });
        });

        if (domMarkdown) return domMarkdown;
      } catch {
        // No CDP server on this port
      }
    }
    return null;
  }

  /**
   * Reads a single window's latest chat output using the strict W2 priority hierarchy:
   * 1) Terminal buffer / Accessibility API (`--no-ocr` first pass)
   * 2) App DOM (Electron CDP) / Claude session transcript
   * 3) Screenshot OCR fallback ONLY as last resort when allowOcr === true
   */
  public async readWindowOutput(
    windowId: string,
    options: { allowOcr?: boolean } = {},
  ): Promise<StructuredOutput | null> {
    const win = this.getWindow(windowId);
    if (!win) return null;

    const allowOcr = options.allowOcr ?? true;
    const hasSiblingSamePid =
      win.pid > 0 && this.windows.filter((w) => w.pid === win.pid).length > 1;
    const hasSiblingSameApp =
      this.windows.filter((w) => w.app.toLowerCase() === win.app.toLowerCase()).length > 1;
    const allowUnscopedFallback = !hasSiblingSamePid && !hasSiblingSameApp;

    let rawText = '';
    let source: ReaderSource = 'none';
    let dialogs: string[] = [];
    let readError: string | undefined;
    let readWindowTitle: string | undefined;
    let detectedChatTitle: string | undefined;
    let uiElements: WorkspaceUiElementHint[] | undefined;

    const parseReadPayload = (raw: string) => {
      const jsonLine = raw.split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? raw;
      return JSON.parse(jsonLine) as {
        source?: ReaderSource;
        text?: string;
        dialogs?: string[];
        error?: string;
        matchedWindow?: boolean;
        windowTitle?: string;
        chatTitle?: string;
        activeChatTitle?: string;
      };
    };

    // Tier 1: Fast zero-screenshot Terminal buffer or Accessibility API read
    try {
      const out = await this.runner.runOsScript('read-window', [String(win.pid), win.app, win.id, '--no-ocr'], 8000);
      if (out) {
        const parsed = parseReadPayload(out);
        if (parsed.error || parsed.matchedWindow === false) {
          readError = parsed.error || 'window_not_matched';
        } else {
          rawText = parsed.text ?? '';
          source = parsed.source ?? 'none';
          dialogs = parsed.dialogs ?? [];
          readWindowTitle = parsed.windowTitle || undefined;
          detectedChatTitle = sanitizeBoundChatTitle(parsed.activeChatTitle ?? parsed.chatTitle);
        }
      }
    } catch (err) {
      const execErr = err as { stdout?: string; message?: string };
      const errStdout = (execErr.stdout ?? '').trim();
      if (errStdout) {
        try {
          const parsed = parseReadPayload(errStdout);
          if (parsed.error) readError = parsed.error;
        } catch {
          // ignore
        }
      }
    }

    const isHardWindowMismatch =
      readError === 'window_not_found' ||
      readError === 'window_pid_mismatch' ||
      readError === 'invalid_window_id';

    // Tier 2: App DOM (Electron CDP) or Claude/Codex session transcript BEFORE OCR
    if (!isHardWindowMismatch && rawText.trim().length < 20) {
      if (win.agentKind === 'claude') {
        const transcript = await this.tryReadClaudeTranscript(win.projectPath, allowUnscopedFallback);
        if (transcript && transcript.length > rawText.length) {
          rawText = transcript;
          source = 'transcript';
        }
      } else if (win.agentKind === 'codex') {
        const transcript = await this.tryReadCodexTranscript(win.projectPath, allowUnscopedFallback);
        if (transcript && transcript.length > rawText.length) {
          rawText = transcript;
          source = 'transcript';
        }
      }
      if (rawText.trim().length < 20 && (win.agentKind === 'antigravity' || win.agentKind === 'cursor' || win.agentKind === 'vscode' || win.agentKind === 'codex' || win.agentKind === 'chatgpt')) {
        const domText = await this.tryReadElectronDom(win.app, {
          windowTitle: win.title,
          projectName: win.projectName,
          allowUnscopedFallback,
        });
        if (domText && domText.length > rawText.length) {
          rawText = domText;
          source = 'dom';
        }
      }
    }

    // Tier 3: True last-resort Screenshot OCR fallback (only when explicitly allowed)
    if (!isHardWindowMismatch && allowOcr && rawText.trim().length < 15) {
      try {
        const out = await this.runner.runOsScript('read-window', [String(win.pid), win.app, win.id], 12000);
        if (out) {
          const parsed = parseReadPayload(out);
          if (!parsed.error && (parsed.text ?? '').trim().length > rawText.trim().length) {
            rawText = parsed.text ?? '';
            source = parsed.source ?? 'ocr';
            readError = undefined;
          } else if (parsed.error && !readError) {
            readError = parsed.error;
          }
        }
      } catch {
        // OCR unavailable
      }
    }

    // Read-only UI metadata pass for IDE windows: captures active conversation title
    // (e.g. Antigravity "Conversation: <title>" button or VS Code active tab) and any
    // workspace selector / cross-workspace banner elements without stealing focus.
    if (!isHardWindowMismatch && isIdeQuickActionKind(win.agentKind) && source === 'accessibility' && rawText.trim().length > 0) {
      try {
        const uiRaw = await this.runner.runOsScript('inspect-ui', [String(win.pid), win.id], 2500);
        if (uiRaw) {
          const jsonLine = uiRaw.split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? uiRaw;
          const uiParsed = JSON.parse(jsonLine) as {
            trusted?: boolean;
            matchedWindow?: boolean;
            windowTitle?: string;
            elements?: Array<WorkspaceUiElementHint & { selected?: boolean }>;
          };
          if (uiParsed.trusted !== false && uiParsed.matchedWindow !== false && Array.isArray(uiParsed.elements)) {
            uiElements = uiParsed.elements;
            if (!readWindowTitle && uiParsed.windowTitle) {
              readWindowTitle = uiParsed.windowTitle;
            }
            if (!detectedChatTitle) {
              detectedChatTitle = this.extractActiveChatTitleFromUi(
                win.agentKind,
                uiParsed.elements,
                win.projectName,
              );
            }
          }
        }
      } catch {
        // Optional metadata pass — never fail window read if inspect-ui is unavailable
      }
    }

    this.lastDialogsByWin.set(win.id, dialogs);

    const now = Date.now();
    const prevHash = this.lastHashByWin.get(win.id);
    const prevChangedAt = this.lastChangedByWin.get(win.id) ?? now;
    const secondsSinceChange = (now - prevChangedAt) / 1000;

    const augmentedText =
      dialogs.length > 0
        ? `${rawText}\n\n[Modal Dialog Open: ${dialogs.join(', ')} — waiting for user input]`
        : rawText;

    const analyzed = analyzeAgentOutput(augmentedText, prevHash, secondsSinceChange, 300, {
      app: win.app,
      title: readWindowTitle || win.title,
      agentKind: win.agentKind,
      source,
      projectPath: win.projectPath,
      projectName: win.projectName,
      activeChatTitle: detectedChatTitle,
      uiElements,
    });
    const contentChanged = prevHash !== analyzed.contentHash;
    if (contentChanged) {
      this.lastHashByWin.set(win.id, analyzed.contentHash);
      this.lastChangedByWin.set(win.id, now);
    }

    const unreadableMessage =
      readError === 'window_on_other_space'
        ? `_Window ${win.id} is on another macOS Space and could not be read via Accessibility without switching Spaces._`
        : readError
          ? `_Could not match window ${win.id} (${readError})._`
          : '_No readable text output captured yet. Tap Screenshot or View to inspect._';

    const oneLineStatus =
      !rawText.trim() && readError
        ? readError === 'window_on_other_space'
          ? 'On another Space (focus to read)'
          : `Unreadable (${readError.replace(/_/g, ' ')})`
        : analyzed.oneLineStatus;

    const structured: StructuredOutput = {
      windowId: win.id,
      app: win.app,
      title: readWindowTitle || win.title,
      markdown: analyzed.markdown || unreadableMessage,
      rawText: augmentedText,
      cleanText: analyzed.cleanText || undefined,
      conversation: analyzed.conversation,
      source,
      capturedAt: new Date(now).toISOString(),
      status: analyzed.status,
      oneLineStatus,
      chatTitle: analyzed.chatTitle,
      conversationWorkspace: analyzed.conversationWorkspace,
      workspaceMismatch: analyzed.workspaceMismatch,
      workspaceMismatchReason: analyzed.workspaceMismatchReason,
      waitingPrompt: analyzed.waitingPrompt,
      errorSummary: analyzed.errorSummary,
      contentHash: analyzed.contentHash,
    };

    this.outputs.set(win.id, structured);
    this.applyOutputToWindow(win.id, structured, contentChanged);
    return structured;
  }

  private extractActiveChatTitleFromUi(
    agentKind: WindowEntry['agentKind'],
    elements: Array<WorkspaceUiElementHint & { selected?: boolean }>,
    projectName?: string,
  ): string | undefined {
    const projectLower = projectName?.trim().toLowerCase() ?? '';
    const labelOf = (el: WorkspaceUiElementHint) =>
      String(el.title || el.description || el.help || el.value || '')
        .replace(/\s+/g, ' ')
        .trim();

    if (agentKind === 'antigravity') {
      const convBtn = elements.find(
        (e) => e.role === 'AXButton' && /^conversation\s*:/i.test(labelOf(e)),
      );
      if (convBtn) {
        return sanitizeBoundChatTitle(labelOf(convBtn).replace(/^conversation\s*:/i, '').trim());
      }
      const selectedItem = elements.find(
        (e) =>
          e.selected === true &&
          (e.role === 'AXLink' || e.role === 'AXButton' || e.role === 'AXRow' || e.role === 'AXTab') &&
          labelOf(e).length >= 3,
      );
      if (selectedItem) {
        const clean = sanitizeBoundChatTitle(labelOf(selectedItem).replace(/^conversation\s*:/i, '').trim());
        if (clean && clean.toLowerCase() !== projectLower) return clean;
      }
      return undefined;
    }

    if (agentKind === 'vscode') {
      const activeTab = elements.find(
        (e) =>
          (e.role === 'AXTab' || e.role === 'AXRadioButton') &&
          (e.selected === true || e.value === '1' || /\bactive\b/i.test(String(e.description ?? ''))) &&
          labelOf(e).length >= 3,
      );
      if (activeTab) {
        const clean = sanitizeBoundChatTitle(
          labelOf(activeTab).replace(/(?:,\s*(?:tab|active|selected|preview|modified|dirty|pinned|editors?))+$/i, '').trim(),
        );
        if (clean && !/\.[a-z0-9]{1,6}$/i.test(clean) && clean.toLowerCase() !== projectLower) {
          return clean;
        }
      }
      return undefined;
    }

    if (agentKind === 'conductor') {
      const selected = elements.find(
        (e) =>
          e.selected === true &&
          (e.role === 'AXButton' || e.role === 'AXRow' || e.role === 'AXTab') &&
          labelOf(e).length >= 3,
      );
      if (selected) {
        const clean = sanitizeBoundChatTitle(labelOf(selected));
        if (clean && clean.toLowerCase() !== projectLower) return clean;
      }
    }
    return undefined;
  }

  private applyOutputToWindow(windowId: string, output: StructuredOutput, contentChanged = false): void {
    const idx = this.windows.findIndex((w) => w.id === windowId);
    if (idx === -1) return;
    const prevStatus = this.prevStatusByWin.get(windowId) ?? this.windows[idx].status;
    const isMismatch = Boolean(output.workspaceMismatch);
    const updated: WindowEntry = {
      ...this.windows[idx],
      status: isMismatch ? 'idle' : output.status,
      oneLineStatus: output.oneLineStatus,
      activeChatTitle: output.chatTitle,
      workspaceMismatch: output.workspaceMismatch,
      workspaceMismatchReason: output.workspaceMismatchReason,
      conversationWorkspace: output.conversationWorkspace,
      readerSource: output.source,
      lastChangedAt: new Date(this.lastChangedByWin.get(windowId) ?? Date.now()).toISOString(),
      needsAttention: isMismatch ? false : output.status === 'waiting_for_input' || output.status === 'error',
      attentionReason: isMismatch ? undefined : (output.waitingPrompt ?? output.errorSummary),
    };
    this.windows[idx] = updated;
    this.prevStatusByWin.set(windowId, updated.status);

    const outputEvent: WindowOutputEvent = {
      window: updated,
      output,
      contentChanged,
      previousStatus: prevStatus,
    };
    this.emit('output', outputEvent);

    if (!isMismatch && prevStatus !== updated.status) {
      const transition: WindowTransitionEvent = {
        window: updated,
        previousStatus: prevStatus,
        nextStatus: updated.status,
        reason: output.waitingPrompt ?? output.errorSummary ?? output.oneLineStatus,
      };
      this.emit('transition', transition);
    }
  }

  public async refresh(readAgentOutputs = false): Promise<WindowEntry[]> {
    // Coalesce concurrent list-windows calls so rapid focus/refresh callers never receive stale cached data
    if (!this.listInFlight) {
      this.listInFlight = this.refreshWindowList().finally(() => {
        this.listInFlight = null;
      });
    }
    const latest = await this.listInFlight;

    if (readAgentOutputs && !this.isReadingOutputs) {
      this.isReadingOutputs = true;
      try {
        const agentWins = this.windows.filter((w) => w.isAgentApp).slice(0, 6);
        for (const w of agentWins) {
          // Background polls strictly use zero-screenshot text/AX/DOM/terminal reads (no OCR cost)
          await this.readWindowOutput(w.id, { allowOcr: false }).catch(() => undefined);
        }
        this.emit('update', this.windows);
      } finally {
        this.isReadingOutputs = false;
      }
    }

    return latest;
  }

  private async refreshWindowList(): Promise<WindowEntry[]> {
    try {
      const rawJson = await this.runner.runOsScript('list-windows', [], 8000);
      const parsed = (rawJson ? JSON.parse(rawJson) : []) as RawWindowRow[];
      const now = Date.now();
      const seenIds = new Set<string>();

      const nextList: WindowEntry[] = parsed.map((row) => {
        seenIds.add(row.id);
        const cls = classifyAgentApp(row.app, row.title, row.bundleId ?? '');
        const cached = this.outputs.get(row.id);
        const lastChanged = this.lastChangedByWin.get(row.id) ?? now;
        if (!this.lastChangedByWin.has(row.id)) {
          this.lastChangedByWin.set(row.id, now);
        }

        const isMismatch = Boolean(cached?.workspaceMismatch);
        const status: WindowStatus = isMismatch
          ? 'idle'
          : (cached?.status ?? (row.focused && cls.isAgentApp ? 'working' : 'idle'));
        const oneLineStatus = cached?.oneLineStatus ?? (row.focused ? 'Active window' : 'Idle');

        return {
          id: row.id,
          app: row.app,
          bundleId: row.bundleId,
          pid: row.pid,
          title: row.title,
          bounds: { x: row.x, y: row.y, width: row.width, height: row.height },
          focused: row.focused,
          onCurrentSpace: row.onCurrentSpace ?? true,
          minimized: row.minimized ?? false,
          documentPath: row.documentPath || undefined,
          isAgentApp: cls.isAgentApp,
          agentKind: cls.agentKind,
          status,
          oneLineStatus,
          activeChatTitle: cached?.chatTitle,
          workspaceMismatch: cached?.workspaceMismatch,
          workspaceMismatchReason: cached?.workspaceMismatchReason,
          conversationWorkspace: cached?.conversationWorkspace,
          lastChangedAt: new Date(lastChanged).toISOString(),
          readerSource: cached?.source ?? 'none',
          needsAttention: isMismatch ? false : status === 'waiting_for_input' || status === 'error',
          attentionReason: isMismatch ? undefined : (cached?.waitingPrompt ?? cached?.errorSummary),
        };
      });

      const enrichedList = this.contextEnricher
        ? await this.contextEnricher.enrichWindows(nextList).catch(() => nextList)
        : nextList;

      enrichedList.sort((a, b) => {
        if (a.needsAttention !== b.needsAttention) return a.needsAttention ? -1 : 1;
        if (a.isAgentApp !== b.isAgentApp) return a.isAgentApp ? -1 : 1;
        if (a.focused !== b.focused) return a.focused ? -1 : 1;
        return a.app.localeCompare(b.app) || a.id.localeCompare(b.id);
      });

      this.windows = enrichedList;

      if (this.onProjectObserved) {
        for (const w of enrichedList) {
          if (w.projectPath) {
            this.onProjectObserved(w);
          }
        }
      }

      for (const id of this.outputs.keys()) {
        if (!seenIds.has(id)) {
          this.outputs.delete(id);
          this.lastChangedByWin.delete(id);
          this.lastHashByWin.delete(id);
          this.prevStatusByWin.delete(id);
        }
      }

      this.emit('update', this.windows);
      return this.windows;
    } catch {
      return this.windows;
    }
  }
}
