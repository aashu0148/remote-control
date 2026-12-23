import crypto from 'node:crypto';
import type { WindowConversation, WindowStatus } from './types.js';
import {
  detectConversationWorkspaceMismatch,
  sanitizeBoundChatTitle,
} from './chat-binding.js';
import {
  parseWindowConversation,
  type ParseConversationContext,
} from './output-conversation.js';

export interface AnalyzedOutput {
  markdown: string;
  cleanText: string;
  conversation?: WindowConversation;
  status: WindowStatus;
  oneLineStatus: string;
  chatTitle?: string;
  conversationWorkspace?: string;
  workspaceMismatch?: boolean;
  workspaceMismatchReason?: string;
  waitingPrompt?: string;
  errorSummary?: string;
  contentHash: string;
}

const MODAL_DIALOG_WAITING_RE = /\[Modal Dialog Open:[^\]]+\]/i;

const EXPLICIT_WAITING_PATTERNS: RegExp[] = [
  /\b(?:waiting for (?:your |user )?input|permission required|press enter(?:\s+to\s+continue)?|continue\?\s*\[?[yn]\/[yn]\]?|\[y\/n\]|\(y\/n\)|yes\/no)\b/i,
  /\b(?:do you want me to|would you like me to|should i\s+(?:proceed|continue|run|apply|commit|push|delete|fix|go ahead)|which option|please choose|please confirm)\b[^.\n]{0,120}\?/i,
  /^\s*(?:approve|deny|allow(?:\s+once|\s+always)?|reject|confirm|proceed)\s*(?:\/|\||or)\s*(?:deny|reject|cancel|allow|approve)\b/im,
  /^\s*[?❯>]\s+.*\?\s*$/m,
];

const ERROR_PATTERNS: RegExp[] = [
  /(\btraceback \(most recent call last\)|\bunhandledpromiserejection\b|\bfatal error\b|\bsegmentation fault\b|\bout of memory\b|\bpanic:|\bsyntaxerror:|\btypeerror:|\breferenceerror:|\bcommand failed with exit code [1-9])/i,
  /^\s*(?:ERROR|FATAL|FAIL)\b[:\s]/m,
];

const FIXED_ERROR_PROSE_RE =
  /\b(?:fixed|resolved|solved|eliminated|repaired|prevented|addressed|handled|caught)\s+(?:the\s+|a\s+|an\s+)?(?:fatal error|syntaxerror|typeerror|referenceerror|eacces|enoent|oom|error|fail|crash|bug)/i;

const WORKING_PATTERNS: RegExp[] = [
  /\b(thinking|analyzing|running|compiling|building|installing|searching|editing|reading|executing|streaming|generating|testing)\b[^\n]{0,60}(\.{2,3}|…)/i,
  /\b(?:agent\s+working|claude\s+is\s+working|esc\s+to\s+interrupt|queue\s+another\s+message|\d+\s+tasks?\s+running)\b/i,
  /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/,
];

const UI_STOP_BUTTON_RE = /\b(?:stop|cancel|abort|interrupt)(?:\s+(?:generating|generation|response|agent|run|task|stream|thinking|request))?\b/i;
const UI_APPROVAL_BUTTON_RE = /^(?:allow(?:\s+once|\s+always|\s+for\s+session)?|approve|accept\s+all|run\s+command|confirm\s+and\s+run|deny|reject)$/i;

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, '\n');
}

function detectUiWorkingSignal(uiElements?: Array<{ role?: string; title?: string; description?: string; help?: string; value?: string; enabled?: boolean }>): boolean {
  if (!uiElements || uiElements.length === 0) return false;
  for (const el of uiElements) {
    if (el.enabled === false) continue;
    const role = String(el.role ?? '');
    if (role === 'AXProgressIndicator' || role === 'AXBusyIndicator') {
      return true;
    }
    if (role === 'AXButton') {
      const label = [el.title, el.description, el.help].filter(Boolean).join(' ').trim();
      if (label && UI_STOP_BUTTON_RE.test(label) && !/\b(?:stop\s+sharing|stop\s+recording|cancel\s+edit|close)\b/i.test(label)) {
        return true;
      }
    }
  }
  return false;
}

function detectUiApprovalPrompt(uiElements?: Array<{ role?: string; title?: string; description?: string; help?: string; value?: string; enabled?: boolean }>): string | undefined {
  if (!uiElements || uiElements.length === 0) return undefined;
  let hasApprove = false;
  let hasDeny = false;
  let approveLabel = '';
  for (const el of uiElements) {
    if (el.enabled === false || el.role !== 'AXButton') continue;
    const label = String(el.title || el.description || '').trim();
    if (!label || !UI_APPROVAL_BUTTON_RE.test(label)) continue;
    if (/^(?:deny|reject)$/i.test(label)) {
      hasDeny = true;
    } else {
      hasApprove = true;
      approveLabel = label;
    }
  }
  if (hasApprove && hasDeny) {
    return `Waiting for approval (${approveLabel} / Deny)`;
  }
  return undefined;
}

function extractTailForStatus(markdown: string, conversation?: WindowConversation): string {
  // Prefer the final non-user message when conversation turns were cleanly parsed so
  // historical prose/errors from earlier turns don't pollute live status detection.
  if (conversation && conversation.messages.length > 0) {
    const lastTurn = conversation.messages[conversation.messages.length - 1];
    if (lastTurn && lastTurn.role !== 'user') {
      const parts = lastTurn.blocks
        .map((b) => {
          if (b.kind === 'markdown') return b.content;
          if (b.kind === 'status') return [b.label, b.detail].filter(Boolean).join(' — ');
          if (b.kind === 'tool') return [b.label, b.summary].filter(Boolean).join(' — ');
          return '';
        })
        .filter(Boolean);
      const joined = parts.join('\n').trim();
      if (joined.length > 0) return joined.slice(-1200);
    }
  }
  return markdown.slice(-1200);
}

/**
 * Normalizes raw extracted output (from AX tree, DOM, terminal buffer, or OCR)
 * into clean Markdown preserving code blocks, lists, headings, and paragraphs.
 */
export function normalizeToMarkdown(rawText: string): string {
  const cleaned = rawText
    // Strip ANSI escape codes from terminal buffers
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '')
    // Strip VS Code / Electron Codicon Private Use Area icon glyphs so they don't render as tofu boxes
    .replace(/[\uE000-\uF8FF]+/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (!cleaned) return '';

  // Already contains fenced code blocks or rich markdown headings/lists? Preserve structure cleanly.
  if (/```[\s\S]*```/.test(cleaned) || /^#{1,4}\s+/m.test(cleaned)) {
    return cleaned.replace(/\n{4,}/g, '\n\n\n');
  }

  // Heuristic reconstruction for AX / terminal plain text: detect indented code blocks & bullet lists
  const lines = cleaned.split('\n');
  const out: string[] = [];
  let inCodeBlock = false;
  let codeBuffer: string[] = [];

  const looksLikeCodeLine = (line: string): boolean => {
    if (/^\s{4,}\S/.test(line)) return true;
    if (/^\s*(import |export |const |let |var |function |class |def |async |return |if\s*\(|for\s*\(|public |private |func |struct )/.test(line)) return true;
    if (/^\s*(\$ |❯ |\+\+\+ |--- |@@ )/.test(line)) return true;
    return false;
  };

  const flushCode = () => {
    if (codeBuffer.length > 0) {
      const lang = /^\s*(\$ |❯ )/.test(codeBuffer[0]) ? 'bash' : '';
      out.push('```' + lang);
      out.push(...codeBuffer);
      out.push('```');
      codeBuffer = [];
    }
    inCodeBlock = false;
  };

  for (const line of lines) {
    if (looksLikeCodeLine(line)) {
      inCodeBlock = true;
      codeBuffer.push(line);
      continue;
    }
    if (inCodeBlock && line.trim() === '') {
      codeBuffer.push('');
      continue;
    }
    if (inCodeBlock) {
      // Remove trailing blank lines inside code block
      while (codeBuffer.length > 0 && codeBuffer[codeBuffer.length - 1].trim() === '') {
        codeBuffer.pop();
      }
      flushCode();
    }
    // Normalize unicode bullets into markdown bullets
    const bulletNorm = line.replace(/^(\s*)[•▪◦●]\s+/, '$1- ');
    out.push(bulletNorm);
  }
  if (inCodeBlock) flushCode();

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function hashContent(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function analyzeAgentOutput(
  rawText: string,
  previousHash?: string,
  secondsSinceLastChange = 999,
  stuckAfterSeconds = 300,
  context?: ParseConversationContext,
): AnalyzedOutput {
  const conversation = context ? parseWindowConversation(rawText, context) : undefined;
  const fallbackMarkdown = normalizeToMarkdown(rawText);
  const cleanText = conversation?.cleanText || fallbackMarkdown;
  const markdown = cleanText || fallbackMarkdown;
  const contentHash = hashContent(markdown);
  const wsMismatch = detectConversationWorkspaceMismatch({
    rawText,
    uiElements: context?.uiElements,
    windowProjectPath: context?.projectPath,
    windowProjectName: context?.projectName,
    windowTitle: context?.title,
    conversationWorkspace: conversation?.conversationWorkspace,
  });
  const chatTitle =
    sanitizeBoundChatTitle(context?.activeChatTitle) ??
    sanitizeBoundChatTitle(conversation?.chatTitle);
  const chatPrefix = chatTitle ? `[${chatTitle}] ` : '';
  const chatMeta = {
    ...(chatTitle ? { chatTitle } : {}),
    ...(wsMismatch.conversationWorkspace ? { conversationWorkspace: wsMismatch.conversationWorkspace } : {}),
    ...(wsMismatch.mismatch
      ? {
          workspaceMismatch: true,
          workspaceMismatchReason: wsMismatch.reason,
        }
      : {}),
  };

  // Cross-workspace guard: NEVER attribute a conversation from a different workspace
  // as working/waiting/error status on this window!
  if (wsMismatch.mismatch) {
    const wsLabel = wsMismatch.conversationWorkspace || 'different workspace';
    return {
      markdown,
      cleanText,
      conversation,
      status: 'idle',
      oneLineStatus: `Workspace mismatch${chatTitle ? ` [${chatTitle}]` : ''} — conversation is in ${wsLabel}`,
      ...chatMeta,
      contentHash,
    };
  }

  if (!markdown.trim() && context?.source === 'none') {
    return {
      markdown,
      cleanText,
      conversation,
      status: 'unknown',
      oneLineStatus: chatTitle ? `[${chatTitle}] Unreadable` : 'Unreadable',
      ...chatMeta,
      contentHash,
    };
  }

  const rawTail = extractTailForStatus(markdown, conversation);
  const proseTail = stripFencedCodeBlocks(rawTail);
  const nonEmptyLines = rawTail
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('```'));
  const lastNonEmptyLine = nonEmptyLines[nonEmptyLines.length - 1] ?? '';
  const lastTwoLines = nonEmptyLines.slice(-2).join('\n');
  const lastFourLines = nonEmptyLines.slice(-4).join('\n');

  const changedJustNow = Boolean(previousHash && previousHash !== contentHash);
  const hasUiWorkingSignal = detectUiWorkingSignal(context?.uiElements);
  const uiApprovalPrompt = detectUiApprovalPrompt(context?.uiElements);
  const hasWorkingSignal = WORKING_PATTERNS.some((p) => p.test(lastTwoLines));
  const hasModalDialog = MODAL_DIALOG_WAITING_RE.test(markdown.slice(-600));

  // 1a. Explicit modal dialog or live Approve/Deny UI buttons take top priority
  if (hasModalDialog || uiApprovalPrompt) {
    const modalLine =
      markdown
        .slice(-600)
        .split('\n')
        .reverse()
        .find((l) => MODAL_DIALOG_WAITING_RE.test(l))
        ?.trim() ?? uiApprovalPrompt ?? lastNonEmptyLine;
    return {
      markdown,
      cleanText,
      conversation,
      status: 'waiting_for_input',
      oneLineStatus: `Waiting${chatTitle ? ` [${chatTitle}]` : ''}: ${modalLine.slice(0, 80)}`,
      waitingPrompt: modalLine.slice(0, 200),
      ...chatMeta,
      contentHash,
    };
  }

  // 1b. W4: Stuck detection — agent shows a working/spinner signal but hasn't changed for >= stuckAfterSeconds
  if (!changedJustNow && (hasWorkingSignal || hasUiWorkingSignal) && previousHash && secondsSinceLastChange >= stuckAfterSeconds) {
    const mins = Math.max(1, Math.round(secondsSinceLastChange / 60));
    return {
      markdown,
      cleanText,
      conversation,
      status: 'waiting_for_input',
      oneLineStatus: `Possibly stuck (${mins}m no change)${chatTitle ? ` [${chatTitle}]` : ''}: ${lastNonEmptyLine.slice(0, 60)}`,
      waitingPrompt: `Agent appears stuck — no output change for ${mins} minutes while showing "${lastNonEmptyLine.slice(0, 100)}"`,
      ...chatMeta,
      contentHash,
    };
  }

  // 1c. Live UI working signal (Stop/Cancel button or AXProgressIndicator) beats noisy prose regexes
  if (hasUiWorkingSignal) {
    return {
      markdown,
      cleanText,
      conversation,
      status: 'working',
      oneLineStatus: lastNonEmptyLine
        ? `Working${chatTitle ? ` [${chatTitle}]` : ''} — ${lastNonEmptyLine.slice(0, 72)}`
        : chatTitle
          ? `Working [${chatTitle}]…`
          : 'Working…',
      ...chatMeta,
      contentHash,
    };
  }

  // 1d. Check explicit waiting-for-input prompts in the final turn prose (excluding fenced code blocks)
  const waitingScope = proseTail.slice(-800);
  for (const pat of EXPLICIT_WAITING_PATTERNS) {
    if (pat.test(waitingScope)) {
      const promptLine =
        waitingScope
          .split('\n')
          .reverse()
          .find((l) => pat.test(l))
          ?.trim() ?? lastNonEmptyLine;
      return {
        markdown,
        cleanText,
        conversation,
        status: 'waiting_for_input',
        oneLineStatus: `Waiting${chatTitle ? ` [${chatTitle}]` : ''}: ${promptLine.slice(0, 80)}`,
        waitingPrompt: promptLine.slice(0, 200),
        ...chatMeta,
        contentHash,
      };
    }
  }

  // 2. Check terminal errors when output is settled (so "Running tests...\nTypeError:" reports Error, not Working!)
  const isSettled = !changedJustNow && (!previousHash || secondsSinceLastChange >= 10);
  if (isSettled) {
    const errorLines = proseTail.split('\n');
    for (const pat of ERROR_PATTERNS) {
      const errLine = [...errorLines]
        .reverse()
        .find((l) => pat.test(l) && !FIXED_ERROR_PROSE_RE.test(l))
        ?.trim();
      if (errLine) {
        return {
          markdown,
          cleanText,
          conversation,
          status: 'error',
          oneLineStatus: `Error${chatTitle ? ` [${chatTitle}]` : ''}: ${errLine.slice(0, 80)}`,
          errorSummary: errLine.slice(0, 200),
          ...chatMeta,
          contentHash,
        };
      }
    }
  }

  // 3. Check active working signals (genuine hash change, active recent change after a prior hash, or live working line)
  const recentlyChangedAfterBaseline = Boolean(previousHash) && secondsSinceLastChange < 10;
  if (changedJustNow || recentlyChangedAfterBaseline || hasWorkingSignal || WORKING_PATTERNS.some((p) => p.test(lastFourLines))) {
    return {
      markdown,
      cleanText,
      conversation,
      status: 'working',
      oneLineStatus: lastNonEmptyLine
        ? `Working${chatTitle ? ` [${chatTitle}]` : ''} — ${lastNonEmptyLine.slice(0, 72)}`
        : chatTitle
          ? `Working [${chatTitle}]…`
          : 'Working…',
      ...chatMeta,
      contentHash,
    };
  }

  // 4. Otherwise idle
  return {
    markdown,
    cleanText,
    conversation,
    status: 'idle',
    oneLineStatus: lastNonEmptyLine ? `${chatPrefix}${lastNonEmptyLine.slice(0, 84)}` : chatTitle ? `[${chatTitle}] Idle` : 'Idle',
    ...chatMeta,
    contentHash,
  };
}

const BROWSER_APPS = new Set([
  'google chrome',
  'chrome',
  'safari',
  'arc',
  'firefox',
  'brave browser',
  'microsoft edge',
  'opera',
  'vivaldi',
  'orion',
  'chromium',
  'dia',
  'zen browser',
  'zen',
]);

const BROWSER_BUNDLE_PREFIXES = [
  'com.google.chrome',
  'com.apple.safari',
  'company.thebrowser.',
  'org.mozilla.firefox',
  'com.brave.browser',
  'com.microsoft.edgemac',
  'com.operasoftware.',
  'com.vivaldi.',
  'com.kagi.kagimacos',
];

export type AgentKind =
  | 'antigravity'
  | 'claude'
  | 'codex'
  | 'chatgpt'
  | 'cursor'
  | 'vscode'
  | 'conductor'
  | 'terminal'
  | 'other';

export function isIdeQuickActionKind(kind: AgentKind | string): boolean {
  return (
    kind === 'antigravity' ||
    kind === 'vscode' ||
    kind === 'cursor' ||
    kind === 'conductor' ||
    kind === 'claude' ||
    kind === 'codex'
  );
}

export function classifyAgentApp(appName: string, title = '', bundleId = ''): {
  isAgentApp: boolean;
  agentKind: AgentKind;
} {
  const appLower = appName.trim().toLowerCase();
  const bundleLower = bundleId.trim().toLowerCase();
  const appAndBundle = `${appLower} ${bundleLower}`.trim();

  // 1. Web browsers are NEVER coding IDEs even if a tab title mentions "Claude.ai" or "Cursor"
  if (
    BROWSER_APPS.has(appLower) ||
    BROWSER_BUNDLE_PREFIXES.some((prefix) => bundleLower.startsWith(prefix))
  ) {
    return { isAgentApp: false, agentKind: 'other' };
  }

  // 2. Match dedicated coding IDE / agent apps by app name & bundle ID FIRST
  //    (so VS Code with a "Claude" tab stays 'vscode', not 'claude')
  if (appAndBundle.includes('antigravity')) return { isAgentApp: true, agentKind: 'antigravity' };
  if (appAndBundle.includes('conductor')) return { isAgentApp: true, agentKind: 'conductor' };
  if (appAndBundle.includes('cursor')) return { isAgentApp: true, agentKind: 'cursor' };
  if (
    appLower === 'code' ||
    appLower === 'code - insiders' ||
    appAndBundle.includes('visual studio code') ||
    appAndBundle.includes('com.microsoft.vscode') ||
    appAndBundle.includes('code.app') ||
    /\bvscode\b/.test(appAndBundle) ||
    appAndBundle.includes('windsurf') ||
    appAndBundle.includes('zed')
  ) {
    return { isAgentApp: true, agentKind: 'vscode' };
  }
  if (appAndBundle.includes('claude')) return { isAgentApp: true, agentKind: 'claude' };
  if (appAndBundle.includes('codex')) return { isAgentApp: true, agentKind: 'codex' };
  if (appAndBundle.includes('chatgpt')) return { isAgentApp: true, agentKind: 'chatgpt' };
  if (/\b(terminal|iterm2?|warp|ghostty|alacritty|kitty|wezterm|gnome-terminal|konsole|xterm|tmux)\b/.test(appAndBundle)) {
    return { isAgentApp: true, agentKind: 'terminal' };
  }

  // 3. Fallback title match only for generic Electron/wrapper processes
  const hay = `${appAndBundle} ${title}`.toLowerCase();
  if (hay.includes('antigravity')) return { isAgentApp: true, agentKind: 'antigravity' };
  if (hay.includes('conductor')) return { isAgentApp: true, agentKind: 'conductor' };
  if (hay.includes('cursor')) return { isAgentApp: true, agentKind: 'cursor' };
  if (hay.includes('claude')) return { isAgentApp: true, agentKind: 'claude' };
  if (hay.includes('codex')) return { isAgentApp: true, agentKind: 'codex' };
  if (hay.includes('chatgpt')) return { isAgentApp: true, agentKind: 'chatgpt' };
  if (/\b(terminal|iterm2?|warp|ghostty|alacritty|kitty|wezterm|gnome-terminal|konsole|xterm|tmux)\b/.test(hay)) {
    return { isAgentApp: true, agentKind: 'terminal' };
  }
  return { isAgentApp: false, agentKind: 'other' };
}
