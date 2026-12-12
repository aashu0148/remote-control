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

const WAITING_PATTERNS: RegExp[] = [
  /\b(approve|deny|allow|proceed|confirm|continue\?|yes\/no|\[y\/n\]|\(y\/n\)|press enter|waiting for (your |user )?input)\b/i,
  /\b(do you want me to|would you like me to|should i|which option|please choose|enter your|permission required)\b/i,
  /^\s*[?❯>]\s+.*\?\s*$/m,
];

const ERROR_PATTERNS: RegExp[] = [
  /(\btraceback \(most recent call last\)|\bunhandledpromiserejection\b|\bfatal error\b|\bsegmentation fault\b|\beacces\b|\benoent\b|\bout of memory\b|\boom\b|\bpanic:|\bsyntaxerror:|\btypeerror:|\breferenceerror:|\bcommand failed with exit code [1-9])/i,
  /^\s*(ERROR|FATAL|FAIL)\b[:\s]/m,
];

const WORKING_PATTERNS: RegExp[] = [
  /\b(thinking|analyzing|running|compiling|building|installing|searching|editing|reading|executing|streaming|generating|testing)\b[^\n]{0,60}(\.{2,3}|…)/i,
  /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/,
];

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

  const tail = markdown.slice(-1500);
  const nonEmptyLines = tail
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('```'));
  const lastNonEmptyLine = nonEmptyLines[nonEmptyLines.length - 1] ?? '';
  const lastTwoLines = nonEmptyLines.slice(-2).join('\n');

  const changedJustNow = Boolean(previousHash && previousHash !== contentHash);
  const hasWorkingSignal = WORKING_PATTERNS.some((p) => p.test(lastTwoLines));

  // 1. Check waiting-for-input first (highest UX priority for user attention)
  for (const pat of WAITING_PATTERNS) {
    const match = tail.match(pat);
    if (match) {
      const promptLine =
        tail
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

  // 1b. W4: Stuck detection — agent shows a working/spinner signal on its latest line(s) but hasn't changed for >= stuckAfterSeconds
  if (!changedJustNow && hasWorkingSignal && secondsSinceLastChange >= stuckAfterSeconds) {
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

  // 2. Check terminal errors when output is settled (so "Running tests...\nTypeError:" reports Error, not Working!)
  if (!changedJustNow && secondsSinceLastChange >= 10) {
    for (const pat of ERROR_PATTERNS) {
      if (pat.test(tail)) {
        const errLine =
          tail
            .split('\n')
            .reverse()
            .find((l) => pat.test(l))
            ?.trim() ?? lastNonEmptyLine;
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

  // 3. Check active working signals (content actively changing or latest line shows spinner/progress)
  if (changedJustNow || secondsSinceLastChange < 10 || hasWorkingSignal) {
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
