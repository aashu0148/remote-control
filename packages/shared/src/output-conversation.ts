import type {
  ConversationBlock,
  ConversationMessage,
  ReaderSource,
  WindowConversation,
} from './types.js';
import {
  DIFFERENT_WORKSPACE_BANNER_RE,
  detectConversationWorkspaceMismatch,
  extractActiveChatTitleFromText,
  sanitizeBoundChatTitle,
  type WorkspaceUiElementHint,
} from './chat-binding.js';
import type { AgentKind } from './output-analyzer.js';

export interface ParseConversationContext {
  app?: string;
  title?: string;
  agentKind?: AgentKind;
  source?: ReaderSource;
  projectPath?: string;
  projectName?: string;
  activeChatTitle?: string;
  uiElements?: WorkspaceUiElementHint[];
}

const CLOCK_TIME_RE = /^\d{1,2}:\d{2}\s*(?:AM|PM)$/i;
const RELATIVE_TIME_RE = /^(?:just\s+now|\d+\s*(?:s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)\s+ago)$/i;
const DURATION_ONLY_RE = /^(?:[-–—]\s*)?(?:\d+h\s*,?\s*)?(?:\d+m\s*,?\s*)?\d+(?:\.\d+)?s(?:\s*·\s*\d{1,2}:\d{2}\s*(?:AM|PM))?$/i;
const CONDUCTOR_TOOLS_SUMMARY_RE = /^(?:Expand\s+)?(\d+\s+tools?(?:,\s*\d+\s+messages?)?)$/i;
const THOUGHT_FOR_RE = /^(?:Thought|Worked)\s+for\s+(.+)$/i;

const TOOL_NAME_RE =
  /^(?:Bash|Read|Edit|MultiEdit|Write|Grep|Glob|LS|WebFetch|WebSearch|Agent|Task|TodoWrite|NotebookEdit|Skill|Shell|Command|Terminal|ApplyPatch|Search|MCP(?:\s+[\w.-]+)?)$/;

const CONDUCTOR_PLAN_BADGE_RE = /^(?:FREE|PRO|PLUS|MAX|TEAM|ENTERPRISE)$/;

const CONDUCTOR_FOOTER_CHROME_RE: RegExp[] = [
  /^(?:Add a follow[- ]?up|What do you want to work on\??|Ask anything|Type a message|Send a message|Message Conductor)/i,
  /^[⌘⌥⇧⌃]$/,
  /^to focus$/i,
  /^\d+\s+background tasks?\s+running\b/i,
  /^Change agent\b/i,
  /^(?:MCP servers|Context usage|Add|Table of contents|Copy message|Copy final message|Show message actions)$/i,
];

const ANTIGRAVITY_CHROME_RE: RegExp[] = [
  /^Restart to Update$/i,
  /^→$/,
  /^Ask anything,\s*@ to mention,\s*\/ for actions$/i,
  /^(?:New Conversation|Automations|Plugins|Running|Idle|Settings|Archive conversation|More options|Open IDE|Hide Seasonal Touches|Message input|Add context|Record voice memo|Start Voice mode)$/i,
  /^Good to see you,\s+.+What's next\??$/i,
  /^(?:Where the agent runs|Select project|Branch|Select model|Agent permissions preset selector),\s*current:/i,
  DIFFERENT_WORKSPACE_BANNER_RE,
];

const VSCODE_CHROME_RE: RegExp[] = [
  /^You['’]ve used \d+% of your (?:weekly|daily|monthly) limit\b/i,
  /^(?:⌘|Ctrl\+)\s*Esc to focus or unfocus\b/i,
  /^·$/,
  /^\d+[mh]$/,
  /^(?:Claude\s+)?(?:Opus|Sonnet|Haiku)\s*\d+(?:\.\d+)?(?:\s*\(.*\))?$/i,
  /^(?:High|Medium|Low|Auto|Fast|Max|Default)$/i,
  /^(?:Ask before edits|Edit automatically|Auto-accept edits|Bypass permissions(?: on)?|Plan mode|Accept edits on|Extended thinking|Auto-compact|Permissions)$/i,
  /^Ln\s+\d+,\s*Col\s+\d+(?:\s*\(.*\))?$/i,
  /^(?:Spaces|Tab Size):\s*\d+$/i,
  /^(?:UTF-8|UTF-16(?:\s*(?:LE|BE))?|ASCII|CRLF|LF)(?:\s+with\s+BOM)?$/i,
  /^(?:Plain Text|TypeScript|TypeScript JSX|JavaScript|JavaScript React|JSON|JSONC|Markdown|Shell Script|Python|Swift|CSS|HTML|YAML|TOML|Rust|Go)$/i,
  /^(?:Prettier|ESLint|Biome|Copilot|GitLens|WakaTime|Live Share|Clangd|Pylance|Ruff|TypeScript Server|Launchpad|Feedback)$/i,
  /^(?:EXPLORER|OPEN EDITORS|OUTLINE|TIMELINE|NPM SCRIPTS|SOURCE CONTROL|CHANGES|STAGED CHANGES|UNTRACKED|COMMITS|BRANCHES|EXTENSIONS|SEARCH|RUN AND DEBUG|DEBUG CONSOLE|PORTS|PROBLEMS|OUTPUT|TERMINAL|TESTING|NO FOLDER OPENED)$/i,
  /^(?:Ask Claude|Ask Codex|Ask Copilot|Ask anything|Message Claude|Message Codex|Type a message|Send a message|Reply to Claude|How can I help(?:\s+you(?:\s+today)?)?|What can I help(?:\s+you\s+with)?|Start a new (?:conversation|session|chat|thread)|No messages yet)(?:\.{0,3}|\?)?$/i,
  /^(?:Open in Agents Window|Toggle Primary Side Bar|Toggle Secondary Side Bar|Toggle Panel|Customize Layout|Views and More Actions|Stage Changes|Publish Branch|Checkout Branch).*$/i,
  /^Message \(⌘Enter to commit\b.*$/i,
];

const URL_ONLY_RE = /^https?:\/\/\S+$/;
const STANDALONE_PUNCT_RE = /^[.,;:!?)\]]+(?:\s|$)/;
const INLINE_CODE_TOKEN_RE =
  /^(?:[a-f0-9]{7,40}|[a-zA-Z0-9_@.-]+\/[a-zA-Z0-9_@./-]+|[a-zA-Z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|html|css|py|gd|glb|png|jpg|webp|sh|swift|yaml|yml|toml|sql|txt|log)|[a-z]+_[a-z0-9_]+|[A-Z][A-Z0-9_]{2,}(?:\s+[A-Z0-9_]+){0,2})$/;

const TERMINAL_PROMPT_RE =
  /^([a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+(?:\s+[^\n$%#❯]{0,60}?|\:[^\n$%#❯]{0,60}?)\s*(?:\|\s*)?[$%#❯])\s*(.*)$/;
const SIMPLE_SHELL_PROMPT_RE = /^(?:(?:~|\/[\w./-]+)\s+)?([$%❯])\s+(.+)$/;

const SHELL_COMMAND_START_RE =
  /^(?:(?:\$|❯)\s+\S|(?:[A-Z_][A-Z0-9_]*=\S+[;\s]+)+(?:\S)|(?:curl|wget|cd|git|npm|npx|pnpm|yarn|node|python3?|bash|sh|zsh|cat|ls|cp|mv|rm|mkdir|chmod|chown|find|grep|rg|sed|awk|tail|head|echo|export|docker|kubectl|swift|xcodebuild|vitest|tsc)\s+)/;

const SHELL_CONTINUATION_RE =
  /(?:<<['"]?EOF['"]?|;\s*(?:sleep|echo|curl|cat|cd|git|npm|python|bash)\b|\|\s*(?:\$|\w)|&&\s*\w|^\s*(?:const|let|var|function|\(function|fetch\(|document\.|window\.|return\b|import\s+|from\s+\S+\s+import|for\s+\w+\s+in\b|if\s*\(|EOF\b|\}\)|\}\);|\}\.catch))/;

function stripAnsiAndIcons(raw: string): string {
  return raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/[\uE000-\uF8FF]+/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

function defaultSpeaker(ctx: ParseConversationContext): string {
  switch (ctx.agentKind) {
    case 'conductor':
      return 'Conductor';
    case 'antigravity':
      return 'Antigravity';
    case 'claude':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'cursor':
      return 'Cursor';
    case 'chatgpt':
      return 'ChatGPT';
    case 'vscode':
      return 'Claude';
    case 'terminal':
      return 'Terminal';
    default:
      return ctx.app?.trim() || 'Agent';
  }
}

function shortCodeLabel(code: string, language?: string, preferredLabel?: string): string {
  if (preferredLabel?.trim()) {
    return preferredLabel.trim().slice(0, 72);
  }
  const lines = code
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const first = lines[0] ?? '';

  if (language === 'bash' || language === 'sh' || language === 'zsh' || language === 'shell' || /^\s*[$❯]\s+/.test(first)) {
    const cmds = lines
      .filter((l) => /^\s*[$❯]\s+/.test(l))
      .map((l) => l.replace(/^\s*[$❯]\s+/, '').trim());
    if (cmds.length > 1) {
      const names = cmds
        .map((c) => c.split(/\s+/).slice(0, 2).join(' '))
        .slice(0, 2)
        .join(', ');
      return `Shell · ${names}${cmds.length > 2 ? ` (+${cmds.length - 2})` : ''}`.slice(0, 68);
    }
    const cleanFirst = first.replace(/^\s*[$❯]\s+/, '').trim();
    if (cleanFirst) {
      const compact = cleanFirst.length > 48 ? `${cleanFirst.slice(0, 47)}…` : cleanFirst;
      return `Shell · ${compact}`;
    }
    return `Shell command (${lines.length} ${lines.length === 1 ? 'line' : 'lines'})`;
  }

  const langTag = language ? ` · ${language}` : '';
  return `Code${langTag}`;
}

function normalizeInlineToken(token: string): string {
  const t = token.trim();
  if (!t) return t;
  if (URL_ONLY_RE.test(t)) return t;
  if (INLINE_CODE_TOKEN_RE.test(t) && !t.includes('`')) {
    return `\`${t}\``;
  }
  return t;
}

/**
 * Reconstructs HTML tables that macOS AX dumped twice (row-major then column-major,
 * optionally followed by a duplicate header row) into a real GFM Markdown table.
 */
function reconstructAxTables(lines: string[]): string[] {
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    let matchedTable = false;

    // Candidate table start: short non-empty header cells (C in 2..8, R in 2..20)
    if (lines[i].trim().length > 0 && lines[i].trim().length <= 40) {
      outer: for (let cols = 2; cols <= 8; cols++) {
        for (let rows = 2; rows <= 20; rows++) {
          const n = rows * cols;
          if (i + 2 * n > lines.length) continue;

          // Quick check: column-major starts with [0,0], then [1,0], then [2,0]...
          if (lines[i + n] !== lines[i]) continue;
          if (lines[i + n + 1] !== lines[i + cols]) continue;

          // Verify full transpose match
          let isTranspose = true;
          for (let r = 0; r < rows && isTranspose; r++) {
            for (let c = 0; c < cols; c++) {
              const rowVal = lines[i + r * cols + c];
              const colVal = lines[i + n + c * rows + r];
              if (rowVal !== colVal || rowVal.length === 0 || rowVal.length > 60) {
                isTranspose = false;
                break;
              }
            }
          }

          if (!isTranspose) continue;

          // Build clean GFM table
          const tableRows: string[] = [];
          const esc = (s: string) => s.replace(/\|/g, '\\|').trim();
          const headerCells = lines.slice(i, i + cols).map(esc);
          tableRows.push(`| ${headerCells.join(' | ')} |`);
          tableRows.push(`| ${headerCells.map(() => '---').join(' | ')} |`);
          for (let r = 1; r < rows; r++) {
            const rowCells = lines.slice(i + r * cols, i + (r + 1) * cols).map(esc);
            tableRows.push(`| ${rowCells.join(' | ')} |`);
          }

          // Emit table as a single sentinel-tagged multiline item so later span rejoining leaves it intact
          out.push(tableRows.join('\n'));

          i += 2 * n;
          // Skip optional duplicate header row right after column-major dump
          if (i + cols <= lines.length) {
            let dupHeader = true;
            for (let c = 0; c < cols; c++) {
              if (lines[i + c] !== lines[i - 2 * n + c]) {
                dupHeader = false;
                break;
              }
            }
            if (dupHeader) i += cols;
          }
          matchedTable = true;
          break outer;
        }
      }
    }

    if (!matchedTable) {
      out.push(lines[i]);
      i += 1;
    }
  }

  return out;
}

/**
 * Rejoins lines that macOS Accessibility split across inline <a>, <code>, and <strong> tags,
 * while keeping real paragraph breaks, headings, lists, code, and timestamps separate.
 */
function rejoinAxInlineSpans(lines: string[]): string[] {
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();

    // Preserve explicit blank lines or already-reconstructed markdown tables
    if (!trimmed || raw.startsWith('| ')) {
      out.push(raw);
      continue;
    }

    // Never merge headings, timestamps, tool markers, shell/code lines, or EOF into previous line
    if (
      /^#{1,4}\s+/.test(trimmed) ||
      CLOCK_TIME_RE.test(trimmed) ||
      RELATIVE_TIME_RE.test(trimmed) ||
      DURATION_ONLY_RE.test(trimmed) ||
      CONDUCTOR_TOOLS_SUMMARY_RE.test(trimmed) ||
      THOUGHT_FOR_RE.test(trimmed) ||
      /^[-*•]\s+/.test(trimmed) ||
      /^\d+\.\s+/.test(trimmed) ||
      /^[$❯]\s+/.test(trimmed) ||
      trimmed === 'EOF' ||
      trimmed.startsWith('```') ||
      SHELL_COMMAND_START_RE.test(trimmed)
    ) {
      out.push(trimmed);
      continue;
    }

    const prev = out.length > 0 ? out[out.length - 1] : '';
    const prevTrim = prev.trim();
    const canAttachToPrev =
      Boolean(prevTrim) &&
      !prevTrim.startsWith('| ') &&
      !prevTrim.startsWith('```') &&
      !/^#{1,4}\s+/.test(prevTrim) &&
      !CLOCK_TIME_RE.test(prevTrim) &&
      !RELATIVE_TIME_RE.test(prevTrim) &&
      !DURATION_ONLY_RE.test(prevTrim) &&
      !CONDUCTOR_TOOLS_SUMMARY_RE.test(prevTrim) &&
      !THOUGHT_FOR_RE.test(prevTrim) &&
      !SHELL_COMMAND_START_RE.test(prevTrim) &&
      !SHELL_CONTINUATION_RE.test(prevTrim);

    // 1. Standalone punctuation or punctuation-led continuation (".", ",", "). Nothing...", ": deleted...")
    if (canAttachToPrev && STANDALONE_PUNCT_RE.test(trimmed)) {
      if (/^[:;]\s+/.test(trimmed) && INLINE_CODE_TOKEN_RE.test(prevTrim)) {
        out[out.length - 1] = `**\`${prevTrim}\`**${trimmed}`;
      } else {
        out[out.length - 1] = `${prevTrim}${trimmed}`;
      }
      continue;
    }

    // 2. Standalone URL that continues an incomplete sentence ("The app is still running at" + "http://...")
    if (
      canAttachToPrev &&
      URL_ONLY_RE.test(trimmed) &&
      !/[.!?]$/.test(prevTrim)
    ) {
      out[out.length - 1] = `${prevTrim} ${trimmed}`;
      continue;
    }

    // 3. Continuation right after a URL ("Thanks. I checked https://..." + "at 390px myself.")
    if (
      canAttachToPrev &&
      /https?:\/\/\S+$/.test(prevTrim) &&
      /^[a-z(\[]/.test(trimmed)
    ) {
      out[out.length - 1] = `${prevTrim} ${trimmed}`;
      continue;
    }

    // 4. Bold lead-in label on its own line ("Learn:" + "the balance sheet...", "Stone well:" + "removed...")
    if (
      canAttachToPrev &&
      /^[A-Z][^.!?\n]{1,42}:$/.test(prevTrim) &&
      !prevTrim.startsWith('**') &&
      !/^(?:Pending items|Not done yet|What changed in each file|Agenda left today|Next steps|Summary):$/i.test(prevTrim)
    ) {
      out[out.length - 1] = `**${prevTrim}** ${trimmed}`;
      continue;
    }

    // Special case: "Agenda left today:" + single-line value -> bold inline lead-in
    if (
      canAttachToPrev &&
      /^(?:Agenda left today|Local copy|How it closes to zero|Room shots|Gate|Screenshots):$/i.test(prevTrim) &&
      !prevTrim.startsWith('**')
    ) {
      out[out.length - 1] = `**${prevTrim}** ${trimmed}`;
      continue;
    }

    // 5. Parenthetical continuation right after a short bold title ("LOW-tier draw counts" + "(budget 80 draws...):")
    if (
      canAttachToPrev &&
      /^\([^)]+\):?$/.test(trimmed) &&
      prevTrim.length <= 48 &&
      /^[A-Z]/.test(prevTrim) &&
      !/^[$❯]\s+/.test(prevTrim) &&
      !/[.!?]$/.test(prevTrim)
    ) {
      out[out.length - 1] = `**${prevTrim}** ${trimmed}`;
      continue;
    }

    // 6. Inline code / identifier / filename token between incomplete sentence parts
    if (
      canAttachToPrev &&
      INLINE_CODE_TOKEN_RE.test(trimmed) &&
      !/[.!?]$/.test(prevTrim) &&
      !prevTrim.endsWith(':')
    ) {
      const joiner = prevTrim.endsWith('(') || prevTrim.endsWith('[') ? '' : ' ';
      out[out.length - 1] = `${prevTrim}${joiner}${normalizeInlineToken(trimmed)}`;
      continue;
    }

    // 7. Lowercase continuation right after an inline code span ("The 8 files are committed as `4ab01767`" + "and nothing was pushed.")
    if (
      canAttachToPrev &&
      /`[^`]+`$/.test(prevTrim) &&
      /^[a-z]/.test(trimmed)
    ) {
      out[out.length - 1] = `${prevTrim} ${trimmed}`;
      continue;
    }

    // 8. Sentence fragment left open after "(" or comma or dangling preposition
    if (
      canAttachToPrev &&
      (/[(,]$/.test(prevTrim) || /\b(?:as|is|at|in|of|to|for|with|from|and|or|changed)$/i.test(prevTrim)) &&
      /^(?:[a-z(]|`)/.test(trimmed)
    ) {
      const joiner = prevTrim.endsWith('(') ? '' : ' ';
      out[out.length - 1] = `${prevTrim}${joiner}${trimmed}`;
      continue;
    }

    out.push(trimmed);
  }

  return out;
}

/**
 * Splits a block of text lines into structured ConversationBlocks:
 * - Markdown prose (paragraphs separated by blank lines so markdown renders cleanly)
 * - Collapsed code/shell blocks
 * - Collapsed tool summaries
 * - Subtle status lines (e.g. "Thought for 2s")
 */
function parseProseAndCodeBlocks(
  lines: string[],
  options: { preserveBlankLines?: boolean } = {},
): ConversationBlock[] {
  const blocks: ConversationBlock[] = [];
  let mdLines: string[] = [];

  const flushMarkdown = () => {
    const cleaned = mdLines
      .map((l) => l.trimEnd())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    mdLines = [];
    if (!cleaned) return;

    // Ensure separate single-line AX paragraphs become real Markdown paragraphs unless they are list/table/heading continuations
    if (options.preserveBlankLines) {
      blocks.push({ kind: 'markdown', content: cleaned });
      return;
    }

    const parts = cleaned.split('\n');
    const formatted: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const cur = parts[i];
      const curTrim = cur.trim();
      if (!curTrim) {
        if (formatted.length > 0 && formatted[formatted.length - 1] !== '') {
          formatted.push('');
        }
        continue;
      }
      const isTableRow = curTrim.startsWith('| ');
      const isList = /^(?:[-*•]|\d+\.)\s+/.test(curTrim);
      const isHeading = /^#{1,4}\s+/.test(curTrim);
      const prev = formatted.length > 0 ? formatted[formatted.length - 1] : '';
      const prevIsTable = prev.trim().startsWith('| ');
      const prevIsList = /^(?:[-*•]|\d+\.)\s+/.test(prev.trim());

      const normCur = cur.replace(/^(\s*)[•▪◦●]\s+/, '$1- ');

      if (
        formatted.length > 0 &&
        prev !== '' &&
        !(isTableRow && prevIsTable) &&
        !(isList && prevIsList)
      ) {
        // Put a blank line between distinct paragraphs, around tables, and before headings
        if (isHeading || isTableRow || prevIsTable || !isList || !prevIsList) {
          formatted.push('');
        }
      }
      formatted.push(normCur);
    }

    const finalMd = formatted.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (finalMd) {
      blocks.push({ kind: 'markdown', content: finalMd });
    }
  };

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();

    // 1. Existing fenced code block ```lang ... ```
    const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      flushMarkdown();
      const lang = fenceMatch[1] || undefined;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trim().startsWith('```')) i += 1;
      const code = codeLines.join('\n').replace(/^\n+|\n+$/g, '');
      if (code) {
        blocks.push({
          kind: 'code',
          label: shortCodeLabel(code, lang),
          language: lang,
          code,
          lineCount: code.split('\n').length,
          defaultCollapsed: true,
        });
      }
      continue;
    }

    // 2. Conductor collapsed tools summary ("12 tools, 2 messages")
    const toolsSummary = trimmed.match(CONDUCTOR_TOOLS_SUMMARY_RE);
    if (toolsSummary) {
      flushMarkdown();
      blocks.push({
        kind: 'tool',
        toolName: 'Tools',
        label: toolsSummary[1],
        defaultCollapsed: true,
      });
      i += 1;
      continue;
    }

    // 3. Thought/Worked status line
    const thoughtMatch = trimmed.match(THOUGHT_FOR_RE);
    if (thoughtMatch) {
      // Skip zero-second noise when other content exists
      if (/^0s$/i.test(thoughtMatch[1].trim()) && lines.length > 2) {
        i += 1;
        continue;
      }
      flushMarkdown();
      const prevBlock = blocks[blocks.length - 1];
      if (prevBlock?.kind === 'status' && /^Thought/i.test(prevBlock.label)) {
        blocks[blocks.length - 1] = {
          kind: 'status',
          label: trimmed,
        };
      } else {
        blocks.push({ kind: 'status', label: trimmed });
      }
      i += 1;
      continue;
    }

    // 4. Raw shell command / code run inside prose (e.g. "$ git log ...", "C=~/coding/...; curl ...")
    const looksLikeShellStart =
      SHELL_COMMAND_START_RE.test(trimmed) &&
      // Avoid misclassifying regular English sentences like "curl is installed"
      (trimmed.startsWith('$ ') ||
        trimmed.startsWith('❯ ') ||
        /[;|&$<>/'"]/.test(trimmed) ||
        /\s--?[a-zA-Z]/.test(trimmed) ||
        trimmed.includes('='));

    if (looksLikeShellStart) {
      // If the immediately preceding markdown line looks like a short tool description
      // (e.g. "Load the file into the site's upload input"), promote it to the shell block label!
      let preferredLabel: string | undefined;
      if (mdLines.length > 0) {
        const lastMd = mdLines[mdLines.length - 1].trim();
        if (
          lastMd.length >= 6 &&
          lastMd.length <= 84 &&
          !/[.!?]$/.test(lastMd) &&
          !/^#{1,4}\s+/.test(lastMd) &&
          !/^[-*]\s+/.test(lastMd) &&
          !lastMd.endsWith(':')
        ) {
          preferredLabel = lastMd;
          mdLines.pop();
        }
      }
      flushMarkdown();

      const cmdLines: string[] = [trimmed];
      const startedWithDollar = /^[$❯]\s+/.test(trimmed);
      i += 1;

      while (i < lines.length) {
        const nextTrim = lines[i].trim();
        if (!nextTrim) break;
        if (
          CLOCK_TIME_RE.test(nextTrim) ||
          RELATIVE_TIME_RE.test(nextTrim) ||
          DURATION_ONLY_RE.test(nextTrim) ||
          CONDUCTOR_TOOLS_SUMMARY_RE.test(nextTrim) ||
          THOUGHT_FOR_RE.test(nextTrim) ||
          /^#{1,4}\s+/.test(nextTrim)
        ) {
          break;
        }
        // If command started with "$ ", include its short command output lines and subsequent "$ " commands
        if (startedWithDollar) {
          const isAnotherCmd = /^[$❯]\s+/.test(nextTrim);
          const looksLikeShortCmdOut =
            !isAnotherCmd &&
            nextTrim.length <= 140 &&
            !/^(?:Still |The |It |This |All |Now |Next |Done|Note|Good|Agenda|Can I|Would you)/i.test(nextTrim);
          if (isAnotherCmd || looksLikeShortCmdOut) {
            cmdLines.push(nextTrim);
            i += 1;
            continue;
          }
          break;
        }
        // Multi-line shell script / heredoc continuation
        if (
          SHELL_COMMAND_START_RE.test(nextTrim) ||
          SHELL_CONTINUATION_RE.test(nextTrim) ||
          /^\s{2,}\S/.test(lines[i])
        ) {
          cmdLines.push(nextTrim);
          i += 1;
          continue;
        }
        break;
      }

      // Strip trailing duration accidentally glued to the end of a Conductor shell line (e.g. "... - 1m, 34.9s")
      let trailingDuration: string | undefined;
      const lastCmd = cmdLines[cmdLines.length - 1];
      const gluedDur = lastCmd.match(/\s+-\s+(\d+[ms](?:,\s*[\d.]+s)?)$/);
      if (gluedDur) {
        trailingDuration = gluedDur[1];
        cmdLines[cmdLines.length - 1] = lastCmd.slice(0, gluedDur.index).trimEnd();
      }

      const code = cmdLines.join('\n').trim();
      if (code) {
        blocks.push({
          kind: 'code',
          label: preferredLabel
            ? `Shell · ${preferredLabel}`
            : shortCodeLabel(code, 'bash'),
          language: 'bash',
          code,
          lineCount: code.split('\n').length,
          defaultCollapsed: true,
        });
      }
      if (trailingDuration) {
        blocks.push({
          kind: 'status',
          label: `Ran for ${trailingDuration}`,
          duration: trailingDuration,
        });
      }
      continue;
    }

    // 5. Indented code block (>= 4 spaces or obvious code statements for 2+ consecutive lines)
    const looksLikeIndentedOrCode =
      /^\s{4,}\S/.test(raw) ||
      /^\s*(?:import |export |const |let |var |function |class |def |async |return |public |private |func |struct )/.test(raw);
    if (looksLikeIndentedOrCode) {
      const codeLines: string[] = [raw];
      let j = i + 1;
      while (j < lines.length) {
        const l = lines[j];
        if (
          l.trim() === '' ||
          /^\s{2,}\S/.test(l) ||
          /^\s*(?:import |export |const |let |var |function |class |def |async |return |if\s*\(|for\s*\(|public |private |func |struct |[{}[\]();])/.test(l)
        ) {
          codeLines.push(l);
          j += 1;
        } else {
          break;
        }
      }
      while (codeLines.length > 0 && codeLines[codeLines.length - 1].trim() === '') {
        codeLines.pop();
      }
      if (codeLines.length >= 2 || /^\s{4,}\S/.test(raw)) {
        flushMarkdown();
        const code = codeLines.join('\n');
        blocks.push({
          kind: 'code',
          label: shortCodeLabel(code),
          code,
          lineCount: codeLines.length,
          defaultCollapsed: true,
        });
        i = j;
        continue;
      }
    }

    mdLines.push(raw);
    i += 1;
  }

  flushMarkdown();
  return blocks;
}

/**
 * Strips Conductor's left sidebar (Mac name, workspace/PR list, FREE/PRO badge, active tab title repeat)
 * and bottom composer chrome ("Add a follow up", "What do you want to work on?", "⌘ L to focus").
 */
function parseConductorConversation(
  lines: string[],
  ctx: ParseConversationContext,
): WindowConversation {
  let startIdx = 0;
  let chatTitle: string | undefined;
  let stripped = 0;

  // 1. Strip left sidebar up to plan badge ("FREE", "PRO", "TEAM", etc.)
  const badgeIdx = lines.findIndex((l, idx) => idx < 70 && CONDUCTOR_PLAN_BADGE_RE.test(l.trim()));
  if (badgeIdx !== -1) {
    const sidebarTitles = new Set(
      lines
        .slice(0, badgeIdx)
        .map((l) => l.trim().toLowerCase())
        .filter(Boolean),
    );
    startIdx = badgeIdx + 1;
    stripped += badgeIdx + 1;

    // Immediately after plan badge is usually the active tab title (repeated from sidebar list)
    if (startIdx < lines.length && sidebarTitles.has(lines[startIdx].trim().toLowerCase())) {
      chatTitle = lines[startIdx].trim();
      startIdx += 1;
      stripped += 1;
    }
  } else if (lines.length > 3 && /^.+'s Mac$/i.test(lines[0].trim())) {
    // Fallback when plan badge scrolled off: find first repeated workspace title in first 40 lines
    const seen = new Set<string>();
    for (let i = 1; i < Math.min(45, lines.length); i++) {
      const norm = lines[i].trim().toLowerCase();
      if (!norm) continue;
      if (seen.has(norm)) {
        chatTitle = lines[i].trim();
        startIdx = i + 1;
        stripped += i + 1;
        break;
      }
      seen.add(norm);
    }
    if (startIdx === 0) {
      startIdx = 1;
      stripped += 1;
    }
  }

  // 2. Strip bottom composer / shortcut chrome
  let endIdx = lines.length;
  while (endIdx > startIdx) {
    const t = lines[endIdx - 1].trim();
    if (!t) {
      endIdx -= 1;
      continue;
    }
    if (CONDUCTOR_FOOTER_CHROME_RE.some((re) => re.test(t))) {
      endIdx -= 1;
      stripped += 1;
      continue;
    }
    // Single shortcut letter like "L" immediately preceded by "⌘"
    if (
      /^[A-Z]$/.test(t) &&
      endIdx - 2 >= startIdx &&
      /^[⌘⌥⇧⌃]$/.test(lines[endIdx - 2].trim())
    ) {
      endIdx -= 2;
      stripped += 2;
      continue;
    }
    break;
  }

  const bodyRaw = lines.slice(startIdx, endIdx).filter((l) => l.trim().length > 0);
  const body = rejoinAxInlineSpans(bodyRaw);

  // 3. Segment turns by Conductor's clock timestamps ("10:53 AM", "11:38 AM")
  // In Conductor's AX tree, every user prompt is immediately followed by a standalone HH:MM AM/PM line,
  // and the assistant's reply follows immediately after that timestamp.
  const tsIndices: number[] = [];
  for (let i = 0; i < body.length; i++) {
    if (CLOCK_TIME_RE.test(body[i].trim())) {
      tsIndices.push(i);
    }
  }

  const messages: ConversationMessage[] = [];
  const speaker = defaultSpeaker(ctx);

  if (tsIndices.length === 0) {
    const blocks = parseProseAndCodeBlocks(body);
    if (blocks.length > 0) {
      messages.push({
        id: 'msg-0',
        role: 'assistant',
        speaker,
        blocks,
      });
    }
  } else {
    let msgIdx = 0;
    const pushMsg = (
      role: 'user' | 'assistant',
      msgLines: string[],
      timestamp?: string,
    ) => {
      // Extract trailing standalone duration line (e.g. "1m, 34.9s") into message metadata
      let duration: string | undefined;
      const trimmedLines = [...msgLines];
      while (trimmedLines.length > 0) {
        const last = trimmedLines[trimmedLines.length - 1].trim();
        if (DURATION_ONLY_RE.test(last)) {
          duration = last.replace(/^[-–—]\s*/, '');
          trimmedLines.pop();
        } else {
          break;
        }
      }
      const blocks = parseProseAndCodeBlocks(trimmedLines);
      if (blocks.length === 0 && !duration) return;
      messages.push({
        id: `msg-${msgIdx++}`,
        role,
        speaker: role === 'user' ? 'You' : speaker,
        timestamp,
        duration,
        blocks,
      });
    };

    // First user message: everything before the first timestamp
    const firstTsIdx = tsIndices[0];
    if (firstTsIdx > 0) {
      pushMsg('user', body.slice(0, firstTsIdx), body[firstTsIdx].trim());
    }

    // Between ts[k] and ts[k+1]: assistant reply for turn k, followed by user prompt for turn k+1
    for (let k = 0; k < tsIndices.length; k++) {
      const segStart = tsIndices[k] + 1;
      const isLast = k === tsIndices.length - 1;
      const segEnd = isLast ? body.length : tsIndices[k + 1];
      const seg = body.slice(segStart, segEnd);

      if (isLast) {
        if (seg.length > 0) {
          pushMsg('assistant', seg, body[tsIndices[k]].trim());
        }
      } else {
        const nextTimestamp = body[tsIndices[k + 1]].trim();
        if (seg.length === 1) {
          // Only a user message with no preceding assistant text
          pushMsg('user', seg, nextTimestamp);
        } else if (seg.length > 1) {
          // Split segment: assistant reply first, user prompt right before nextTimestamp.
          // Normally the user prompt is the last rejoined paragraph (1 line), unless the user
          // sent a short list/multi-line prompt right before the timestamp.
          let userStart = seg.length - 1;
          while (userStart > 1) {
            const cur = seg[userStart].trim();
            const prev = seg[userStart - 1].trim();
            // If current line is a numbered/bulleted item and previous is also list or prompt intro ending with ":"
            const curIsList = /^(?:[-*•]|\d+\.)\s+/.test(cur);
            const prevContinuesPrompt =
              curIsList && (/^(?:[-*•]|\d+\.)\s+/.test(prev) || prev.endsWith(':'));
            if (prevContinuesPrompt) {
              userStart -= 1;
            } else {
              break;
            }
          }
          const assistantLines = seg.slice(0, userStart);
          const userLines = seg.slice(userStart);
          if (assistantLines.length > 0) {
            pushMsg('assistant', assistantLines, body[tsIndices[k]].trim());
          }
          if (userLines.length > 0) {
            pushMsg('user', userLines, nextTimestamp);
          }
        }
      }
    }
  }

  return finalizeConversation('chat', messages, stripped, chatTitle);
}

/**
 * Parses Antigravity AX output (strips workspace header, sidebar, composer, deduplicates AX headings,
 * and splits turns on "## You said", "## Agent working", "## Agent said").
 */
function parseAntigravityConversation(
  lines: string[],
  ctx: ParseConversationContext,
): WindowConversation {
  let stripped = 0;
  let startIdx = 0;

  // Locate "## Conversation Log" or first "## You said"
  const logIdx = lines.findIndex((l) => /^##\s*Conversation Log$/i.test(l.trim()));
  if (logIdx !== -1) {
    startIdx = logIdx + 1;
    stripped += logIdx + 1;
    if (startIdx < lines.length && /^Conversation Log$/i.test(lines[startIdx].trim())) {
      startIdx += 1;
      stripped += 1;
    }
  } else {
    const firstTurnIdx = lines.findIndex((l) => /^##\s*(?:You said|Agent said|Agent working)$/i.test(l.trim()));
    if (firstTurnIdx > 0) {
      startIdx = firstTurnIdx;
      stripped += firstTurnIdx;
    }
  }

  // Filter chrome lines & deduplicate AXHeading immediately followed by identical AXStaticText
  const cleaned: string[] = [];
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (t && ANTIGRAVITY_CHROME_RE.some((re) => re.test(t))) {
      stripped += 1;
      continue;
    }
    // Deduplicate "## Foo" followed immediately by "Foo"
    if (
      t &&
      cleaned.length > 0 &&
      /^##\s+(.+)$/.test(cleaned[cleaned.length - 1].trim()) &&
      cleaned[cleaned.length - 1].trim().replace(/^##\s+/, '') === t
    ) {
      stripped += 1;
      continue;
    }
    cleaned.push(line);
  }

  // Segment turns on "## You said", "## Agent working", "## Agent said", "## Assistant", "## Antigravity"
  const speaker = defaultSpeaker(ctx);
  const messages: ConversationMessage[] = [];
  let curRole: 'user' | 'assistant' | null = null;
  let curWorking = false;
  let curLines: string[] = [];
  let msgIdx = 0;

  const flushTurn = () => {
    if (!curRole) return;
    // Trim leading/trailing blanks
    while (curLines.length > 0 && !curLines[0].trim()) curLines.shift();
    while (curLines.length > 0 && !curLines[curLines.length - 1].trim()) curLines.pop();
    if (curLines.length === 0) {
      curRole = null;
      curWorking = false;
      return;
    }

    let timestamp: string | undefined;
    let duration: string | undefined;

    // Extract trailing timestamp / duration lines
    while (curLines.length > 0) {
      const last = curLines[curLines.length - 1].trim();
      if (!timestamp && (RELATIVE_TIME_RE.test(last) || CLOCK_TIME_RE.test(last))) {
        timestamp = last;
        curLines.pop();
      } else if (!duration && DURATION_ONLY_RE.test(last)) {
        duration = last;
        curLines.pop();
      } else {
        break;
      }
    }

    if (curWorking) {
      const detail = curLines.map((l) => l.trim()).filter(Boolean).join(' · ');
      messages.push({
        id: `msg-${msgIdx++}`,
        role: 'assistant',
        speaker,
        timestamp,
        duration,
        blocks: [
          {
            kind: 'status',
            label: 'Agent working',
            detail: detail || undefined,
            duration,
          },
        ],
      });
    } else {
      const blocks = parseProseAndCodeBlocks(curLines, { preserveBlankLines: true });
      if (blocks.length > 0) {
        messages.push({
          id: `msg-${msgIdx++}`,
          role: curRole,
          speaker: curRole === 'user' ? 'You' : speaker,
          timestamp,
          duration,
          blocks,
        });
      }
    }

    curLines = [];
    curRole = null;
    curWorking = false;
  };

  for (const line of cleaned) {
    const t = line.trim();
    if (/^##\s*(?:You said|You|User)$/i.test(t) || /^You said$/i.test(t)) {
      flushTurn();
      curRole = 'user';
      curWorking = false;
      continue;
    }
    if (/^##\s*Agent working$/i.test(t) || /^Agent working$/i.test(t)) {
      flushTurn();
      curRole = 'assistant';
      curWorking = true;
      continue;
    }
    if (/^##\s*(?:Agent said|Assistant|Antigravity|Model)$/i.test(t) || /^Agent said$/i.test(t)) {
      flushTurn();
      curRole = 'assistant';
      curWorking = false;
      continue;
    }
    if (!curRole) {
      if (!t) continue;
      curRole = 'assistant';
    }
    curLines.push(line);
  }
  flushTurn();

  const chatTitle =
    sanitizeBoundChatTitle(ctx.activeChatTitle) ??
    extractActiveChatTitleFromText(lines.join('\n'), {
      app: ctx.app,
      windowTitle: ctx.title,
      projectName: ctx.projectName,
      projectPath: ctx.projectPath,
    });
  return finalizeConversation('chat', messages, stripped, chatTitle);
}

/**
 * Parses VS Code (Claude Code / Codex), Claude Desktop, Codex, Cursor, ChatGPT AX output.
 * Extracts tool calls (Bash / Read / Edit / IN / OUT), reconstructs AX transposed tables,
 * strips VS Code footer/status-bar chrome, and separates user vs assistant messages.
 */
function parseIdeChatConversation(
  lines: string[],
  ctx: ParseConversationContext,
): WindowConversation {
  let stripped = 0;

  // 1. Strip footer & known IDE chrome lines
  const nonChrome: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();
    if (t && VSCODE_CHROME_RE.some((re) => re.test(t))) {
      stripped += 1;
      continue;
    }
    // Deduplicate "## Foo" followed immediately by "Foo"
    if (
      t &&
      nonChrome.length > 0 &&
      /^##\s+(.+)$/.test(nonChrome[nonChrome.length - 1].trim()) &&
      nonChrome[nonChrome.length - 1].trim().replace(/^##\s+/, '') === t
    ) {
      stripped += 1;
      continue;
    }
    nonChrome.push(raw);
  }

  // Trim trailing chrome/blank lines
  while (nonChrome.length > 0 && !nonChrome[nonChrome.length - 1].trim()) {
    nonChrome.pop();
  }

  const speaker = defaultSpeaker(ctx);
  const messages: ConversationMessage[] = [];
  let msgIdx = 0;

  // Walk tokens: user headings ("## You: ..."), tool calls ("Bash" + desc + "IN" + "OUT"),
  // timestamps ("11:31 AM"), "Thought for Ns", and prose/table/code runs.
  type RawTurn = {
    role: 'user' | 'assistant';
    timestamp?: string;
    blocks: ConversationBlock[];
    proseLines: string[];
  };

  let currentTurn: RawTurn | null = null;

  const ensureAssistantTurn = (ts?: string): RawTurn => {
    if (!currentTurn || currentTurn.role !== 'assistant') {
      flushTurn();
      currentTurn = { role: 'assistant', timestamp: ts, blocks: [], proseLines: [] };
    } else if (ts) {
      currentTurn.timestamp = ts;
    }
    return currentTurn;
  };

  const flushProseIntoTurn = (turn: RawTurn) => {
    if (turn.proseLines.length === 0) return;
    const withTables = reconstructAxTables(turn.proseLines);
    const rejoined = rejoinAxInlineSpans(withTables);
    const blocks = parseProseAndCodeBlocks(rejoined);
    turn.blocks.push(...blocks);
    turn.proseLines = [];
  };

  const flushTurn = () => {
    if (!currentTurn) return;
    flushProseIntoTurn(currentTurn);
    if (currentTurn.blocks.length > 0) {
      messages.push({
        id: `msg-${msgIdx++}`,
        role: currentTurn.role,
        speaker: currentTurn.role === 'user' ? 'You' : speaker,
        timestamp: currentTurn.timestamp,
        blocks: currentTurn.blocks,
      });
    }
    currentTurn = null;
  };

  // Detect leading orphaned tool output lines before the very first tool call (from readAX .suffix(160))
  let idx = 0;
  const firstToolIdx = nonChrome.findIndex((l, k) => k < 12 && TOOL_NAME_RE.test(l.trim()));
  if (firstToolIdx > 0 && firstToolIdx <= 10) {
    const prefix = nonChrome.slice(0, firstToolIdx).map((l) => l.trim()).filter(Boolean);
    const looksOrphanedOutput =
      prefix.length > 0 &&
      prefix.every((l) => !/^##\s*You/i.test(l) && !CLOCK_TIME_RE.test(l) && l.length < 140) &&
      prefix.some((l) => /\.(?:jpg|png|webp|ts|js|py|gd|glb|log)\b|^[MAD?]{1,2}\s+|pieces \d+/i.test(l));
    if (looksOrphanedOutput) {
      const turn = ensureAssistantTurn();
      turn.blocks.push({
        kind: 'code',
        label: 'Earlier tool output',
        code: prefix.join('\n'),
        lineCount: prefix.length,
        defaultCollapsed: true,
      });
      idx = firstToolIdx;
    }
  }

  while (idx < nonChrome.length) {
    const raw = nonChrome[idx];
    const t = raw.trim();

    if (!t) {
      if (currentTurn) currentTurn.proseLines.push('');
      idx += 1;
      continue;
    }

    // 1. User message header: "## You: <preview>" or "## User" / "## You said" / "User:"
    const youPreviewMatch = t.match(/^##\s*You:\s*(.+)$/i);
    const userRoleMatch = /^##\s*(?:You|You said|User)$/i.test(t) || /^(?:You said|User):?$/i.test(t);
    if (youPreviewMatch || userRoleMatch) {
      flushTurn();
      let ts: string | undefined;
      idx += 1;

      // Skip optional immediate clock/relative timestamp right after user heading
      if (idx < nonChrome.length && (CLOCK_TIME_RE.test(nonChrome[idx].trim()) || RELATIVE_TIME_RE.test(nonChrome[idx].trim()))) {
        ts = nonChrome[idx].trim();
        idx += 1;
      }

      const userLines: string[] = [];
      // Collect user message lines until assistant boundary (Thought for, Tool, next timestamp, next heading)
      while (idx < nonChrome.length) {
        const nt = nonChrome[idx].trim();
        if (!nt) {
          userLines.push('');
          idx += 1;
          continue;
        }
        if (
          THOUGHT_FOR_RE.test(nt) ||
          TOOL_NAME_RE.test(nt) ||
          CLOCK_TIME_RE.test(nt) ||
          /^##\s*(?:You:|You|User|Assistant|Claude|Codex|Agent)/i.test(nt) ||
          /^(?:Assistant|Claude|Codex):$/i.test(nt)
        ) {
          break;
        }
        userLines.push(nonChrome[idx]);
        idx += 1;
      }

      const finalUserLines =
        userLines.some((l) => l.trim().length > 0)
          ? userLines
          : youPreviewMatch
            ? [youPreviewMatch[1].trim()]
            : [];

      const userTurn: RawTurn = {
        role: 'user',
        timestamp: ts,
        blocks: [],
        proseLines: finalUserLines,
      };
      flushProseIntoTurn(userTurn);
      if (userTurn.blocks.length > 0) {
        messages.push({
          id: `msg-${msgIdx++}`,
          role: 'user',
          speaker: 'You',
          timestamp: ts,
          blocks: userTurn.blocks,
        });
      }
      continue;
    }

    // 2. Explicit assistant role header ("## Assistant", "## Claude", "## Codex", "Codex:")
    if (/^##\s*(?:Assistant|Claude|Codex|Agent said)$/i.test(t) || /^(?:Assistant|Claude|Codex):$/i.test(t)) {
      flushTurn();
      currentTurn = { role: 'assistant', blocks: [], proseLines: [] };
      idx += 1;
      continue;
    }

    // 3. Tool call block: "Bash" / "Read" / "Edit" / ... with optional description + IN + OUT
    if (TOOL_NAME_RE.test(t)) {
      const toolName = t;
      const nextLine = idx + 1 < nonChrome.length ? nonChrome[idx + 1].trim() : '';
      const nextNextLine = idx + 2 < nonChrome.length ? nonChrome[idx + 2].trim() : '';

      // Confirm this is genuinely a tool block (followed by IN, or short desc + IN, or short filename/desc for Read/Edit/Write/Grep/Glob)
      const isReadLikeTool = /^(?:Read|Edit|MultiEdit|Write|Grep|Glob|LS|WebFetch|WebSearch|Agent|Task|TodoWrite|ApplyPatch|Search)$/i.test(toolName);
      const hasInMarker = nextLine === 'IN' || nextNextLine === 'IN';
      const looksLikeToolCall =
        hasInMarker ||
        (isReadLikeTool && nextLine.length > 0 && nextLine.length <= 120 && !CLOCK_TIME_RE.test(nextLine));

      if (looksLikeToolCall) {
        const turn = ensureAssistantTurn();
        flushProseIntoTurn(turn);
        idx += 1;

        let label = '';
        if (idx < nonChrome.length && nonChrome[idx].trim() !== 'IN' && nonChrome[idx].trim() !== 'OUT') {
          label = nonChrome[idx].trim();
          idx += 1;
        }

        let inputLines: string[] = [];
        let outputLines: string[] = [];

        if (idx < nonChrome.length && nonChrome[idx].trim() === 'IN') {
          idx += 1;
          while (idx < nonChrome.length) {
            const nt = nonChrome[idx].trim();
            if (
              nt === 'OUT' ||
              TOOL_NAME_RE.test(nt) ||
              CLOCK_TIME_RE.test(nt) ||
              THOUGHT_FOR_RE.test(nt) ||
              /^##\s*You/i.test(nt)
            ) {
              break;
            }
            inputLines.push(nonChrome[idx]);
            idx += 1;
          }
        }

        if (idx < nonChrome.length && nonChrome[idx].trim() === 'OUT') {
          idx += 1;
          while (idx < nonChrome.length) {
            const nt = nonChrome[idx].trim();
            if (
              TOOL_NAME_RE.test(nt) ||
              CLOCK_TIME_RE.test(nt) ||
              THOUGHT_FOR_RE.test(nt) ||
              /^##\s*You/i.test(nt)
            ) {
              break;
            }
            outputLines.push(nonChrome[idx]);
            idx += 1;
          }
        }

        const inputStr = inputLines.join('\n').trim() || undefined;
        const outputStr = outputLines.join('\n').trim() || undefined;
        const totalLines =
          (inputStr ? inputStr.split('\n').length : 0) +
          (outputStr ? outputStr.split('\n').length : 0);

        turn.blocks.push({
          kind: 'tool',
          toolName,
          label: label || (inputStr ? inputStr.split('\n')[0].slice(0, 64) : toolName),
          input: inputStr,
          output: outputStr,
          summary: totalLines > 0 ? `${totalLines} ${totalLines === 1 ? 'line' : 'lines'}` : undefined,
          defaultCollapsed: true,
        });
        continue;
      }
    }

    // 4. Standalone clock timestamp inside assistant flow
    if (CLOCK_TIME_RE.test(t) || RELATIVE_TIME_RE.test(t)) {
      if (currentTurn && currentTurn.role === 'assistant') {
        flushProseIntoTurn(currentTurn);
        currentTurn.timestamp = t;
      } else {
        ensureAssistantTurn(t);
      }
      idx += 1;
      continue;
    }

    // 5. Thought for Ns
    if (THOUGHT_FOR_RE.test(t)) {
      const m = t.match(THOUGHT_FOR_RE);
      if (m && /^0s$/i.test(m[1].trim())) {
        idx += 1;
        continue;
      }
      const turn = ensureAssistantTurn();
      flushProseIntoTurn(turn);
      const prevBlock = turn.blocks[turn.blocks.length - 1];
      if (prevBlock?.kind === 'status' && /^Thought/i.test(prevBlock.label)) {
        turn.blocks[turn.blocks.length - 1] = { kind: 'status', label: t };
      } else {
        turn.blocks.push({ kind: 'status', label: t });
      }
      idx += 1;
      continue;
    }

    const turn = ensureAssistantTurn();
    turn.proseLines.push(raw);
    idx += 1;
  }

  flushTurn();

  const chatTitle =
    sanitizeBoundChatTitle(ctx.activeChatTitle) ??
    extractActiveChatTitleFromText(lines.join('\n'), {
      app: ctx.app,
      windowTitle: ctx.title,
      projectName: ctx.projectName,
      projectPath: ctx.projectPath,
    });
  return finalizeConversation('chat', messages, stripped, chatTitle);
}

/**
 * Parses macOS Terminal / iTerm2 / tmux buffer output into clean, prompt-grouped
 * collapsible monospace command blocks with zero trailing blank-grid noise.
 */
function parseTerminalConversation(
  lines: string[],
  ctx: ParseConversationContext,
): WindowConversation {
  // Trim leading and trailing blank lines (Terminal 80x24 grid pads empty rows)
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;

  const stripped = start + (lines.length - end);
  const body = lines.slice(start, end);

  if (body.length === 0) {
    return finalizeConversation('terminal', [], stripped, ctx.title);
  }

  const messages: ConversationMessage[] = [];
  let msgIdx = 0;

  let currentPrompt: string | null = null;
  let currentCmd = '';
  let currentOut: string[] = [];
  let leadingLines: string[] = [];

  const flushCommand = () => {
    if (currentPrompt === null) return;
    while (currentOut.length > 0 && !currentOut[currentOut.length - 1].trim()) {
      currentOut.pop();
    }
    const cmdTrim = currentCmd.trim();
    if (!cmdTrim && currentOut.length === 0) {
      // Idle prompt at the bottom of the terminal
      messages.push({
        id: `term-${msgIdx++}`,
        role: 'system',
        speaker: 'Terminal',
        blocks: [
          {
            kind: 'status',
            label: 'Prompt ready',
            detail: currentPrompt.trim(),
          },
        ],
      });
    } else {
      const fullCode = [
        `${currentPrompt.trim()} ${cmdTrim}`.trim(),
        ...currentOut,
      ].join('\n');
      const lineCount = fullCode.split('\n').length;
      messages.push({
        id: `term-${msgIdx++}`,
        role: 'terminal',
        speaker: 'Terminal',
        blocks: [
          {
            kind: 'code',
            label: cmdTrim
              ? `$ ${cmdTrim.length > 52 ? `${cmdTrim.slice(0, 51)}…` : cmdTrim}`
              : 'Terminal output',
            language: 'bash',
            code: fullCode,
            lineCount,
            defaultCollapsed: true,
          },
        ],
      });
    }
    currentPrompt = null;
    currentCmd = '';
    currentOut = [];
  };

  for (const raw of body) {
    const t = raw.trimEnd();
    const promptMatch = t.match(TERMINAL_PROMPT_RE) || t.match(SIMPLE_SHELL_PROMPT_RE);
    if (promptMatch) {
      if (leadingLines.length > 0) {
        const cleanLeading = leadingLines.filter((l) => l.trim().length > 0);
        if (cleanLeading.length > 0) {
          const allBanner = cleanLeading.every((l) => /^(?:Last login:|Restored session:)/i.test(l.trim()));
          if (allBanner) {
            messages.push({
              id: `term-${msgIdx++}`,
              role: 'system',
              speaker: 'Terminal',
              blocks: [{ kind: 'status', label: cleanLeading[cleanLeading.length - 1].trim() }],
            });
          } else {
            const code = cleanLeading.join('\n');
            messages.push({
              id: `term-${msgIdx++}`,
              role: 'terminal',
              speaker: 'Terminal',
              blocks: [
                {
                  kind: 'code',
                  label: 'Terminal output',
                  language: 'bash',
                  code,
                  lineCount: cleanLeading.length,
                  defaultCollapsed: true,
                },
              ],
            });
          }
        }
        leadingLines = [];
      }
      flushCommand();
      currentPrompt = promptMatch[1];
      currentCmd = promptMatch[2] ?? '';
    } else if (currentPrompt !== null) {
      currentOut.push(t);
    } else {
      leadingLines.push(t);
    }
  }

  if (currentPrompt !== null) {
    flushCommand();
  } else if (leadingLines.length > 0) {
    const code = leadingLines.join('\n').trim();
    if (code) {
      const lineCount = code.split('\n').length;
      messages.push({
        id: `term-${msgIdx++}`,
        role: 'terminal',
        speaker: 'Terminal',
        blocks: [
          {
            kind: 'code',
            label: 'Terminal output',
            language: 'bash',
            code,
            lineCount,
            defaultCollapsed: true,
          },
        ],
      });
    }
  }

  return finalizeConversation('terminal', messages, stripped, ctx.title);
}

/**
 * Formats clean copyable text and clean markdown from structured conversation messages.
 */
function renderMessageCleanText(msg: ConversationMessage): string {
  const parts: string[] = [];
  for (const b of msg.blocks) {
    if (b.kind === 'markdown') {
      parts.push(b.content);
    } else if (b.kind === 'code') {
      const fence = b.language ? `\`\`\`${b.language}` : '```';
      parts.push(`${fence}\n${b.code}\n\`\`\``);
    } else if (b.kind === 'tool') {
      const lines = [`[${b.toolName}: ${b.label}]`];
      if (b.input) lines.push(b.input);
      if (b.output) lines.push(b.output);
      parts.push(lines.join('\n'));
    } else if (b.kind === 'status') {
      const detail = b.detail ? ` — ${b.detail}` : '';
      const dur = b.duration && !b.label.includes(b.duration) ? ` (${b.duration})` : '';
      parts.push(`${b.label}${detail}${dur}`);
    }
  }
  return parts.join('\n\n').trim();
}

function finalizeConversation(
  mode: WindowConversation['mode'],
  messages: ConversationMessage[],
  strippedChromeLines: number,
  chatTitle?: string,
): WindowConversation {
  const hasMultipleRoles =
    messages.length > 1 &&
    new Set(messages.map((m) => m.role)).size > 1;

  const cleanText = messages
    .map((m) => {
      const body = renderMessageCleanText(m);
      if (!body) return '';
      if (mode === 'terminal') return body;
      if (hasMultipleRoles) {
        const label = m.speaker || (m.role === 'user' ? 'You' : 'Assistant');
        const ts = m.timestamp ? ` (${m.timestamp})` : '';
        return `${label}${ts}:\n${body}`;
      }
      return body;
    })
    .filter(Boolean)
    .join('\n\n')
    .trim();

  return {
    mode,
    ...(chatTitle ? { chatTitle } : {}),
    messages,
    cleanText,
    strippedChromeLines,
  };
}

/**
 * Parses raw window text (from macOS AX, Terminal buffer, DOM, or transcript) into a clean,
 * structured, mobile-ready WindowConversation with UI chrome stripped, turns separated,
 * markdown restored, and shell/code/tool blocks structured as collapsed-by-default items.
 */
export function parseWindowConversation(
  rawText: string,
  ctx: ParseConversationContext = {},
): WindowConversation {
  const normalized = stripAnsiAndIcons(rawText ?? '');
  if (!normalized.trim()) {
    return {
      mode: ctx.agentKind === 'terminal' || ctx.source === 'terminal' ? 'terminal' : 'chat',
      messages: [],
      cleanText: '',
      strippedChromeLines: 0,
    };
  }

  const lines = normalized.split('\n');
  const appLower = (ctx.app ?? '').toLowerCase();
  const kind = ctx.agentKind;

  const attachWorkspaceMeta = (conv: WindowConversation): WindowConversation => {
    const wsMismatch = detectConversationWorkspaceMismatch({
      rawText: normalized,
      uiElements: ctx.uiElements,
      windowProjectPath: ctx.projectPath,
      windowProjectName: ctx.projectName,
      windowTitle: ctx.title,
    });
    if (!wsMismatch.mismatch && !wsMismatch.conversationWorkspace) {
      return conv;
    }
    return {
      ...conv,
      ...(wsMismatch.conversationWorkspace ? { conversationWorkspace: wsMismatch.conversationWorkspace } : {}),
      ...(wsMismatch.mismatch ? { workspaceMismatch: true, workspaceMismatchReason: wsMismatch.reason } : {}),
    };
  };

  if (kind === 'terminal' || ctx.source === 'terminal' || /\b(terminal|iterm2?|warp|ghostty|alacritty|kitty|wezterm)\b/.test(appLower)) {
    return parseTerminalConversation(lines, ctx);
  }

  if (kind === 'conductor' || appLower.includes('conductor')) {
    return attachWorkspaceMeta(parseConductorConversation(lines, ctx));
  }

  if (kind === 'antigravity' || appLower.includes('antigravity')) {
    return attachWorkspaceMeta(parseAntigravityConversation(lines, ctx));
  }

  if (
    kind === 'vscode' ||
    kind === 'claude' ||
    kind === 'codex' ||
    kind === 'cursor' ||
    kind === 'chatgpt' ||
    /\b(code|claude|codex|cursor|chatgpt)\b/.test(appLower)
  ) {
    return attachWorkspaceMeta(parseIdeChatConversation(lines, ctx));
  }

  // Generic / other window: clean prose & code blocks without fake role labels
  const blocks = parseProseAndCodeBlocks(rejoinAxInlineSpans(lines));
  const messages: ConversationMessage[] =
    blocks.length > 0
      ? [
          {
            id: 'msg-0',
            role: 'assistant',
            speaker: ctx.app?.trim() || 'Window',
            blocks,
          },
        ]
      : [];
  return finalizeConversation('document', messages, 0, ctx.title);
}
