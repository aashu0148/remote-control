import crypto from 'node:crypto';
import type { WindowStatus } from './types.js';

export interface AnalyzedOutput {
  markdown: string;
  status: WindowStatus;
  oneLineStatus: string;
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
): AnalyzedOutput {
  const markdown = normalizeToMarkdown(rawText);
  const contentHash = hashContent(markdown);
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
        status: 'waiting_for_input',
        oneLineStatus: `Waiting: ${promptLine.slice(0, 80)}`,
        waitingPrompt: promptLine.slice(0, 200),
        contentHash,
      };
    }
  }

  // 1b. W4: Stuck detection — agent shows a working/spinner signal on its latest line(s) but hasn't changed for >= stuckAfterSeconds
  if (!changedJustNow && hasWorkingSignal && secondsSinceLastChange >= stuckAfterSeconds) {
    const mins = Math.max(1, Math.round(secondsSinceLastChange / 60));
    return {
      markdown,
      status: 'waiting_for_input',
      oneLineStatus: `Possibly stuck (${mins}m no change): ${lastNonEmptyLine.slice(0, 60)}`,
      waitingPrompt: `Agent appears stuck — no output change for ${mins} minutes while showing "${lastNonEmptyLine.slice(0, 100)}"`,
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
          status: 'error',
          oneLineStatus: `Error: ${errLine.slice(0, 80)}`,
          errorSummary: errLine.slice(0, 200),
          contentHash,
        };
      }
    }
  }

  // 3. Check active working signals (content actively changing or latest line shows spinner/progress)
  if (changedJustNow || secondsSinceLastChange < 10 || hasWorkingSignal) {
    return {
      markdown,
      status: 'working',
      oneLineStatus: lastNonEmptyLine ? `Working — ${lastNonEmptyLine.slice(0, 72)}` : 'Working…',
      contentHash,
    };
  }

  // 4. Otherwise idle
  return {
    markdown,
    status: 'idle',
    oneLineStatus: lastNonEmptyLine ? lastNonEmptyLine.slice(0, 84) : 'Idle',
    contentHash,
  };
}

export function classifyAgentApp(appName: string, title = '', bundleId = ''): {
  isAgentApp: boolean;
  agentKind: 'antigravity' | 'claude' | 'codex' | 'chatgpt' | 'cursor' | 'vscode' | 'terminal' | 'other';
} {
  const hay = `${appName} ${title} ${bundleId}`.toLowerCase();
  if (hay.includes('antigravity')) return { isAgentApp: true, agentKind: 'antigravity' };
  if (hay.includes('claude')) return { isAgentApp: true, agentKind: 'claude' };
  if (hay.includes('codex')) return { isAgentApp: true, agentKind: 'codex' };
  if (hay.includes('chatgpt')) return { isAgentApp: true, agentKind: 'chatgpt' };
  if (hay.includes('cursor')) return { isAgentApp: true, agentKind: 'cursor' };
  if (hay.includes('visual studio code') || hay.includes('code.app') || /\bvscode\b/.test(hay)) {
    return { isAgentApp: true, agentKind: 'vscode' };
  }
  if (/\b(terminal|iterm2?|warp|ghostty|alacritty|kitty|wezterm|gnome-terminal|konsole|xterm|tmux)\b/.test(hay)) {
    return { isAgentApp: true, agentKind: 'terminal' };
  }
  return { isAgentApp: false, agentKind: 'other' };
}
