import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {
  analyzeAgentOutput,
  classifyAgentApp,
  type ReaderSource,
  type StructuredOutput,
  type WindowEntry,
  type WindowStatus,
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

  public async resolveWindow(windowId: string): Promise<WindowEntry | undefined> {
    const cached = this.getWindow(windowId);
    if (cached) return cached;
    await this.refresh(false);
    return this.getWindow(windowId);
  }

  public findWindowByApp(appQuery: string): WindowEntry | undefined {
    const q = appQuery.toLowerCase();
    return (
      this.windows.find((w) => w.app.toLowerCase() === q) ??
      this.windows.find((w) => w.app.toLowerCase().includes(q) || w.title.toLowerCase().includes(q))
    );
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

  private async tryReadClaudeTranscript(): Promise<string | null> {
    try {
      const projectsDir = path.join(os.homedir(), '.claude', 'projects');
      const dirs = await fs.readdir(projectsDir, { withFileTypes: true });
      let newestFile: { path: string; mtime: number } | null = null;
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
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
          if (obj.message?.role === 'assistant') {
            const c = obj.message.content;
            if (typeof c === 'string') {
              turns.push(c);
            } else if (Array.isArray(c)) {
              const texts = c
                .filter((b): b is { type: string; text?: string } => typeof b === 'object' && b !== null && 'type' in b && b.type === 'text')
                .map((b) => b.text ?? '')
                .filter(Boolean);
              if (texts.length > 0) turns.push(texts.join('\n'));
            }
          }
        } catch {
          // ignore malformed line
        }
      }
      return turns.length > 0 ? turns.slice(-3).join('\n\n---\n\n') : null;
    } catch {
      return null;
    }
  }

  private async tryReadCodexTranscript(): Promise<string | null> {
    try {
      const sessionsRoot = path.join(os.homedir(), '.codex', 'sessions');
      let newest: { path: string; mtime: number } | null = null;
      const walk = async (dir: string, depth: number) => {
        if (depth > 4) return;
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            await walk(full, depth + 1);
          } else if (e.name.endsWith('.jsonl')) {
            const st = await fs.stat(full).catch(() => null);
            if (st && (!newest || st.mtimeMs > newest.mtime)) {
              newest = { path: full, mtime: st.mtimeMs };
            }
          }
        }
      };
      await walk(sessionsRoot, 0);
      if (!newest || Date.now() - (newest as { path: string; mtime: number }).mtime > 30 * 60 * 1000) return null;
      const raw = await fs.readFile((newest as { path: string; mtime: number }).path, 'utf8');
      const lines = raw.trim().split('\n').slice(-25);
      const turns: string[] = [];
      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as {
            type?: string;
            payload?: { role?: string; content?: Array<{ text?: string }> | string };
            content?: string;
          };
          if (obj.payload?.role === 'assistant') {
            const c = obj.payload.content;
            if (typeof c === 'string') turns.push(c);
            else if (Array.isArray(c)) {
              const t = c.map((x) => x.text ?? '').filter(Boolean).join('\n');
              if (t) turns.push(t);
            }
          } else if (obj.type === 'agent_message' && typeof obj.content === 'string') {
            turns.push(obj.content);
          }
        } catch {
          // ignore malformed line
        }
      }
      return turns.length > 0 ? turns.slice(-3).join('\n\n---\n\n') : null;
    } catch {
      return null;
    }
  }

  /**
   * Real Electron/Chromium CDP DOM text extraction over webSocketDebuggerUrl (W2),
   * reconstructing headings, lists, and fenced code blocks directly from the live DOM.
   */
  public async tryReadElectronDom(appName: string, ports = [9222, 9223, 9229]): Promise<string | null> {
    for (const port of ports) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(400) });
        if (!res.ok) continue;
        const targets = (await res.json()) as Array<{ title?: string; url?: string; webSocketDebuggerUrl?: string; type?: string }>;
        const match =
          targets.find((t) => t.type === 'page' && (t.title ?? '').toLowerCase().includes(appName.toLowerCase())) ??
          targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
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
    let rawText = '';
    let source: ReaderSource = 'none';
    let dialogs: string[] = [];

    // Tier 1: Fast zero-screenshot Terminal buffer or Accessibility API read
    try {
      const out = await this.runner.runOsScript('read-window', [String(win.pid), win.app, win.id, '--no-ocr'], 8000);
      if (out) {
        const parsed = JSON.parse(out) as { source?: ReaderSource; text?: string; dialogs?: string[] };
        rawText = parsed.text ?? '';
        source = parsed.source ?? 'none';
        dialogs = parsed.dialogs ?? [];
      }
    } catch {
      // Continue down hierarchy
    }

    // Tier 2: App DOM (Electron CDP) or Claude/Codex session transcript BEFORE OCR
    if (rawText.trim().length < 20) {
      if (win.agentKind === 'claude') {
        const transcript = await this.tryReadClaudeTranscript();
        if (transcript && transcript.length > rawText.length) {
          rawText = transcript;
          source = 'transcript';
        }
      } else if (win.agentKind === 'codex') {
        const transcript = await this.tryReadCodexTranscript();
        if (transcript && transcript.length > rawText.length) {
          rawText = transcript;
          source = 'transcript';
        }
      }
      if (rawText.trim().length < 20 && (win.agentKind === 'antigravity' || win.agentKind === 'cursor' || win.agentKind === 'vscode' || win.agentKind === 'codex' || win.agentKind === 'chatgpt')) {
        const domText = await this.tryReadElectronDom(win.app);
        if (domText && domText.length > rawText.length) {
          rawText = domText;
          source = 'dom';
        }
      }
    }

    // Tier 3: True last-resort Screenshot OCR fallback (only when explicitly allowed)
    if (allowOcr && rawText.trim().length < 15) {
      try {
        const out = await this.runner.runOsScript('read-window', [String(win.pid), win.app, win.id], 12000);
        if (out) {
          const parsed = JSON.parse(out) as { source?: ReaderSource; text?: string; dialogs?: string[] };
          if ((parsed.text ?? '').trim().length > rawText.trim().length) {
            rawText = parsed.text ?? '';
            source = parsed.source ?? 'ocr';
          }
        }
      } catch {
        // OCR unavailable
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

    const analyzed = analyzeAgentOutput(augmentedText, prevHash, secondsSinceChange);
    if (prevHash !== analyzed.contentHash) {
      this.lastHashByWin.set(win.id, analyzed.contentHash);
      this.lastChangedByWin.set(win.id, now);
    }

    const structured: StructuredOutput = {
      windowId: win.id,
      app: win.app,
      title: win.title,
      markdown: analyzed.markdown || '_No readable text output captured yet. Tap Screenshot or View to inspect._',
      rawText: augmentedText,
      source,
      capturedAt: new Date(now).toISOString(),
      status: analyzed.status,
      oneLineStatus: analyzed.oneLineStatus,
      waitingPrompt: analyzed.waitingPrompt,
      errorSummary: analyzed.errorSummary,
      contentHash: analyzed.contentHash,
    };

    this.outputs.set(win.id, structured);
    this.applyOutputToWindow(win.id, structured);
    return structured;
  }

  private applyOutputToWindow(windowId: string, output: StructuredOutput): void {
    const idx = this.windows.findIndex((w) => w.id === windowId);
    if (idx === -1) return;
    const prevStatus = this.prevStatusByWin.get(windowId) ?? this.windows[idx].status;
    const updated: WindowEntry = {
      ...this.windows[idx],
      status: output.status,
      oneLineStatus: output.oneLineStatus,
      readerSource: output.source,
      lastChangedAt: new Date(this.lastChangedByWin.get(windowId) ?? Date.now()).toISOString(),
      needsAttention: output.status === 'waiting_for_input' || output.status === 'error',
      attentionReason: output.waitingPrompt ?? output.errorSummary,
    };
    this.windows[idx] = updated;
    this.prevStatusByWin.set(windowId, output.status);

    if (prevStatus !== output.status) {
      const transition: WindowTransitionEvent = {
        window: updated,
        previousStatus: prevStatus,
        nextStatus: output.status,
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

        const status: WindowStatus = cached?.status ?? (row.focused && cls.isAgentApp ? 'working' : 'idle');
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
          lastChangedAt: new Date(lastChanged).toISOString(),
          readerSource: cached?.source ?? 'none',
          needsAttention: status === 'waiting_for_input' || status === 'error',
          attentionReason: cached?.waitingPrompt ?? cached?.errorSummary,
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
