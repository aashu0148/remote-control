#!/usr/bin/env node
/**
 * Direct per-app IDE quick-action adapters (NO AI agent!).
 * Reuses Steward's existing macOS OS scripts & steward-helper Accessibility primitives:
 *   - focus-window.sh (cross-Space focus + verification)
 *   - inspect-ui.sh (live AX tree inspection for that exact window)
 *   - click-element.sh (targeted AXPress / CGEvent click inside that exact window)
 *   - read-window.sh / steward-helper read-ax (text verification & live replies)
 *   - steward-helper type / hotkey / click
 *
 * Supported adapters: antigravity, vscode (Claude Code / Codex / Chat panels), conductor, cursor, claude, codex.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  appsMatch,
  loadRepoHistory,
  verifyWindowMatchesRepo,
} from '../lib/repo-context.mjs';
import { executeReadChatsAction } from '../lib/ide-chat-summaries.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeLabel(s) {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function elementLabel(el) {
  return normalizeLabel(el.title || el.description || el.help || el.value || '');
}

function elementAllText(el) {
  return [el.title, el.description, el.help, el.value, el.identifier, el.domId]
    .map((s) => normalizeLabel(s).toLowerCase())
    .filter(Boolean);
}

function elementSignature(el) {
  return `${el.role}|${Math.round(el.x)}|${Math.round(el.y)}|${Math.round(el.width)}|${Math.round(el.height)}|${elementLabel(el)}`;
}

const CHROME_IGNORE_PATTERNS = [
  /^close(\s*\(|$)/i,
  /^minimize$/i,
  /^zoom/i,
  /^this button also has an action/i,
  /^customize layout/i,
  /^toggle (primary side bar|panel|secondary side bar|agent|sidebar|side panel)/i,
  /^quick open$/i,
  /^editor-specific settings$/i,
  /^explorer\b/i,
  /^code search\b/i,
  /^search\b/i,
  /^source control\b/i,
  /^run and debug\b/i,
  /^remote explorer$/i,
  /^extensions\b/i,
  /^problems\b/i,
  /^output\b/i,
  /^terminal\b/i,
  /^additional views$/i,
  /^focus terminal\b/i,
  /^new terminal\b/i,
  /^split terminal\b/i,
  /^kill terminal$/i,
  /^launch profile/i,
  /^views and more actions/i,
  /^maximize panel size$/i,
  /^hide panel/i,
  /^notifications$/i,
  /^accounts\b/i,
  /^manage$/i,
  /^more actions/i,
  /^new conversation$/i,
  /^new session$/i,
  /^new chat$/i,
  /^new thread$/i,
  /^session history$/i,
  /^edit side question title/i,
  /^side question:/i,
  /^what is steward$/i,
  /^delete side question$/i,
  /^search conversations\b/i,
  /^filter sessions\b/i,
  /^search sessions\b/i,
  /^plugins$/i,
  /^conversations$/i,
  /^local$/i,
  /^web$/i,
  /^bookmarks$/i,
  /^send message$/i,
  /^record voice/i,
  /^voice dictation$/i,
  /^add context$/i,
  /^add$/i,
  /^show command menu/i,
  /^select model/i,
  /^switch model$/i,
  /^copy(\s|$)/i,
  /^fork conversation$/i,
  /^good response$/i,
  /^bad response$/i,
  /^undo to this point$/i,
  /^review$/i,
  /^accept all$/i,
  /^reject all$/i,
  /^scroll to bottom$/i,
  /^screen reader/i,
  /^clear notification/i,
  /^yes$/i,
  /^no$/i,
  /^learn more$/i,
  /^install$/i,
  /^show recommendations$/i,
  /^split editor/i,
  /^unlock group$/i,
  /^open in agents window/i,
  /^claude code:\s*open$/i,
  /^remote$/i,
  /^no problems$/i,
  /^go live$/i,
  /^copilot status$/i,
  /^bookmark response$/i,
  /^message actions$/i,
  /^expand message$/i,
  /^auto$/i,
  /^settings$/i,
  /^preferences$/i,
  /^filter$/i,
  /^sort$/i,
  /^back$/i,
  /^forward$/i,
  /^refresh$/i,
  /^cancel$/i,
  /^dismiss$/i,
  /^delete$/i,
  /^archive$/i,
  /^rename$/i,
  /^\d+\s+files? with changes$/i,
  /^worked for\s+/i,
  /^\d+\/\d+\s+steps/i,
  /^\d+\s+agents?\s+·/i,
  /^\(git\)/i,
  /^status\./i,
];

function isNoiseUiLabel(label, el) {
  const trimmed = normalizeLabel(label);
  if (!trimmed || trimmed.length < 2) return true;
  // Single icon glyph from Codicons/PUA unicode range
  if (/^[\uE000-\uF8FF\s\d•·✻⌘⌥⇧⌃]+$/.test(trimmed)) return true;
  if (trimmed.length > 160) return true;
  if (el?.domId && /^(status\.|google\.|eamodio\.|ms-|WakaTime|ritwickdey|Anthropic\.claude-code)/i.test(el.domId)) {
    return true;
  }
  return CHROME_IGNORE_PATTERNS.some((re) => re.test(trimmed));
}

const IDE_CHROME_LINE_PATTERNS = [
  // Status bar items (cursor position, encoding, indentation, language mode, tools, git)
  /^Ln\s+\d+,\s*Col\s+\d+(?:\s*\(.*\))?$/i,
  /^(?:Spaces|Tab Size):\s*\d+$/i,
  /^(?:UTF-8|UTF-16(?:\s*(?:LE|BE))?|ASCII|ISO-8859-\d+|CRLF|LF)(?:\s+with\s+BOM)?$/i,
  /^(?:Plain Text|TypeScript|TypeScript JSX|JavaScript|JavaScript React|JSON|JSON with Comments|JSONC|Markdown|Shell Script|Python|Swift|CSS|SCSS|Less|HTML|YAML|TOML|Rust|Go|C\+\+|C|Java|SQL|GraphQL|Dockerfile|Makefile|Diff|Log)$/i,
  /^(?:Prettier|ESLint|Biome|Copilot|GitLens|WakaTime|Live Share|Clangd|Pylance|Ruff|TypeScript Server|Remote|WSL|SSH|Dev Container|Launchpad|Feedback|Tweet Feedback)$/i,
  /^\d+\s*(?:errors?|warnings?|problems?|infos?)(?:,\s*\d+\s*(?:errors?|warnings?|problems?|infos?))*$/i,
  /^(?:0|no)\s+(?:errors?|warnings?|problems?)$/i,
  /^\d+\s*[↓↑](?:\s*\d+\s*[↓↑])*$/,
  /^\d+\s*(?:hrs?|hours?|mins?|minutes?|secs?|seconds?)(?:\s+\d+\s*(?:mins?|minutes?|secs?|seconds?))?$/i,
  /^(?:main|master|develop|dev|staging|production|HEAD)\*?$/,
  /^(?:feat|fix|chore|refactor|docs|test|ci|build|release|hotfix)\/[\w./-]+\*?$/i,
  /^Port:\s*\d+$/i,
  // VS Code sidebar, Explorer, panel headers, and built-in views
  /^(?:EXPLORER|OPEN EDITORS|OUTLINE|TIMELINE|NPM SCRIPTS|SCRIPTS|SOURCE CONTROL|CHANGES|STAGED CHANGES|UNTRACKED|COMMITS|BRANCHES|REMOTES|STASHES|TAGS|WORKTREES|GRAPH|EXTENSIONS|INSTALLED|RECOMMENDED|POPULAR|SEARCH|RUN AND DEBUG|DEBUG CONSOLE|PORTS|PROBLEMS|OUTPUT|TERMINAL|TESTING|TEST RESULTS|NO FOLDER OPENED|PRIMARY SIDE BAR|SECONDARY SIDE BAR|ACTIVITY BAR|LAYOUT CONTROLS|EDITOR GROUPS|OPEN VIEW|COMMENTS|JUPYTER)$/i,
  /^(?:Welcome|Get Started|Walkthroughs|Release Notes|Settings|Keyboard Shortcuts|Untitled(?:-\d+)?|Claude Code(?:\s*\(Untitled\))?|Codex|Chat|Agents|Visual Studio Code)$/i,
  /^(?:Synchronize Changes|Checkout Branch(?:\/Tag)?\.{0,3}|Publish Branch|Stage Changes|Commit|Stash|Pull|Push|Fetch|Open Folder|Clone Repository)$/i,
  // Empty chat composer placeholders & Claude/IDE footer controls
  /^(?:Ask Claude|Ask Codex|Ask Copilot|Ask anything|Message Claude|Message input|Type a message|Send a message|Reply to Claude|How can I help(?:\s+you(?:\s+today)?)?|What can I help(?:\s+you\s+with)?|Start a new (?:conversation|session|chat|thread)|No messages yet)(?:\.{0,3}|\?)?$/i,
  /^(?:Plan mode|Ask before edits|Edit automatically|Auto-accept edits|Bypass permissions|Default permissions|Accept edits on|Thinking|Extended thinking|Fast mode|Auto-compact|Permissions)$/i,
  /^(?:Claude\s+)?(?:Sonnet|Opus|Haiku)\s*\d*(?:\.\d+)*(?:\s*\(.*\))?$/i,
  /^\d+%\s*(?:context|left|used)?$/i,
  /^(?:Press\s+)?(?:Shift\+Tab|Tab|Enter|Esc|Escape|⌘[A-Z]|Ctrl\+[A-Z]).{0,30}$/i,
  // Explorer file tree rows (bare filenames with extensions or git status annotations)
  /^\.?[A-Za-z0-9_@.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|txt|yml|yaml|toml|css|scss|sass|less|html|htm|svg|png|jpg|jpeg|webp|gif|sh|bash|zsh|py|rb|rs|go|java|kt|swift|c|cpp|cc|h|hpp|cs|php|lock|env|gitignore|npmrc|editorconfig|d\.ts|map|sql|prisma|graphql|gql|proto|xml|plist|xcodeproj|pbxproj|log|csv|ini|cfg|conf)$/i,
  /^[^\s]+\s+(?:modified|untracked|added|deleted|ignored|staged|[MUAD])$/i,
];

const FILE_OR_BUILTIN_TAB_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdx|txt|yml|yaml|toml|css|scss|sass|less|html|htm|xml|svg|png|jpg|jpeg|webp|gif|sh|bash|zsh|py|rb|rs|go|java|kt|swift|c|cpp|cc|h|hpp|cs|php|sql|prisma|graphql|gql|proto|env|lock|log|csv|ini|cfg|conf|plist|gradle|cmake|tf|vue|svelte|astro)$/i;

const EXTENSIONLESS_FILE_OR_BUILTIN_TAB_RE =
  /^(?:Makefile|Dockerfile|LICENSE|README|CHANGELOG|Procfile|Gemfile|Rakefile|Vagrantfile|Brewfile|CMakeLists|Containerfile|\.[a-z0-9._-]+|Welcome|Get Started|Settings|User Settings|Workspace Settings|Keyboard Shortcuts|Release Notes|Extension:.*|Walkthrough:.*|Diff:.*|Search:.*|Output|Problems|Terminal|Debug Console|Ports|Comments|Jupyter)$/i;

const UNTITLED_CLAUDE_TAB_RE =
  /^(?:claude\s*code(?:\s*\(untitled\)|\s*[-—:]\s*untitled)?|claude(?:\s*\(untitled\))?|untitled(?:\s*-\s*\d+)?|new\s+(?:session|chat|conversation))$/i;

function isBareExplorerToken(line) {
  return /^[.@]?[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(line) && !/\s/.test(line);
}

function normalizeForMatch(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

// === Outgoing Agent Prompt Safety Net (mirrors packages/shared/src/prompt-sanitizer.ts) ===
const ROUTING_KNOWN_AGENT_SRC =
  '(?:antigravity(?:\\s+ide)?|agy|claude(?:\\s+code)?|codex|cursor|conductor|chatgpt|windsurf|copilot|vs\\s*code|vscode|visual\\s+studio\\s+code|terminal|iterm2?|ghostty|warp)';

const ROUTING_QUALIFIER_STOP =
  '(?!not\\b|never\\b|don\'?t\\b|about\\b|why\\b|how\\b|what\\b|when\\b|where\\b|whether\\b|if\\b|that\\b|to\\b|and\\b|or\\b|in\\b|on\\b|for\\b)';

const ROUTING_AGENT_TARGET_SRC =
  `(?:it|them` +
  `|(?:the\\s+)?(?:coding\\s+)?(?:agent|ai|assistant|ide|window|chat|session|tab|terminal|bot)` +
  `|(?:the\\s+)?${ROUTING_KNOWN_AGENT_SRC}(?:\\s+(?:window|chat|session|tab|panel|pane|agent|ide))?(?:\\s+${ROUTING_QUALIFIER_STOP}[A-Za-z0-9._-]{2,32}){0,2}?` +
  `|(?:the\\s+)?(?:[A-Za-z0-9._-]{2,40}\\s+){1,2}(?:repo|repository|project|window|agent|chat|tab))`;

const ROUTING_OPT_NEW_CHAT_SRC =
  '(?:\\s+(?:in\\s+)?(?:a\\s+)?(?:new|fresh)\\s+(?:chat|session|thread|conversation))?';

const ROUTING_LEADING_PATTERNS = [
  /^(?:please\s+)?(?:start\s+(?:a\s+)?)?(?:new|fresh)\s+(?:task|thing|item|chat|session|thread|conversation|work|job|fix)\s+(?:in|for|on)\s+(?:the\s+)?[A-Za-z0-9._/@~ -]{1,60}?\b(?:repo|repository|project|codebase|workspace|window|chat|session|thread)\b(?:\s*\([^)\n]{1,180}\))?\s*(?:[:.\-—–]+\s*|\n+)/i,
  /^(?:please\s+)?(?:start\s+(?:a\s+)?)?(?:new|fresh)\s+(?:task|thing|item|chat|session|thread|conversation|work|job|fix)\s+(?:in|for|on)\s+(?:the\s+)?[A-Za-z0-9._-]{1,40}\s*\(\s*(?:(?:this|current)\s+(?:repo|repository|project)\s*,?\s*)?(?:\/[^\s)\n]+|~\/[^\s)\n]+|[A-Za-z0-9._-]+\s+(?:repo|repository|project))\s*\)\s*(?:[:.\-—–]+\s*|\n+)/i,
  new RegExp(
    `^(?:please\\s+)?(?:start|open)\\s+(?:a\\s+)?(?:new|fresh)\\s+(?:chat|session|thread|conversation|task|thing)(?:\\s+(?:in|on|for)\\s+${ROUTING_AGENT_TARGET_SRC})?(?:\\s+and\\s+(?:(?:please\\s+)?(?:tell|ask|have|send|pass|give)\\s+(?:it|them|the\\s+(?:coding\\s+)?agent)\\s+(?:to\\s+)?)?|\\s*[:.\\-—–]+\\s*|\\s*\\n+)`,
    'i',
  ),
  new RegExp(
    `^(?:please\\s+)?in\\s+(?:a\\s+)?(?:new|fresh)\\s+(?:chat|session|thread|conversation)(?:\\s+(?:in|on|for)\\s+${ROUTING_AGENT_TARGET_SRC})?\\s*(?:[,:.\\-—–]+\\s*|\\n+)`,
    'i',
  ),
  new RegExp(
    `^(?:please\\s+)?(?:new|fresh)\\s+(?:chat|session|thread|task)(?:\\s+(?:in|on|for)\\s+${ROUTING_AGENT_TARGET_SRC})?\\s*(?:[:.\\-—–]+\\s*|\\n+)`,
    'i',
  ),
  /^(?:new\s+(?:job|task|message|request|instruction)\s+)?(?:from\s+(?:the\s+)?(?:user|owner)\s*)?\(?\s*(?:relayed\s+)?via\s+steward\b[^)\n.]*\)?\s*(?:[:.\-—–]+\s*|\n+)/i,
  new RegExp(
    `^(?:please\\s+)?(?:tell|ask)\\s+${ROUTING_AGENT_TARGET_SRC}${ROUTING_OPT_NEW_CHAT_SRC}\\s+(?:to\\s+|[:\\-—–]+\\s*|\\n+)`,
    'i',
  ),
  new RegExp(
    `^(?:please\\s+)?have\\s+(?:it|them|the\\s+(?:coding\\s+)?agent|${ROUTING_KNOWN_AGENT_SRC})${ROUTING_OPT_NEW_CHAT_SRC}\\s+`,
    'i',
  ),
  new RegExp(
    `^(?:please\\s+)?(?:(?:here\\s+(?:are|is|'s)\\s+(?:the\\s+|some\\s+)?(?:items|tasks|fixes|list|notes)\\s+(?:to\\s+)?)?(?:hand(?:\\s+off)?|pass|send|forward|relay|route|give)\\s+(?:(?:this|these|the)\\s+(?:task|items|list|fixes|notes|instructions|message|following)\\s+|(?:this|these|it|them)\\s+)?(?:over\\s+)?to\\s+)${ROUTING_AGENT_TARGET_SRC}${ROUTING_OPT_NEW_CHAT_SRC}\\s*(?:[:\\-—–]+\\s*|\\n+)`,
    'i',
  ),
  /^(?:in|for)\s+(?:this|the\s+current)\s+(?:repo|repository|project|codebase)(?:\s*\([^)\n]{1,180}\))?\s*(?:[,:.\-—–]+\s*|\n+)/i,
];

const ROUTING_IN_NAMED_REPO_RE =
  /^(?:in|for)\s+(?:the\s+)?([A-Za-z0-9._-]{2,50})\s+(?:repo|repository|project|codebase)(?:\s*\(([^)\n]{1,180})\))?\s*(?:[,:.\-—–]+\s*|\n+)/i;

function escapeRoutingRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeRoutingToken(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function collectTargetRepoTokens(options) {
  const names = new Set();
  const paths = new Set();
  if (options?.targetProjectPath) {
    const cleanPath = String(options.targetProjectPath).trim().replace(/\/+$/, '');
    if (cleanPath) {
      paths.add(cleanPath);
      const base = cleanPath.split('/').pop();
      if (base && base.length >= 2) names.add(base);
    }
  }
  if (options?.targetProjectName) {
    const cleanName = String(options.targetProjectName).trim();
    if (cleanName.length >= 2) names.add(cleanName);
  }
  if (options?.targetWindowTitle) {
    const parts = String(options.targetWindowTitle)
      .split(/\s+[—–-]\s+/)
      .map((p) => p.trim())
      .filter((p) => p.length >= 2 && p.length <= 50);
    for (const part of parts) {
      if (!/^(?:antigravity|antigravity ide|code|visual studio code|cursor|claude|claude code|codex|conductor|terminal)$/i.test(part)) {
        names.add(part);
      }
    }
  }
  return { names: Array.from(names), paths: Array.from(paths) };
}

function matchesTargetRepo(candidateName, candidateParen, target) {
  if (target.names.length === 0 && target.paths.length === 0) return false;
  const candNorm = candidateName ? normalizeRoutingToken(candidateName) : '';
  if (candNorm.length >= 2) {
    for (const n of target.names) {
      if (normalizeRoutingToken(n) === candNorm) return true;
    }
  }
  if (candidateParen) {
    const parenLower = String(candidateParen).toLowerCase();
    for (const p of target.paths) {
      if (parenLower.includes(p.toLowerCase())) return true;
    }
  }
  return false;
}

function stripRedundantFirstLineParen(text, target, stripped) {
  const nlIdx = text.indexOf('\n');
  const firstLine = nlIdx === -1 ? text : text.slice(0, nlIdx);
  const rest = nlIdx === -1 ? '' : text.slice(nlIdx);
  let updated = firstLine;

  const thisRepoParenRe =
    /\s*\(\s*(?:this|current)\s+(?:repo|repository|project)(?:\s*[,:]\s*(?:\/[^\s)\n]+|~\/[^\s)\n]+))?\s*\)/i;
  const mThis = updated.match(thisRepoParenRe);
  if (mThis && mThis[0]) {
    const candidate = updated.replace(thisRepoParenRe, '').replace(/\s+([:.,;!?])/g, '$1').trim();
    if (candidate) {
      stripped.push(mThis[0].trim());
      updated = candidate;
    }
  }

  if (target.names.length > 0 || target.paths.length > 0) {
    const parenParts = [];
    for (const p of target.paths) parenParts.push(escapeRoutingRegex(p));
    for (const n of target.names) {
      const esc = escapeRoutingRegex(n);
      parenParts.push(`(?:the\\s+)?${esc}\\s+(?:repo|repository|project)`);
    }
    if (parenParts.length > 0) {
      const targetParenRe = new RegExp(`\\s*\\(\\s*(?:${parenParts.join('|')})\\s*\\)`, 'i');
      const mTarget = updated.match(targetParenRe);
      if (mTarget && mTarget[0]) {
        const candidate = updated.replace(targetParenRe, '').replace(/\s+([:.,;!?])/g, '$1').trim();
        if (candidate) {
          stripped.push(mTarget[0].trim());
          updated = candidate;
        }
      }
    }
  }

  return updated + rest;
}

export function stripRoutingPreamble(raw, options) {
  const original = String(raw ?? '').trim();
  if (!original) return { text: '', stripped: [] };

  const target = collectTargetRepoTokens(options);
  const stripped = [];
  let current = original;

  for (let pass = 0; pass < 4; pass++) {
    let matched = false;
    for (const re of ROUTING_LEADING_PATTERNS) {
      const m = current.match(re);
      if (m && m[0]) {
        const remainder = current.slice(m[0].length).trimStart();
        if (remainder.length > 0) {
          stripped.push(m[0].trim());
          current = remainder;
          matched = true;
          break;
        }
      }
    }
    if (matched) continue;

    const namedRepoMatch = current.match(ROUTING_IN_NAMED_REPO_RE);
    if (
      namedRepoMatch &&
      namedRepoMatch[0] &&
      matchesTargetRepo(namedRepoMatch[1], namedRepoMatch[2], target)
    ) {
      const remainder = current.slice(namedRepoMatch[0].length).trimStart();
      if (remainder.length > 0) {
        stripped.push(namedRepoMatch[0].trim());
        current = remainder;
        continue;
      }
    }
    break;
  }

  current = stripRedundantFirstLineParen(current, target, stripped);
  const finalText = current.trim();
  if (!finalText) return { text: original, stripped: [] };
  return { text: finalText, stripped };
}

export function buildMessageProbes(message) {
  const normFull = normalizeForMatch(message);
  if (!normFull) return [];
  const probes = [];
  const addProbe = (candidate) => {
    const clean = normalizeForMatch(candidate);
    if (!clean) return;
    if (normFull.length >= 12 && clean.length < 8) return;
    if (!probes.includes(clean)) probes.push(clean);
  };

  if (normFull.length <= 80) {
    addProbe(normFull);
  } else {
    // First ~80 chars (prefer word boundary) — primary idempotency & delivery fingerprint
    let head80 = normFull.slice(0, 80);
    const lastSpace80 = head80.lastIndexOf(' ');
    if (lastSpace80 >= 40) head80 = head80.slice(0, lastSpace80);
    addProbe(head80);
  }

  if (normFull.length > 40) {
    // First ~36 chars (prefer word boundary) in case the UI wraps/truncates lines
    let head36 = normFull.slice(0, 36);
    const lastSpace36 = head36.lastIndexOf(' ');
    if (lastSpace36 >= 16) head36 = head36.slice(0, lastSpace36);
    addProbe(head36);

    // First non-empty line (up to 80 chars)
    const firstLine = String(message || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length >= 8);
    if (firstLine) {
      addProbe(firstLine.slice(0, 80));
    }

    // Tail slice in case leading formatting/prefixes were stripped by the chat UI
    let tail = normFull.slice(-40);
    const firstSpace = tail.indexOf(' ');
    if (firstSpace > 0 && tail.length - firstSpace >= 16) tail = tail.slice(firstSpace + 1);
    addProbe(tail);
  }
  return probes;
}

function countSubstringOccurrences(haystack, needle) {
  if (!haystack || !needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1;
    idx += needle.length;
  }
  return count;
}

export function messageMatchesText(haystack, message) {
  const normHay = normalizeForMatch(haystack);
  if (!normHay) return false;
  const probes = buildMessageProbes(message);
  return probes.some((p) => normHay.includes(p));
}

/**
 * Idempotency check: returns true if the message (or its first ~80 chars) is already present
 * in the target chat transcript so retries never duplicate an already-delivered message.
 * - For distinctive messages (>= 24 chars), checks the recent chat tail (last 40 non-chrome lines).
 * - For short commands (< 24 chars, e.g. "run tests"), checks only the last 4 non-chrome lines
 *   so an immediate retry doesn't duplicate while later turns can still repeat short commands.
 */
export function messageAlreadyInChat(chat, message) {
  const normFull = normalizeForMatch(message);
  if (!normFull) return false;
  const lines = Array.isArray(chat?.allNonChromeLines)
    ? chat.allNonChromeLines
    : String(chat?.allNonChromeText || chat?.text || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
  if (lines.length === 0) return false;

  const isShort = normFull.length < 24;
  const recentText = normalizeForMatch(lines.slice(isShort ? -4 : -40).join('\n'));
  if (!recentText) return false;

  if (isShort) {
    return recentText.includes(normFull);
  }

  // Primary check: full message (if <= 80 chars) or first ~80 chars (word-boundary trimmed)
  let head80 = normFull.slice(0, 80);
  if (normFull.length > 80) {
    const sp = head80.lastIndexOf(' ');
    if (sp >= 40) head80 = head80.slice(0, sp);
  }
  if (recentText.includes(head80)) return true;

  // Secondary check: first non-empty line (if >= 24 chars) or first ~48 chars
  const firstLine = normalizeForMatch(
    String(message || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length >= 24) || '',
  ).slice(0, 80);
  if (firstLine.length >= 24 && recentText.includes(firstLine)) return true;

  let head48 = normFull.slice(0, 48);
  if (normFull.length > 48) {
    const sp = head48.lastIndexOf(' ');
    if (sp >= 24) head48 = head48.slice(0, sp);
  }
  if (head48.length >= 24 && recentText.includes(head48)) return true;

  return false;
}

export function messageNewlyAppearedInChat(beforeChat, afterChat, message) {
  const probes = buildMessageProbes(message);
  if (probes.length === 0) return false;
  const beforeNorm = normalizeForMatch(beforeChat?.allNonChromeText || beforeChat?.text || '');
  const afterNorm = normalizeForMatch(afterChat?.allNonChromeText || afterChat?.text || '');
  if (!afterNorm) return false;

  for (const probe of probes) {
    const afterCount = countSubstringOccurrences(afterNorm, probe);
    if (afterCount === 0) continue;
    const beforeCount = countSubstringOccurrences(beforeNorm, probe);
    if (afterCount > beforeCount) return true;
  }
  return false;
}

export function countMessageOccurrencesInChat(chat, message) {
  const probes = buildMessageProbes(message);
  const norm = normalizeForMatch(chat?.allNonChromeText || chat?.text || '');
  if (!norm || probes.length === 0) return { count: 0, probe: '' };
  for (const probe of probes) {
    const count = countSubstringOccurrences(norm, probe);
    if (count > 0) return { count, probe };
  }
  return { count: 0, probe: probes[0] };
}

const NON_GENERATION_CANCEL_RE =
  /\b(?:cancel\s+(?:search|find|filter|edit|rename|dialog|modal)|clear\s+search|close|dismiss|stop\s+(?:sharing|recording|debugging|server|preview))\b/i;

const EXPLICIT_GENERATION_STOP_RE =
  /\b(?:stop\s+(?:generating|response|agent|claude|codex|stream|turn|run)|interrupt|esc\s+to\s+interrupt|abort\s+generation|cancel\s+(?:request|generation|run|turn))\b/i;

const ACTIVE_WORKING_TEXT_RE =
  /\b(?:esc\s+to\s+interrupt|claude\s+is\s+working|agent\s+is\s+working|queue\s+another\s+message|generating\s+response|running\s+command|(?:thinking|working|analyzing|planning|searching|reading|editing|executing|streaming|compiling|building|testing)\s*(?:\.{2,3}|…))\b/i;

const TRAILING_WORKING_LINE_RE =
  /^\s*(?:thinking|working|generating|running|analyzing|planning|searching|reading|editing)\s*(?:\.{2,3}|…)?\s*$/i;

const BRAILLE_SPINNER_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

export function detectAgentActivityState({
  ui = null,
  beforeUi = null,
  chat = null,
  rawText = '',
  adapter = null,
  composer = null,
  queued = false,
  sentMessage = '',
} = {}) {
  const signals = [];

  if (queued) {
    signals.push('queued_indicator');
  }

  // 1. Check enabled Stop/Cancel/Interrupt button in the chat/composer region (or newly appeared)
  const stopLabels = Array.isArray(adapter?.stopButtonLabels) && adapter.stopButtonLabels.length > 0
    ? adapter.stopButtonLabels.map((s) => s.toLowerCase())
    : ['stop', 'cancel', 'interrupt', 'abort'];

  const beforeButtonSigs = new Set(
    (beforeUi?.elements || [])
      .filter((el) => /button/i.test(String(el.role || '')))
      .map((el) => elementSignature(el)),
  );

  for (const el of ui?.elements || []) {
    const role = String(el.role || '');
    if (el.enabled === false) continue;

    if (role === 'AXProgressIndicator' || role === 'AXBusyIndicator') {
      const isNearChat =
        !composer ||
        (Number(el.x || 0) >= Number(composer.x || 0) - 120 &&
          Number(el.x || 0) <= Number(composer.x || 0) + Number(composer.width || 0) + 120);
      if (isNearChat) {
        signals.push(`progress_indicator:${role}`);
      }
      continue;
    }

    if (!/button/i.test(role)) continue;
    const label = elementLabel(el);
    const hay = elementAllText(el).join(' ');
    if (!hay) continue;
    if (NON_GENERATION_CANCEL_RE.test(hay)) continue;

    const lowerLabel = label.toLowerCase();
    const isExplicitStop = EXPLICIT_GENERATION_STOP_RE.test(hay);
    const matchesAdapterStop = stopLabels.some(
      (sl) =>
        lowerLabel === sl ||
        lowerLabel.startsWith(`${sl} `) ||
        elementAllText(el).some((t) => {
          const lt = t.toLowerCase();
          return lt === sl || lt.startsWith(`${sl} `);
        }),
    );
    if (!isExplicitStop && !matchesAdapterStop) continue;

    const newlyAppeared = beforeUi ? !beforeButtonSigs.has(elementSignature(el)) : false;
    const nearComposer =
      composer &&
      Number(el.x || 0) >= Number(composer.x || 0) - 90 &&
      Number(el.x || 0) <= Number(composer.x || 0) + Number(composer.width || 0) + 90 &&
      Number(el.y || 0) >= Number(composer.y || 0) - 160 &&
      Number(el.y || 0) <= Number(composer.y || 0) + Number(composer.height || 0) + 120;
    const inLowerChatPane =
      !composer &&
      Number(ui?.windowHeight || 0) > 0 &&
      Number(el.y || 0) >= Number(ui.windowY || 0) + Number(ui.windowHeight || 0) * 0.45;

    if (isExplicitStop || nearComposer || newlyAppeared || inLowerChatPane) {
      signals.push(`stop_button:${label || hay.slice(0, 40)}`);
    }
  }

  // 2. Check chat tail lines (prioritizing lines at/after the newly sent message)
  const lines = Array.isArray(chat?.allNonChromeLines)
    ? chat.allNonChromeLines
    : String(chat?.allNonChromeText || chat?.text || rawText || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

  let tailLines = lines.slice(-5);
  if (sentMessage && lines.length > 0) {
    const probes = buildMessageProbes(sentMessage);
    let lastMatchIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      const normLine = normalizeForMatch(lines[i]);
      if (probes.some((p) => normLine.includes(p.slice(0, 32)))) {
        lastMatchIdx = i;
        break;
      }
    }
    if (lastMatchIdx >= 0 && lastMatchIdx < lines.length - 1) {
      tailLines = lines.slice(lastMatchIdx + 1).slice(-6);
    } else if (lastMatchIdx === lines.length - 1) {
      // Sent message is the very last line (no assistant working line after it yet)
      tailLines = [];
    }
  }

  const lastLine = tailLines[tailLines.length - 1] || '';
  for (const line of tailLines) {
    if (BRAILLE_SPINNER_RE.test(line)) {
      signals.push(`spinner:${line.slice(0, 60)}`);
      break;
    }
    if (QUEUED_INDICATOR_RE.test(normalizeLabel(line))) {
      signals.push(`queued_text:${line.slice(0, 60)}`);
      break;
    }
    if (ACTIVE_WORKING_TEXT_RE.test(line)) {
      signals.push(`working_text:${line.slice(0, 60)}`);
      break;
    }
  }
  if (lastLine && TRAILING_WORKING_LINE_RE.test(lastLine)) {
    signals.push(`trailing_working:${lastLine.slice(0, 60)}`);
  }

  const dedupSignals = Array.from(new Set(signals));
  const working = dedupSignals.length > 0;
  return {
    status: working ? 'working' : 'idle',
    working,
    signals: dedupSignals,
  };
}

export function buildDeliveryVerification({
  beforeChat = null,
  afterChat = null,
  afterUi = null,
  beforeUi = null,
  afterReadText = '',
  adapter = null,
  composer = null,
  message = '',
  alreadyDelivered = false,
  queued = false,
} = {}) {
  const cleanMsg = String(message || '').trim();
  const afterOcc = cleanMsg ? countMessageOccurrencesInChat(afterChat, cleanMsg) : { count: 0, probe: '' };
  const beforeOcc = cleanMsg && !alreadyDelivered ? countMessageOccurrencesInChat(beforeChat, cleanMsg) : { count: 0, probe: '' };
  const messageCount = afterOcc.count;
  const occurrencesAdded = alreadyDelivered ? 0 : Math.max(0, afterOcc.count - beforeOcc.count);
  const messageAppearedOnce = cleanMsg
    ? alreadyDelivered
      ? messageCount === 1
      : messageCount === 1 && occurrencesAdded === 1
    : true;
  const duplicateDetected = cleanMsg
    ? alreadyDelivered
      ? messageCount > 1
      : occurrencesAdded > 1
    : false;

  const activity = detectAgentActivityState({
    ui: afterUi,
    beforeUi: alreadyDelivered ? null : beforeUi,
    chat: afterChat,
    rawText: afterReadText,
    adapter,
    composer,
    queued,
    sentMessage: cleanMsg,
  });

  const fullText = String(afterChat?.text || afterReadText || '').trim();
  const chatTail = fullText.length > 1200 ? fullText.slice(-1200) : fullText;

  return {
    verified: true,
    messageCount,
    occurrencesAdded,
    messageAppearedOnce,
    duplicateDetected,
    agentStatus: activity.status,
    agentWorking: activity.working,
    agentSignals: activity.signals,
    chatTail,
  };
}

const QUEUED_INDICATOR_RE = /\b(?:\d+\s+queued|queued\s+(?:message|prompt|follow-?up)|message\s+queued|up\s+next\s*\(\d+\))\b|^queued$/i;

function countQueuedIndicators(ui, readText) {
  let count = 0;
  for (const el of ui?.elements || []) {
    const hay = elementAllText(el).join(' ');
    if (QUEUED_INDICATOR_RE.test(hay)) count += 1;
  }
  for (const line of String(readText || '').split(/\r?\n/)) {
    if (QUEUED_INDICATOR_RE.test(normalizeLabel(line))) count += 1;
  }
  return count;
}

function hasNewQueuedIndicator(beforeUi, beforeReadText, afterUi, afterReadText) {
  return countQueuedIndicators(afterUi, afterReadText) > countQueuedIndicators(beforeUi, beforeReadText);
}

function hasNewNonChromeChatLines(beforeChat, afterChat) {
  if (!afterChat?.hasChatContent) return false;
  const beforeSet = new Set((beforeChat?.lines || []).map((l) => normalizeForMatch(l)));
  const addedSubstantive = (afterChat.lines || []).filter((l) => {
    const norm = normalizeForMatch(l);
    return norm && !beforeSet.has(norm) && !isBareExplorerToken(l);
  });
  return addedSubstantive.length > 0;
}

function collectUiChromeTexts(ui, adapter) {
  const chromeSet = new Set();
  const addText = (raw) => {
    const norm = normalizeForMatch(raw);
    if (norm && norm.length <= 160) chromeSet.add(norm);
  };

  if (ui?.windowTitle) {
    addText(ui.windowTitle);
    for (const seg of String(ui.windowTitle).split(/\s+[—–-]\s+/)) {
      addText(seg);
    }
  }

  const els = ui?.elements || [];
  const winW = ui?.windowWidth || 0;
  const winH = ui?.windowHeight || 0;
  const winX = ui?.windowX || 0;
  const winY = ui?.windowY || 0;

  for (const el of els) {
    const rx = winW > 0 ? (el.x + (el.width || 0) * 0.5 - winX) / winW : 0.5;
    const ry = winH > 0 ? (el.y + (el.height || 0) * 0.5 - winY) / winH : 0.5;
    const domId = String(el.domId || '');
    const isChromeDom =
      /^(?:status\.|workbench\.parts\.(?:statusbar|activitybar|titlebar|sidebar|panel)|workbench\.view\.|eamodio\.|ms-|WakaTime|ritwickdey|google\.)/i.test(
        domId,
      );
    const isTopOrBottomBar = winH > 120 && (ry < 0.08 || ry > 0.93);
    const isVscodeLeftSidebar = adapter?.id === 'vscode' && winW > 300 && rx < 0.22 && el.role !== 'AXTextArea';
    const isChromeRole =
      el.role === 'AXTab' ||
      el.subrole === 'AXTabButton' ||
      el.role === 'AXButton' ||
      el.role === 'AXMenuItem' ||
      el.role === 'AXCheckBox' ||
      el.role === 'AXPopUpButton' ||
      el.role === 'AXDisclosureTriangle' ||
      el.role === 'AXToolbar';

    if (isChromeDom || isTopOrBottomBar || isVscodeLeftSidebar || isChromeRole) {
      for (const s of [el.title, el.description, el.help, el.value]) {
        if (s) addText(s);
      }
    }
  }

  return chromeSet;
}

function collectUiChatStaticLines(ui, adapter, excludeComposerValue = '') {
  const els = ui?.elements || [];
  if (els.length === 0) return [];
  const winW = ui?.windowWidth || 0;
  const winH = ui?.windowHeight || 0;
  const winX = ui?.windowX || 0;
  const winY = ui?.windowY || 0;
  const composerNorm = normalizeForMatch(excludeComposerValue);
  const out = [];

  for (const el of els) {
    if (el.role !== 'AXStaticText' && el.role !== 'AXHeading') continue;
    const rx = winW > 0 ? (el.x + (el.width || 0) * 0.5 - winX) / winW : 0.5;
    const ry = winH > 0 ? (el.y + (el.height || 0) * 0.5 - winY) / winH : 0.5;
    if (winH > 120 && (ry < 0.08 || ry > 0.93)) continue;
    if (adapter?.id === 'vscode' && winW > 300 && rx < 0.22) continue;
    if (el.domId && /^(?:status\.|workbench\.parts\.(?:statusbar|activitybar|titlebar|sidebar)|workbench\.view\.|eamodio\.|ms-|WakaTime|ritwickdey)/i.test(el.domId)) {
      continue;
    }
    const val = normalizeLabel(el.value || el.title || '');
    if (!val) continue;
    if (composerNorm && normalizeForMatch(val) === composerNorm) continue;
    out.push(val);
  }
  return out;
}

function isChromeTextLine(line, uiChromeSet, composerLineSet) {
  const trimmed = normalizeLabel(line);
  if (!trimmed || trimmed.length < 2) return true;
  if (/^[\uE000-\uF8FF\s\d•·✻⌘⌥⇧⌃⚠⊗✓✗✕×↓↑←→|/\-—–.,:;()[\]{}]+$/.test(trimmed)) return true;

  const norm = trimmed.toLowerCase();
  if (composerLineSet.has(norm)) return true;
  if (uiChromeSet.has(norm)) return true;
  if (trimmed.length <= 160) {
    if (CHROME_IGNORE_PATTERNS.some((re) => re.test(trimmed))) return true;
    if (IDE_CHROME_LINE_PATTERNS.some((re) => re.test(trimmed))) return true;
  }
  return false;
}

/**
 * Extracts real chat transcript text by filtering out IDE window chrome (titlebar, tabs,
 * Explorer sidebar, status bar, toolbar buttons, empty composer placeholders, and unsent composer text).
 */
export function extractChatContent(rawText, ui = null, adapter = null, options = {}) {
  const uiChromeSet = collectUiChromeTexts(ui, adapter);
  const composerLineSet = new Set();
  if (options.excludeComposerValue) {
    const rawComp = String(options.excludeComposerValue);
    const fullCompNorm = normalizeForMatch(rawComp);
    if (fullCompNorm) composerLineSet.add(fullCompNorm);
    for (const cl of rawComp.split(/\r?\n/)) {
      const n = normalizeForMatch(cl);
      if (n) composerLineSet.add(n);
    }
  }

  const rawLines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Merge any non-chrome AXStaticText/AXHeading from the main chat area of inspectUI
  const uiStaticLines = collectUiChatStaticLines(ui, adapter, options.excludeComposerValue || '');
  const seenRawNorm = new Set(rawLines.map((l) => normalizeForMatch(l)));
  const combinedLines = [...rawLines];
  for (const l of uiStaticLines) {
    const n = normalizeForMatch(l);
    if (n && !seenRawNorm.has(n)) {
      seenRawNorm.add(n);
      combinedLines.push(l);
    }
  }

  const allNonChromeLines = [];
  for (const line of combinedLines) {
    if (isChromeTextLine(line, uiChromeSet, composerLineSet)) continue;
    allNonChromeLines.push(line);
  }

  // Substantive chat lines exclude bare single-token Explorer folder names when no real prose/code exists
  const substantiveLines = allNonChromeLines.filter((l) => !isBareExplorerToken(l));
  const hasChatContent = substantiveLines.some((l) => l.length >= 4);
  const lines = hasChatContent ? allNonChromeLines : [];

  return {
    hasChatContent,
    text: lines.join('\n'),
    lines,
    allNonChromeLines,
    allNonChromeText: allNonChromeLines.join('\n'),
    rawLineCount: combinedLines.length,
    filteredLineCount: combinedLines.length - allNonChromeLines.length,
  };
}

function cleanTabLabel(raw) {
  return normalizeLabel(raw)
    .replace(/(?:,\s*(?:tab|active|selected|preview|modified|dirty|pinned|editors?))+$/i, '')
    .replace(/\s+\((?:modified|preview)\)$/i, '')
    .trim();
}

const PLACEHOLDER_CHAT_TITLE_RE =
  /^(?:untitled(?:[-\s]*\d+)?|new\s+(?:chat|session|conversation|thread|task)|claude(?:\s+code)?|codex|cursor|conductor|chat|copilot)$/i;

export function isPlaceholderChatTitle(title) {
  const clean = normalizeLabel(title);
  return !clean || PLACEHOLDER_CHAT_TITLE_RE.test(clean);
}

export function chatTitlesMatch(expectedRaw, actualRaw) {
  const expected = normalizeLabel(expectedRaw);
  const actual = normalizeLabel(actualRaw);
  if (!expected || !actual) return false;
  if (expected.toLowerCase() === actual.toLowerCase()) return true;
  if (isPlaceholderChatTitle(expected) || isPlaceholderChatTitle(actual)) return false;

  const expTruncated = /(?:\.\.\.|…)+$/.test(expected);
  const actTruncated = /(?:\.\.\.|…)+$/.test(actual);
  const expBase = expected.replace(/(?:\.\.\.|…)+$/g, '').trim().toLowerCase();
  const actBase = actual.replace(/(?:\.\.\.|…)+$/g, '').trim().toLowerCase();
  if (!expBase || !actBase) return false;
  if (expBase === actBase) return true;

  if (actTruncated && actBase.length >= 6 && expBase.startsWith(actBase)) return true;
  if (expTruncated && expBase.length >= 6 && actBase.startsWith(expBase)) return true;

  const isBoundary = (longer, shorter) => {
    if (!longer.startsWith(shorter)) return false;
    if (longer.length === shorter.length) return true;
    return !/[a-z0-9]/i.test(longer[shorter.length]);
  };
  const minLen = Math.min(expBase.length, actBase.length);
  if (minLen >= 6) {
    if (actBase.length > expBase.length && isBoundary(actBase, expBase)) return true;
    if (expBase.length > actBase.length && isBoundary(expBase, actBase)) return true;
  }
  return false;
}

const DIFFERENT_WORKSPACE_BANNER_RE =
  /\b(?:this\s+)?conversation\s+(?:is\s+in|belongs\s+to)\s+(?:a\s+different|another)\s+workspace\b/i;
const SELECT_PROJECT_CURRENT_RE = /\bselect\s+project\s*,\s*current\s*:\s*([^\n,;]+)/i;
const EXPLICIT_WORKSPACE_LINE_RE = /^(?:workspace|project)\s*:\s*([^\n]+)$/i;
const PLACEHOLDER_WORKSPACE_RE =
  /^(?:none|no\s+workspace|no\s+folder(?:\s+opened)?|default|auto|untitled|select\s+project|playground|antigravity(?:\s+ide)?|agent\s+manager|conversations|new\s+conversation|local|web|agent|running|idle|settings)$/i;

function normalizeWorkspaceLabel(raw) {
  return String(raw || '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[.,;:!?]+$/, '')
    .replace(/\/+$/, '');
}

function workspaceBasename(raw) {
  const clean = normalizeWorkspaceLabel(raw);
  if (!clean) return '';
  const parts = clean.split('/').filter(Boolean);
  return (parts[parts.length - 1] || clean).trim();
}

function isMeaningfulWorkspace(raw) {
  const clean = normalizeWorkspaceLabel(raw);
  return Boolean(clean && clean.length >= 2 && clean.length <= 180 && !PLACEHOLDER_WORKSPACE_RE.test(clean));
}

function looksLikeWorkspaceSlugOrPath(raw) {
  const clean = normalizeWorkspaceLabel(raw);
  if (!isMeaningfulWorkspace(clean)) return false;
  if (clean.startsWith('/') || clean.startsWith('~/')) return true;
  return /^[a-z0-9][a-z0-9._-]{1,63}$/i.test(clean) && !/\s/.test(clean);
}

function workspacesMatchLabels(convWs, winProjectPath, winProjectName) {
  const convClean = normalizeWorkspaceLabel(convWs);
  const winPath = normalizeWorkspaceLabel(winProjectPath);
  const winName = normalizeWorkspaceLabel(winProjectName);
  if (!convClean || (!winPath && !winName)) return true;

  const convIsPath = convClean.startsWith('/') || convClean.startsWith('~/');
  const winIsPath = winPath.startsWith('/') || winPath.startsWith('~/');
  if (convIsPath && winIsPath) {
    const cl = convClean.toLowerCase();
    const wl = winPath.toLowerCase();
    return cl === wl || cl.startsWith(`${wl}/`) || wl.startsWith(`${cl}/`);
  }

  const convBase = workspaceBasename(convClean).toLowerCase();
  const targets = new Set(
    [winName, winPath ? workspaceBasename(winPath) : ''].map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
  if (targets.size === 0) return true;
  if (targets.has(convBase)) return true;
  const compact = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const convCompact = compact(convBase);
  if (convCompact.length >= 3) {
    for (const t of targets) {
      if (compact(t) === convCompact) return true;
    }
  }
  return false;
}

/**
 * Detects whether the active conversation in an IDE window belongs to a different workspace
 * (either via Antigravity's "This conversation is in a different workspace." banner or via
 * a workspace selector / header mismatch against the window's open folder).
 */
export function detectConversationWorkspaceMismatch({
  rawText = '',
  ui = null,
  windowProjectPath = '',
  windowProjectName = '',
  windowTitle = '',
} = {}) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const uiTexts = [];
  for (const el of ui?.elements || []) {
    for (const field of [el.title, el.description, el.help, el.value]) {
      const clean = normalizeLabel(field);
      if (clean) uiTexts.push(clean);
    }
  }

  let conversationWorkspace = '';
  for (const item of [...uiTexts, ...lines.slice(0, 60)]) {
    const sel = item.match(SELECT_PROJECT_CURRENT_RE);
    if (sel?.[1] && isMeaningfulWorkspace(sel[1])) {
      conversationWorkspace = normalizeWorkspaceLabel(sel[1]);
      break;
    }
    const exp = item.match(EXPLICIT_WORKSPACE_LINE_RE);
    if (exp?.[1] && isMeaningfulWorkspace(exp[1])) {
      conversationWorkspace = normalizeWorkspaceLabel(exp[1]);
      break;
    }
  }

  if (!conversationWorkspace && lines.length > 0) {
    const markerIdx = lines.findIndex(
      (l, idx) =>
        idx < 12 &&
        (/^##\s*Conversation Log$/i.test(l) ||
          /^Restart to Update$/i.test(l) ||
          DIFFERENT_WORKSPACE_BANNER_RE.test(l)),
    );
    if (markerIdx > 0) {
      for (const hc of lines.slice(0, markerIdx)) {
        if (/^conversation\s*:/i.test(hc) || /^##\s*/.test(hc)) continue;
        if (looksLikeWorkspaceSlugOrPath(hc)) {
          conversationWorkspace = normalizeWorkspaceLabel(hc);
          break;
        }
      }
    }
  }

  const effectiveWinName =
    normalizeWorkspaceLabel(windowProjectName) ||
    (windowProjectPath ? workspaceBasename(windowProjectPath) : '') ||
    (looksLikeWorkspaceSlugOrPath(windowTitle) ? normalizeWorkspaceLabel(windowTitle) : '');
  const windowWorkspace = normalizeWorkspaceLabel(windowProjectPath) || effectiveWinName || undefined;

  const bannerText =
    lines.find((l) => DIFFERENT_WORKSPACE_BANNER_RE.test(l)) ||
    uiTexts.find((t) => DIFFERENT_WORKSPACE_BANNER_RE.test(t));
  if (bannerText) {
    if (!conversationWorkspace) {
      const openHit = [...uiTexts, ...lines].find((t) =>
        /^(?:open|switch\s+to)\s+(?:workspace\s+)?([a-z0-9._/~-]{2,80})$/i.test(t),
      );
      const m = openHit?.match(/^(?:open|switch\s+to)\s+(?:workspace\s+)?([a-z0-9._/~-]{2,80})$/i);
      if (m?.[1] && looksLikeWorkspaceSlugOrPath(m[1]) && !/^ide$/i.test(m[1])) {
        conversationWorkspace = normalizeWorkspaceLabel(m[1]);
      }
    }
    return {
      mismatch: true,
      reason: 'different_workspace_banner',
      bannerText,
      conversationWorkspace: conversationWorkspace || undefined,
      windowWorkspace,
    };
  }

  if (
    conversationWorkspace &&
    windowWorkspace &&
    !workspacesMatchLabels(conversationWorkspace, windowProjectPath, effectiveWinName)
  ) {
    return {
      mismatch: true,
      reason: 'workspace_folder_mismatch',
      conversationWorkspace,
      windowWorkspace,
    };
  }

  return {
    mismatch: false,
    conversationWorkspace: conversationWorkspace || undefined,
    windowWorkspace,
  };
}

export function isUntitledClaudeTabLabel(title) {
  return UNTITLED_CLAUDE_TAB_RE.test(normalizeLabel(title));
}

function getCurrentActiveChatTitle(ui, adapter, activePanel) {
  if (adapter?.id === 'vscode') {
    const tabs = detectVscodeClaudeTabs(ui, activePanel);
    const activeTab = tabs.find((t) => t.active) || null;
    if (activeTab?.title) return activeTab.title;
  }
  return adapter?.getActiveChatTitle ? normalizeLabel(adapter.getActiveChatTitle(ui)) : '';
}

/**
 * Detects open Claude Code editor tabs inside a VS Code window from its Accessibility tree.
 */
export function detectVscodeClaudeTabs(ui, activePanel = 'claude') {
  const els = ui?.elements || [];
  if (els.length === 0) return [];
  const winW = ui?.windowWidth || 0;
  const winH = ui?.windowHeight || 0;
  const winX = ui?.windowX || 0;
  const winY = ui?.windowY || 0;

  const activityBarNoise =
    /^(?:explorer|search|source control|run and debug|extensions|testing|remote explorer|accounts|manage|additional views|chat|copilot)$/i;

  const rawTabs = [];
  const seenKeys = new Set();

  for (const el of els) {
    const isExplicitTab =
      el.role === 'AXTab' ||
      el.subrole === 'AXTabButton' ||
      (el.role === 'AXGroup' && /,\s*tab\b/i.test(elementLabel(el)));
    const ry = winH > 0 ? (el.y + (el.height || 0) * 0.5 - winY) / winH : 0.08;
    const rx = winW > 0 ? (el.x + (el.width || 0) * 0.5 - winX) / winW : 0.5;
    const isTopRadioTab =
      el.role === 'AXRadioButton' &&
      (winH <= 0 || (ry >= 0.02 && ry <= 0.2)) &&
      (winW <= 0 || rx >= 0.05) &&
      el.width >= 55 &&
      el.height >= 16 &&
      el.height <= 56;

    if (!isExplicitTab && !isTopRadioTab) continue;
    if (winH > 120 && (ry < 0.01 || ry > 0.24)) continue;
    if (el.width < 48 || el.height < 14 || el.height > 60) continue;

    const rawTitle = el.title || el.description || el.help || '';
    const title = cleanTabLabel(rawTitle);
    if (!title || title.length < 2) continue;
    if (activityBarNoise.test(title)) continue;
    if (FILE_OR_BUILTIN_TAB_EXT_RE.test(title) || EXTENSIONLESS_FILE_OR_BUILTIN_TAB_RE.test(title)) continue;

    const hay = elementAllText(el).join(' ');
    const untitled = isUntitledClaudeTabLabel(title);
    const mentionsClaude = /\bclaude\b|\banthropic\b/i.test(hay);

    // Exclude generic toolbar noise unless it's explicitly a Claude/Untitled tab
    if (!untitled && !mentionsClaude && isNoiseUiLabel(title, el)) continue;

    const key = `${title.toLowerCase()}@${Math.round(el.x)}@${Math.round(el.y)}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const active = Boolean(
      el.selected === true ||
        el.value === '1' ||
        el.value === 1 ||
        el.value === true ||
        /\bactive\b/i.test(String(el.description || '')),
    );

    rawTabs.push({
      title,
      untitled,
      mentionsClaude,
      active,
      x: el.x,
      y: el.y,
      width: el.width,
      height: el.height,
      el,
    });
  }

  // Only treat non-Claude-named tabs (e.g. "Chapter 1 real stages") as Claude tabs when
  // the window is targeting Claude panel or has at least one Claude tab / Claude UI signal.
  const hasClaudeContext =
    activePanel === 'claude' ||
    rawTabs.some((t) => t.mentionsClaude || t.untitled) ||
    /\bclaude\b/i.test(String(ui?.windowTitle || '')) ||
    els.some((e) => /\b(new session|session history|claude code)\b/i.test(elementAllText(e).join(' ')));

  const claudeTabs = hasClaudeContext ? rawTabs : rawTabs.filter((t) => t.mentionsClaude);

  return claudeTabs;
}

function isInsideWindow(el, ui) {
  if (!ui?.windowWidth || !ui?.windowHeight) return true;
  const cx = el.x + el.width * 0.5;
  const cy = el.y + el.height * 0.5;
  return (
    cx >= ui.windowX - 10 &&
    cx <= ui.windowX + ui.windowWidth + 10 &&
    cy >= ui.windowY - 10 &&
    cy <= ui.windowY + ui.windowHeight + 10
  );
}

function inRatioRegion(el, ui, region) {
  if (!region || !ui?.windowWidth || !ui?.windowHeight) return true;
  const rx = (el.x + el.width * 0.5 - ui.windowX) / Math.max(1, ui.windowWidth);
  const ry = (el.y + el.height * 0.5 - ui.windowY) / Math.max(1, ui.windowHeight);
  if (region.minX !== undefined && rx < region.minX) return false;
  if (region.maxX !== undefined && rx > region.maxX) return false;
  if (region.minY !== undefined && ry < region.minY) return false;
  if (region.maxY !== undefined && ry > region.maxY) return false;
  return true;
}

/**
 * Extracts clickable past-chat items by prioritizing newly appeared elements after opening
 * the history list/sidebar/popover, with fallback to structured sidebar list items.
 */
export function extractChatItems(beforeUi, afterUi, options = {}) {
  const beforeSigs = new Set((beforeUi?.elements || []).map(elementSignature));
  const afterEls = afterUi?.elements || [];
  const clickableRoles = new Set([
    'AXButton',
    'AXRow',
    'AXMenuItem',
    'AXLink',
    'AXCell',
    'AXGroup',
    'AXGenericElement',
    'AXRadioButton',
    'AXTab',
    'AXStaticText',
  ]);

  const toItem = (el, isNew) => {
    const raw = elementLabel(el);
    if (!raw || isNoiseUiLabel(raw, el)) return null;
    if (!isInsideWindow(el, afterUi)) return null;
    if (options.region && !inRatioRegion(el, afterUi, options.region)) return null;
    // Skip tiny icon-only buttons (< 56px wide) or huge container boxes (> 140px tall)
    if (el.width < 56 || el.height < 14 || el.height > 140) return null;
    // Skip status bar bottom strip & window title bar top strip
    if (afterUi?.windowHeight > 200) {
      const ry = (el.y + el.height * 0.5 - afterUi.windowY) / afterUi.windowHeight;
      if (ry < 0.04 || ry > 0.94) return null;
    }
    if (options.excludePredicate && options.excludePredicate(raw, el)) return null;
    return {
      el,
      isNew,
      title: raw.replace(/^Conversation:\s*/i, '').trim(),
      role: el.role,
      active: Boolean(el.selected || el.focused),
      x: Math.round(el.x + el.width * 0.5),
      y: Math.round(el.y + el.height * 0.5),
      width: Math.round(el.width),
      height: Math.round(el.height),
    };
  };

  const newlyAppeared = [];
  const allCandidates = [];

  for (const el of afterEls) {
    if (!clickableRoles.has(el.role)) continue;
    const isNew = !beforeSigs.has(elementSignature(el));
    const item = toItem(el, isNew);
    if (!item) continue;
    if (isNew) newlyAppeared.push(item);
    allCandidates.push(item);
  }

  // Prefer newly appeared clickable items (popovers/modals/drawers) when at least 1 real item appeared,
  // unless includeAllCandidates is requested (e.g. switch-chat locating an item already visible in a sidebar).
  const preferredPool = options.includeAllCandidates
    ? allCandidates.filter((i) => i.role !== 'AXStaticText').length > 0
      ? [...allCandidates.filter((i) => i.role !== 'AXStaticText'), ...(options.allowStaticTextFallback ? allCandidates.filter((i) => i.role === 'AXStaticText') : [])]
      : allCandidates
    : newlyAppeared.filter((i) => i.role !== 'AXStaticText').length > 0
      ? newlyAppeared.filter((i) => i.role !== 'AXStaticText')
      : newlyAppeared.length > 0
        ? newlyAppeared
        : allCandidates.filter((i) => i.role !== 'AXStaticText').length > 0
          ? allCandidates.filter((i) => i.role !== 'AXStaticText')
          : options.allowStaticTextFallback
            ? allCandidates
            : [];

  const maxItems = typeof options.maxItems === 'number' && options.maxItems > 0 ? options.maxItems : 25;
  const deduped = [];
  const seenTitles = new Set();
  for (const item of preferredPool) {
    const key = item.title.toLowerCase();
    if (!key || seenTitles.has(key)) continue;
    seenTitles.add(key);
    deduped.push({
      id: `chat_${deduped.length}_${Buffer.from(key).toString('base64url').slice(0, 10)}`,
      title: item.title,
      active: item.active || undefined,
      index: deduped.length,
      role: item.role,
      x: item.x,
      y: item.y,
      width: item.width,
      height: item.height,
    });
    if (deduped.length >= maxItems) break;
  }

  return {
    chats: deduped,
    newlyAppearedCount: newlyAppeared.length,
  };
}

const ALLOWED_CLICK_SPEC_KEYS = new Set([
  'role',
  'roles',
  'subrole',
  'subroles',
  'title',
  'titles',
  'titleContains',
  'description',
  'descriptions',
  'descriptionContains',
  'help',
  'helpContains',
  'label',
  'labels',
  'labelContains',
  'exactLabels',
  'containsLabels',
  'excludeLabels',
  'identifier',
  'identifiers',
  'domId',
  'domIds',
  'minXRatio',
  'maxXRatio',
  'minYRatio',
  'maxYRatio',
  'region',
  'preferLast',
  'index',
  'forceMouseClick',
  'doubleClick',
]);

function toStringList(v) {
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v.map((s) => String(s));
  if (typeof v === 'string') return [v];
  return [];
}

function hasUsableElementFrame(el, ui) {
  if (!el || el.hidden === true) return false;
  if (
    typeof el.x !== 'number' ||
    typeof el.y !== 'number' ||
    typeof el.width !== 'number' ||
    typeof el.height !== 'number'
  ) {
    return false;
  }
  if (!Number.isFinite(el.x) || !Number.isFinite(el.y) || !Number.isFinite(el.width) || !Number.isFinite(el.height)) {
    return false;
  }
  if (el.width < 4 || el.height < 4) return false;
  if (ui?.windowWidth > 1 && ui?.windowHeight > 1) {
    const cx = el.x + el.width * 0.5;
    const cy = el.y + el.height * 0.5;
    const margin = 16;
    if (
      cx < ui.windowX - margin ||
      cx > ui.windowX + ui.windowWidth + margin ||
      cy < ui.windowY - margin ||
      cy > ui.windowY + ui.windowHeight + margin
    ) {
      return false;
    }
  }
  return true;
}

export function findMatchingElement(ui, spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return [];
  for (const key of Object.keys(spec)) {
    if (!ALLOWED_CLICK_SPEC_KEYS.has(key)) return [];
  }

  const normList = (...vals) =>
    vals
      .flatMap((v) => toStringList(v))
      .map((s) => normalizeForMatch(s))
      .filter(Boolean);
  const lowerTrimList = (...vals) =>
    vals
      .flatMap((v) => toStringList(v))
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

  // Reject explicitly provided empty filter fields so typos don't degrade into match-all
  const explicitChecks = [
    spec.role,
    spec.roles,
    spec.subrole,
    spec.subroles,
    spec.title,
    spec.titles,
    spec.titleContains,
    spec.description,
    spec.descriptions,
    spec.descriptionContains,
    spec.help,
    spec.helpContains,
    spec.label,
    spec.labels,
    spec.labelContains,
    spec.exactLabels,
    spec.containsLabels,
    spec.identifier,
    spec.identifiers,
    spec.domId,
    spec.domIds,
  ];
  for (const raw of explicitChecks) {
    if (raw !== undefined && normList(raw).length === 0) return [];
  }

  const rolesList = lowerTrimList(spec.role, spec.roles);
  const roles = rolesList.length > 0 ? new Set(rolesList) : null;
  const subrolesList = lowerTrimList(spec.subrole, spec.subroles);
  const subroles = subrolesList.length > 0 ? new Set(subrolesList) : null;
  const titles = normList(spec.title, spec.titles);
  const titleContains = normList(spec.titleContains);
  const descriptions = normList(spec.description, spec.descriptions);
  const descriptionContains = normList(spec.descriptionContains);
  const helps = normList(spec.help);
  const helpContains = normList(spec.helpContains);
  const exact = normList(spec.label, spec.labels, spec.exactLabels);
  const contains = normList(spec.labelContains, spec.containsLabels);
  const excludes = normList(spec.excludeLabels);
  const identifiersList = lowerTrimList(spec.identifier, spec.identifiers, spec.domId, spec.domIds);
  const identifiers = identifiersList.length > 0 ? new Set(identifiersList) : null;

  const hasPositiveCriteria = Boolean(
    roles ||
      subroles ||
      titles.length ||
      titleContains.length ||
      descriptions.length ||
      descriptionContains.length ||
      helps.length ||
      helpContains.length ||
      exact.length ||
      contains.length ||
      identifiers,
  );
  if (!hasPositiveCriteria) return [];

  const region =
    spec.region ||
    (spec.minXRatio !== undefined || spec.maxXRatio !== undefined || spec.minYRatio !== undefined || spec.maxYRatio !== undefined
      ? { minX: spec.minXRatio, maxX: spec.maxXRatio, minY: spec.minYRatio, maxY: spec.maxYRatio }
      : null);

  const els = ui?.elements || [];
  const scoredHits = [];
  for (let idx = 0; idx < els.length; idx++) {
    const el = els[idx];
    const roleLower = String(el.role || '').trim().toLowerCase();
    if (roleLower === 'axapplication') continue;
    if (roleLower === 'axwindow' && !(roles && roles.has('axwindow'))) continue;
    if (roles && !roles.has(roleLower)) continue;
    if (subroles && !subroles.has(String(el.subrole || '').trim().toLowerCase())) continue;

    const usableFrame = hasUsableElementFrame(el, ui);
    if (region && (!usableFrame || !inRatioRegion(el, ui, region))) continue;

    const titleNorm = normalizeForMatch(el.title || '');
    const descNorm = normalizeForMatch(el.description || '');
    const helpNorm = normalizeForMatch(el.help || '');
    const valNorm = normalizeForMatch(el.value || '');
    const idNorm = String(el.identifier || '').trim().toLowerCase();
    const domIdNorm = String(el.domId || '').trim().toLowerCase();

    const excludeFields = [titleNorm, descNorm, helpNorm, valNorm, idNorm, domIdNorm].filter(Boolean);
    if (excludes.length > 0 && excludeFields.some((t) => excludes.some((ex) => t.includes(ex)))) continue;

    const idFields = [idNorm, domIdNorm].filter(Boolean);
    const nameFields = [titleNorm, descNorm, helpNorm].filter(Boolean);
    const descFields = [descNorm, helpNorm].filter(Boolean);
    const helpFields = [helpNorm].filter(Boolean);
    const labelFields = [titleNorm, descNorm, helpNorm, valNorm].filter(Boolean);

    if (identifiers && !idFields.some((id) => identifiers.has(id))) continue;
    if (titles.length > 0 && !nameFields.some((f) => titles.includes(f))) continue;
    if (titleContains.length > 0 && !nameFields.some((f) => titleContains.some((c) => f.includes(c)))) continue;
    if (descriptions.length > 0 && !descFields.some((f) => descriptions.includes(f))) continue;
    if (descriptionContains.length > 0 && !descFields.some((f) => descriptionContains.some((c) => f.includes(c)))) continue;
    if (helps.length > 0 && !helpFields.some((f) => helps.includes(f))) continue;
    if (helpContains.length > 0 && !helpFields.some((f) => helpContains.some((c) => f.includes(c)))) continue;
    if (exact.length > 0 && !labelFields.some((f) => exact.includes(f))) continue;
    if (contains.length > 0 && !labelFields.some((f) => contains.some((c) => f.includes(c)))) continue;

    let quality = 0;
    if (identifiers) quality += 40;
    if (titles.length > 0) quality += titles.includes(titleNorm) || titles.includes(descNorm) ? 30 : 20;
    if (titleContains.length > 0) {
      quality +=
        titleContains.includes(titleNorm) || titleContains.includes(descNorm)
          ? 28
          : titleContains.some((c) => titleNorm.includes(c) || descNorm.includes(c))
            ? 18
            : 10;
    }
    if (descriptions.length > 0) quality += descriptions.includes(descNorm) ? 30 : 20;
    if (descriptionContains.length > 0) quality += descriptionContains.some((c) => descNorm.includes(c)) ? 28 : 16;
    if (exact.length > 0) quality += exact.includes(titleNorm) || exact.includes(descNorm) ? 30 : 15;
    if (contains.length > 0) {
      quality +=
        contains.includes(titleNorm) || contains.includes(descNorm)
          ? 28
          : contains.some((c) => titleNorm.includes(c) || descNorm.includes(c))
            ? 18
            : 10;
    }

    scoredHits.push({
      el,
      idx,
      usableFrame,
      enabled: el.enabled !== false,
      quality,
    });
  }

  scoredHits.sort((a, b) => {
    if (a.usableFrame !== b.usableFrame) return a.usableFrame ? -1 : 1;
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (a.quality !== b.quality) return b.quality - a.quality;
    return a.idx - b.idx;
  });

  return scoredHits.map((h) => h.el);
}

function findChatComposerElement(ui, preferredLabels = []) {
  const els = ui?.elements || [];
  const textInputs = els.filter(
    (e) =>
      (e.role === 'AXTextArea' || e.role === 'AXTextField' || e.role === 'AXComboBox') &&
      e.subrole !== 'AXSearchField' &&
      e.width >= 100 &&
      e.height >= 18,
  );
  if (textInputs.length === 0) return null;

  const prefLower = preferredLabels.map((s) => s.toLowerCase());
  let best = null;
  let bestScore = -1e9;
  for (const el of textInputs) {
    const hay = elementAllText(el).join(' ');
    // Explicitly penalize search bars & Monaco code editors
    if (/\b(search|find|filter|quick open|command palette)\b/.test(hay)) continue;
    const isCodeEditor = /\b(editor content|code editor|monaco|main editor)\b/.test(hay);
    let score = el.y * 0.5 + el.width * 0.15 + (el.role === 'AXTextArea' ? 200 : 0);
    if (isCodeEditor) score -= 2000;
    if (prefLower.some((p) => hay.includes(p))) score += 1200;
    if (/\b(message input|chat|ask|prompt|follow[- ]?up|composer|send a message|type a message)\b/.test(hay)) {
      score += 800;
    }
    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return best;
}

/**
 * Per-app adapter definitions. Each adapter encodes that specific IDE's real buttons,
 * panel opener, history trigger, active-chat header detector, composer selector, and send button.
 */
export const IDE_ADAPTERS = {
  antigravity: {
    id: 'antigravity',
    displayName: 'Antigravity',
    ensurePanelSpecs: [
      // Only triggered if neither New Conversation nor Message input is visible
      {
        roles: ['AXCheckBox', 'AXButton'],
        containsLabels: ['toggle agent', 'open agent', 'agent panel'],
      },
    ],
    newChatSpecs: [
      {
        roles: ['AXButton', 'AXLink'],
        exactLabels: ['New Conversation', 'New Chat', 'New conversation', 'New chat'],
        minXRatio: 0.35,
        maxYRatio: 0.28,
      },
      {
        roles: ['AXButton', 'AXLink'],
        containsLabels: ['new conversation', 'new chat', 'start new conversation'],
        excludeLabels: ['terminal', 'file', 'folder', 'window'],
      },
    ],
    historySpecs: [
      {
        roles: ['AXButton'],
        exactLabels: ['Toggle Sidebar', 'Search Conversations', 'Conversation History', 'Past Conversations'],
        minXRatio: 0.35,
        maxYRatio: 0.25,
      },
      {
        roles: ['AXButton'],
        containsLabels: ['toggle sidebar', 'search conversations', 'conversation history', 'past conversations'],
        excludeLabels: ['primary side bar', 'explorer', 'close sidebar'],
      },
      {
        roles: ['AXButton'],
        containsLabels: ['conversation:'],
        maxYRatio: 0.22,
      },
    ],
    composerLabels: ['message input', 'ask anything', 'ask a follow-up', 'agent'],
    sendButtonSpecs: [
      { roles: ['AXButton'], exactLabels: ['Send message', 'Send'], minYRatio: 0.65 },
      { roles: ['AXButton'], containsLabels: ['send message'], minYRatio: 0.55 },
    ],
    stopButtonLabels: ['stop', 'cancel', 'interrupt'],
    getActiveChatTitle(ui) {
      const els = ui?.elements || [];
      // 1. Antigravity IDE side-panel header button ("Conversation: <title>")
      const btn = els.find((e) =>
        e.role === 'AXButton' && /^conversation:\s*/i.test(elementLabel(e)),
      );
      if (btn) return elementLabel(btn).replace(/^conversation:\s*/i, '').trim();

      // 2. Antigravity Agent Manager / multi-window selected sidebar conversation row
      const selected = els.find((e) => {
        if (!e.selected) return false;
        if (!['AXLink', 'AXButton', 'AXRow', 'AXTab', 'AXGroup'].includes(e.role)) return false;
        const lbl = elementLabel(e).replace(/^conversation:\s*/i, '').trim();
        return lbl.length >= 3 && !isNoiseUiLabel(lbl, e) && !isPlaceholderChatTitle(lbl);
      });
      if (selected) return elementLabel(selected).replace(/^conversation:\s*/i, '').trim();

      // 3. Top conversation heading inside the main pane (excluding turn markers)
      const topHeading = els.find((e) => {
        if (e.role !== 'AXHeading') return false;
        const ry = ui?.windowHeight > 0 ? (e.y - ui.windowY) / ui.windowHeight : 0.1;
        if (ry > 0.25) return false;
        const lbl = elementLabel(e);
        if (/^(?:conversation log|you said|agent said|agent working|conversations|running|idle)$/i.test(lbl)) {
          return false;
        }
        return lbl.length >= 3 && !isNoiseUiLabel(lbl, e) && !isPlaceholderChatTitle(lbl);
      });
      if (topHeading) return elementLabel(topHeading);

      return '';
    },
    historyRegion: { minX: 0.35, maxX: 1.0, minY: 0.06, maxY: 0.92 },
    sidebarRegion: { minX: 0.0, maxX: 0.42, minY: 0.04, maxY: 0.94 },
  },

  vscode: {
    id: 'vscode',
    displayName: 'VS Code (Claude / Codex)',
    detectPanel(ui, requestedPanel) {
      if (requestedPanel && requestedPanel !== 'auto') return requestedPanel;
      const els = ui?.elements || [];
      const hasClaude = els.some((e) => {
        const t = elementAllText(e).join(' ');
        return (
          t.includes('new session') ||
          t.includes('session history') ||
          t.includes('claude will approve') ||
          t.includes('claude code')
        );
      });
      const hasCodex = els.some((e) => {
        const t = elementAllText(e).join(' ');
        return t.includes('codex') || t.includes('new thread') || t.includes('ask codex');
      });
      if (hasClaude) return 'claude';
      if (hasCodex) return 'codex';
      return 'chat';
    },
    ensurePanelSpecsFor(panel) {
      if (panel === 'claude') {
        return [
          { roles: ['AXButton'], exactLabels: ['Claude Code: Open', 'Open Claude Code'] },
          { roles: ['AXButton'], containsLabels: ['claude code', 'open claude'] },
        ];
      }
      if (panel === 'codex') {
        return [
          { roles: ['AXButton', 'AXRadioButton'], containsLabels: ['codex'] },
        ];
      }
      return [
        { roles: ['AXPopUpButton', 'AXButton'], exactLabels: ['Chat', 'Open Chat'] },
        { roles: ['AXButton'], containsLabels: ['claude code: open', 'open chat'] },
      ];
    },
    newChatSpecsFor(panel) {
      if (panel === 'codex') {
        return [
          { roles: ['AXButton'], exactLabels: ['New thread', 'New Thread', 'New task', 'New Task', 'New Codex thread'] },
          { roles: ['AXButton'], containsLabels: ['new thread', 'new task', 'new codex'], excludeLabels: ['terminal', 'file', 'window'] },
        ];
      }
      if (panel === 'claude') {
        return [
          { roles: ['AXButton'], exactLabels: ['New session', 'New Session', 'New chat', 'New Chat'] },
          { roles: ['AXButton'], containsLabels: ['new session', 'new chat', 'new conversation'], excludeLabels: ['terminal', 'file', 'window'] },
        ];
      }
      return [
        { roles: ['AXButton'], exactLabels: ['New session', 'New Chat', 'New thread', 'New Conversation'] },
        { roles: ['AXButton'], containsLabels: ['new session', 'new chat', 'new thread'], excludeLabels: ['terminal', 'file', 'window'] },
      ];
    },
    historySpecsFor(panel) {
      if (panel === 'codex') {
        return [
          { roles: ['AXButton'], exactLabels: ['Threads', 'Past threads', 'Tasks', 'Codex history', 'History'] },
          { roles: ['AXButton'], containsLabels: ['thread', 'codex history', 'past threads'], excludeLabels: ['new thread', 'source control', 'git', 'session history'] },
        ];
      }
      if (panel === 'claude') {
        return [
          { roles: ['AXButton'], exactLabels: ['Session history', 'Past sessions', 'History'] },
          { roles: ['AXButton'], containsLabels: ['session history', 'past sessions', 'chat history'] },
        ];
      }
      return [
        { roles: ['AXButton'], exactLabels: ['Session history', 'Show Chats...', 'Show Chats', 'Chat History', 'History'] },
        { roles: ['AXButton'], containsLabels: ['session history', 'show chats', 'chat history', 'past sessions'] },
      ];
    },
    composerLabels: ['message input', 'ask claude', 'ask codex', 'chat input', 'ask copilot', 'type a message'],
    sendButtonSpecs: [
      { roles: ['AXButton'], exactLabels: ['Send message', 'Send', 'Submit'], minYRatio: 0.6 },
      { roles: ['AXButton'], containsLabels: ['send message', 'send ('], minYRatio: 0.55 },
    ],
    stopButtonLabels: ['stop', 'cancel', 'interrupt', 'abort'],
    getActiveChatTitle(ui) {
      // In VS Code Claude Code panel, the session title is a wide AXButton in the top bar of the editor/webview area (right of Explorer sidebar)
      const topButtons = (ui?.elements || []).filter((e) => {
        if (e.role !== 'AXButton') return false;
        if (e.width < 120 || e.height < 18 || e.height > 44) return false;
        const rx = ui.windowWidth > 0 ? (e.x - ui.windowX) / ui.windowWidth : 0;
        const ry = ui.windowHeight > 0 ? (e.y - ui.windowY) / ui.windowHeight : 0;
        if (rx < 0.18 || ry < 0.05 || ry > 0.18) return false;
        const lbl = elementLabel(e);
        if (/\bsection$/i.test(lbl)) return false;
        return lbl.length >= 3 && !isNoiseUiLabel(lbl, e);
      });
      if (topButtons.length > 0) return elementLabel(topButtons[0]);
      return '';
    },
    historyRegion: { minX: 0.15, maxX: 1.0, minY: 0.06, maxY: 0.92 },
  },

  conductor: {
    id: 'conductor',
    displayName: 'Conductor',
    ensurePanelSpecs: [],
    newChatSpecs: [
      { roles: ['AXButton'], exactLabels: ['New chat', 'New Chat', 'New session', 'New workspace', 'New tab', 'New thread'] },
      {
        roles: ['AXButton'],
        containsLabels: ['new chat', 'new session', 'new thread', 'new workspace', 'new tab'],
        excludeLabels: ['terminal', 'file', 'window', 'branch'],
      },
    ],
    historySpecs: [
      { roles: ['AXButton'], exactLabels: ['History', 'Chats', 'Past chats', 'Sessions', 'All chats', 'Toggle Sidebar'] },
      {
        roles: ['AXButton'],
        containsLabels: ['history', 'past chats', 'sessions', 'conversations', 'sidebar'],
        excludeLabels: ['git', 'terminal'],
      },
    ],
    // Conductor often keeps its workspaces/chats sidebar continuously visible on the left!
    sidebarAlwaysVisible: true,
    sidebarRegion: { minX: 0.0, maxX: 0.36, minY: 0.06, maxY: 0.94 },
    composerLabels: ['message', 'ask', 'prompt', 'chat', 'follow-up', 'instruction'],
    sendButtonSpecs: [
      { roles: ['AXButton'], exactLabels: ['Send', 'Send message', 'Submit'], minYRatio: 0.6 },
      { roles: ['AXButton'], containsLabels: ['send message', 'send'], minYRatio: 0.55 },
    ],
    stopButtonLabels: ['stop', 'cancel', 'interrupt'],
    getActiveChatTitle(ui) {
      const selected = (ui?.elements || []).find(
        (e) => e.selected && (e.role === 'AXButton' || e.role === 'AXRow' || e.role === 'AXTab') && !isNoiseUiLabel(elementLabel(e), e),
      );
      if (selected) return elementLabel(selected);
      return ui?.windowTitle || '';
    },
    historyRegion: { minX: 0.0, maxX: 0.5, minY: 0.05, maxY: 0.94 },
  },

  cursor: {
    id: 'cursor',
    displayName: 'Cursor',
    ensurePanelSpecs: [
      { roles: ['AXCheckBox', 'AXButton'], containsLabels: ['toggle ai pane', 'open chat', 'toggle secondary side bar', 'composer'] },
    ],
    newChatSpecs: [
      { roles: ['AXButton'], exactLabels: ['New Chat', 'New Agent', 'New Composer', 'New chat', 'New conversation'], minXRatio: 0.4, maxYRatio: 0.25 },
      {
        roles: ['AXButton'],
        containsLabels: ['new chat', 'new agent', 'new composer', 'new conversation'],
        excludeLabels: ['terminal', 'file', 'folder', 'window'],
      },
    ],
    historySpecs: [
      { roles: ['AXButton'], exactLabels: ['Show Chat History', 'Chat History', 'Past Chats', 'Previous Chats', 'History', 'Show Chats...'], minXRatio: 0.4, maxYRatio: 0.25 },
      {
        roles: ['AXButton'],
        containsLabels: ['chat history', 'past chats', 'previous chats', 'show chats', 'history'],
        excludeLabels: ['source control', 'git', 'timeline'],
      },
    ],
    composerLabels: ['ask', 'chat', 'composer', 'plan, search, build', 'message input', 'add context'],
    sendButtonSpecs: [
      { roles: ['AXButton'], exactLabels: ['Send', 'Send message', 'Submit'], minYRatio: 0.55 },
      { roles: ['AXButton'], containsLabels: ['send', 'submit'], minXRatio: 0.45, minYRatio: 0.55 },
    ],
    stopButtonLabels: ['stop', 'cancel', 'abort'],
    getActiveChatTitle(ui) {
      const topButtons = (ui?.elements || []).filter((e) => {
        if (e.role !== 'AXButton' && e.role !== 'AXTab') return false;
        const rx = ui.windowWidth > 0 ? (e.x - ui.windowX) / ui.windowWidth : 0;
        const ry = ui.windowHeight > 0 ? (e.y - ui.windowY) / ui.windowHeight : 0;
        if (rx < 0.45 || ry < 0.04 || ry > 0.18) return false;
        const lbl = elementLabel(e);
        return lbl.length >= 3 && !isNoiseUiLabel(lbl, e);
      });
      if (topButtons.length > 0) return elementLabel(topButtons[0]);
      return '';
    },
    historyRegion: { minX: 0.35, maxX: 1.0, minY: 0.06, maxY: 0.92 },
  },

  claude: {
    id: 'claude',
    displayName: 'Claude',
    ensurePanelSpecs: [],
    newChatSpecs: [
      { roles: ['AXButton', 'AXLink'], exactLabels: ['New chat', 'New Chat', 'Start new chat'] },
      { roles: ['AXButton', 'AXLink'], containsLabels: ['new chat', 'start new chat'] },
    ],
    historySpecs: [
      { roles: ['AXButton', 'AXLink'], exactLabels: ['Chats', 'Recents', 'History', 'Open sidebar', 'Toggle sidebar'] },
      { roles: ['AXButton', 'AXLink'], containsLabels: ['recents', 'chats', 'sidebar', 'history'] },
    ],
    sidebarAlwaysVisible: true,
    sidebarRegion: { minX: 0.0, maxX: 0.35, minY: 0.06, maxY: 0.94 },
    composerLabels: ['reply to claude', 'how can i help', 'message', 'chat'],
    sendButtonSpecs: [
      { roles: ['AXButton'], exactLabels: ['Send Message', 'Send message', 'Send'], minYRatio: 0.55 },
      { roles: ['AXButton'], containsLabels: ['send message', 'send'], minYRatio: 0.55 },
    ],
    stopButtonLabels: ['stop response', 'stop', 'cancel'],
    getActiveChatTitle(ui) {
      return ui?.windowTitle || '';
    },
    historyRegion: { minX: 0.0, maxX: 0.5, minY: 0.05, maxY: 0.94 },
  },

  codex: {
    id: 'codex',
    displayName: 'Codex',
    ensurePanelSpecs: [],
    newChatSpecs: [
      { roles: ['AXButton'], exactLabels: ['New thread', 'New task', 'New chat', 'New Chat'] },
      { roles: ['AXButton'], containsLabels: ['new thread', 'new task', 'new chat'] },
    ],
    historySpecs: [
      { roles: ['AXButton'], exactLabels: ['Threads', 'History', 'Tasks', 'Toggle sidebar'] },
      { roles: ['AXButton'], containsLabels: ['threads', 'history', 'tasks', 'sidebar'] },
    ],
    sidebarAlwaysVisible: true,
    sidebarRegion: { minX: 0.0, maxX: 0.36, minY: 0.06, maxY: 0.94 },
    composerLabels: ['ask codex', 'message', 'prompt', 'task', 'follow-up'],
    sendButtonSpecs: [
      { roles: ['AXButton'], exactLabels: ['Send', 'Send message', 'Submit'], minYRatio: 0.55 },
      { roles: ['AXButton'], containsLabels: ['send', 'submit'], minYRatio: 0.55 },
    ],
    stopButtonLabels: ['stop', 'cancel'],
    getActiveChatTitle(ui) {
      return ui?.windowTitle || '';
    },
    historyRegion: { minX: 0.0, maxX: 0.5, minY: 0.05, maxY: 0.94 },
  },
};

export function resolveAdapter(agentKind, appName = '', bundleId = '') {
  const k = String(agentKind || '').toLowerCase();
  if (IDE_ADAPTERS[k]) return IDE_ADAPTERS[k];
  const hay = `${appName} ${bundleId}`.toLowerCase();
  if (hay.includes('antigravity')) return IDE_ADAPTERS.antigravity;
  if (hay.includes('conductor')) return IDE_ADAPTERS.conductor;
  if (hay.includes('cursor')) return IDE_ADAPTERS.cursor;
  if (hay.includes('vscode') || hay.includes('visual studio code') || appName.trim().toLowerCase() === 'code') {
    return IDE_ADAPTERS.vscode;
  }
  if (hay.includes('claude')) return IDE_ADAPTERS.claude;
  if (hay.includes('codex')) return IDE_ADAPTERS.codex;
  return null;
}

export function createMacDeps() {
  const scriptsMacDir = __dirname;
  const helperCandidates = [
    process.env.STEWARD_HELPER_BIN,
    path.join(REPO_ROOT, 'native', 'macos', 'bin', 'steward-helper'),
  ].filter(Boolean);
  const helperBin = helperCandidates.find((p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

  const runJson = async (cmd, args, timeout = 10000) => {
    try {
      const { stdout } = await execFileAsync(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 });
      const trimmed = stdout.trim();
      if (!trimmed) return {};
      const jsonLine = trimmed.split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? trimmed;
      return JSON.parse(jsonLine);
    } catch (err) {
      const out = (err?.stdout || '').trim();
      if (out) {
        try {
          const jsonLine = out.split('\n').filter((l) => l.trim().startsWith('{')).pop() ?? out;
          return JSON.parse(jsonLine);
        } catch {
          // ignore
        }
      }
      throw err;
    }
  };

  return {
    sleep,
    async focusWindow(pid, app, windowId, bundleId) {
      return runJson(
        path.join(scriptsMacDir, 'focus-window.sh'),
        [String(pid), app, windowId || '', bundleId || ''],
        10000,
      );
    },
    async verifyFocus(pid, windowId) {
      if (!helperBin) return { focused: true, verified: true };
      return runJson(helperBin, ['verify-focus', String(pid), windowId || ''], 5000);
    },
    async inspectUI(pid, windowId, includeAll = false) {
      const args = includeAll ? [String(pid), windowId || '', '--all'] : [String(pid), windowId || ''];
      return runJson(path.join(scriptsMacDir, 'inspect-ui.sh'), args, 10000);
    },
    async clickElement(pid, windowId, spec) {
      return runJson(
        path.join(scriptsMacDir, 'click-element.sh'),
        [String(pid), windowId || '', JSON.stringify(spec)],
        8000,
      );
    },
    async mouseClick(x, y, target) {
      const pid = target?.pid;
      const winId = target?.windowId;
      if (!pid || !winId) {
        return {
          clicked: false,
          refused: true,
          reason: 'missing_target_window',
          error: 'Refused mouse-click: target pid and windowId are required',
        };
      }
      try {
        const res = await runJson(
          path.join(scriptsMacDir, 'mouse-click.sh'),
          [String(Math.round(x)), String(Math.round(y)), '--pid', String(pid), '--window', String(winId)],
          5000,
        );
        if (res && (res.refused === true || res.ok === false)) {
          return { clicked: false, refused: true, reason: res.reason || 'click_refused', error: res.error, x, y };
        }
        return { clicked: true, method: 'mouse_click', x, y };
      } catch (err) {
        return {
          clicked: false,
          refused: true,
          reason: 'click_failed',
          error: err instanceof Error ? err.message : String(err),
          x,
          y,
        };
      }
    },
    async typeText(text, pressEnter = true, target) {
      const pid = target?.pid;
      const winId = target?.windowId;
      if (!pid || !winId) {
        return {
          typed: false,
          refused: true,
          reason: 'missing_target_window',
          error: 'Refused type-text: target pid and windowId are required',
        };
      }
      const cmd = helperBin || path.join(scriptsMacDir, 'type-text.sh');
      const args = helperBin
        ? ['type', '--pid', String(pid), '--window', String(winId), ...(pressEnter ? ['--enter'] : []), '--', text]
        : ['--pid', String(pid), '--window', String(winId), ...(pressEnter ? ['--enter'] : []), '--', text];
      try {
        const res = await runJson(cmd, args, 8000);
        if (res && (res.refused === true || res.ok === false)) {
          return { typed: false, refused: true, reason: res.reason || 'type_refused', error: res.error };
        }
        return { typed: true };
      } catch (err) {
        return {
          typed: false,
          refused: true,
          reason: 'type_failed',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async hotkey(combo, target) {
      const pid = target?.pid;
      const winId = target?.windowId;
      if (!pid || !winId) {
        return {
          sent: false,
          refused: true,
          reason: 'missing_target_window',
          error: 'Refused hotkey: target pid and windowId are required',
        };
      }
      try {
        const res = await runJson(
          path.join(scriptsMacDir, 'hotkey.sh'),
          ['--pid', String(pid), '--window', String(winId), '--', combo],
          5000,
        );
        if (res && (res.refused === true || res.ok === false || res.sent === false)) {
          return { sent: false, refused: true, reason: res.reason || 'hotkey_refused', error: res.error };
        }
        return { sent: true };
      } catch (err) {
        return {
          sent: false,
          refused: true,
          reason: 'hotkey_failed',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async pasteMedia(filePath, target) {
      const pid = target?.pid;
      const winId = target?.windowId;
      if (!pid || !winId) {
        return {
          pasted: false,
          refused: true,
          reason: 'missing_target_window',
          error: 'Refused paste-media: target pid and windowId are required',
          path: filePath,
        };
      }
      if (!helperBin) {
        return {
          pasted: false,
          refused: true,
          reason: 'helper_missing',
          error: 'steward-helper binary not compiled; refusing blind paste fallback',
          path: filePath,
        };
      }
      try {
        const res = await runJson(
          helperBin,
          ['paste-media', '--pid', String(pid), '--window', String(winId), '--', filePath],
          10000,
        );
        if (res && (res.refused === true || res.ok === false || res.pasted === false)) {
          return {
            pasted: false,
            refused: res.refused !== false,
            reason: res.reason || 'paste_refused',
            error: res.error,
            path: filePath,
          };
        }
        return res;
      } catch (err) {
        return {
          pasted: false,
          refused: true,
          reason: 'paste_failed',
          error: err instanceof Error ? err.message : String(err),
          path: filePath,
        };
      }
    },
    async readText(pid, app, windowId) {
      if (helperBin) {
        const ax = await runJson(helperBin, ['read-ax', String(pid), windowId || ''], 8000);
        return {
          source: ax.error ? 'none' : 'accessibility',
          text: ax.text || '',
          focusedTitle: ax.focusedTitle || '',
          windowId: ax.windowId || windowId || undefined,
          matchedWindow: ax.matchedWindow,
          trusted: ax.trusted !== false,
          error: ax.error || undefined,
        };
      }
      return runJson(path.join(scriptsMacDir, 'read-window.sh'), [String(pid), app, windowId || '', '--no-ocr'], 8000);
    },
  };
}

async function tryClickSpecs(deps, pid, windowId, specs, cachedUi = null) {
  const target = { pid, windowId };
  // Fast path: match directly against the already-inspected live AX tree of THIS exact window
  // and click its exact center via CGEvent (instant & reliable on React/Radix/Base-UI Electron buttons!).
  if (cachedUi?.elements?.length) {
    for (const spec of specs) {
      const hits = findMatchingElement(cachedUi, spec).filter((el) => hasUsableElementFrame(el, cachedUi));
      if (hits.length > 0) {
        const targetEl = spec.preferLast ? hits[hits.length - 1] : hits[0];
        if (hasUsableElementFrame(targetEl, cachedUi)) {
          const cx = targetEl.x + targetEl.width * 0.5;
          const cy = targetEl.y + targetEl.height * 0.5;
          // Prefer AX element click if mocked/non-coordinate test overrides clickElement, otherwise direct click
          if (deps.preferClickElement) {
            const axRes = await deps.clickElement(pid, windowId, spec).catch(() => ({ ok: false, clicked: false }));
            if (axRes?.clicked) return axRes;
          }
          if (typeof deps.verifyFocus === 'function') {
            const fv = await deps.verifyFocus(pid, windowId).catch(() => ({ focused: false, verified: false, reason: 'verify_focus_failed' }));
            if (fv?.verified === false || fv?.focused === false || fv?.onCurrentSpace === false) {
              return {
                ok: false,
                clicked: false,
                refused: true,
                reason: fv?.reason || 'focus_lost_before_click',
                focus: fv,
              };
            }
          }
          const mRes = await deps.mouseClick(cx, cy, target).catch((err) => ({
            ok: false,
            clicked: false,
            refused: true,
            reason: 'click_failed',
            error: err instanceof Error ? err.message : String(err),
          }));
          if (mRes?.refused) {
            return {
              ok: false,
              clicked: false,
              refused: true,
              reason: mRes.reason || 'click_refused',
              error: mRes.error,
            };
          }
          if (mRes?.clicked) {
            return {
              ok: true,
              clicked: true,
              label: elementLabel(targetEl),
              role: targetEl.role,
              method: 'ax_bounds_click',
              x: cx,
              y: cy,
            };
          }
        }
      }
    }
  }

  for (const spec of specs) {
    const res = await deps.clickElement(pid, windowId, spec).catch(() => ({ ok: false, clicked: false }));
    if (res?.method === 'refused') {
      return {
        ok: false,
        clicked: false,
        refused: true,
        reason: res.reason || 'click_refused',
        error: res.error,
      };
    }
    if (res?.clicked) return res;
  }
  return { ok: false, clicked: false };
}

/**
 * Executes a direct, verified IDE quick action (no AI agent!) on the target window.
 */
export async function runIdeAction(params, injectedDeps) {
  const deps = injectedDeps || createMacDeps();
  const {
    action,
    agentKind,
    pid,
    app,
    windowId,
    bundleId = '',
    panel: requestedPanel = 'auto',
    chatTitle = '',
    chatIndex,
    message = '',
    mediaPaths = [],
    allowUntitledTab = false,
    newChat = false,
    expectedRepo = '',
    expectedProjectPath = '',
    expectedApp = '',
    windowProjectPath = '',
    windowTitle = '',
    documentPath = '',
    allowProjectMismatch = false,
    stewardHome = '',
  } = params;
  const allowUntitled = Boolean(allowUntitledTab || newChat);
  const intendedRepo = String(expectedRepo || expectedProjectPath || '').trim();
  const intendedApp = String(expectedApp || '').trim();
  const enforceRepoGuard =
    (action === 'send-message' || action === 'new-chat') &&
    Boolean(intendedRepo || intendedApp) &&
    !allowProjectMismatch;

  const adapter = resolveAdapter(agentKind, app, bundleId);
  if (!adapter) {
    return {
      ok: false,
      verified: false,
      action,
      adapter: 'unsupported',
      windowId,
      app,
      error: `Quick actions are not supported for "${app}". Supported IDEs: Antigravity, VS Code (Claude/Codex), Conductor, Cursor.`,
    };
  }

  if (action === 'read-chats') {
    return executeReadChatsAction({
      adapter,
      pid,
      app,
      windowId,
      bundleId,
      limit: params.limit,
      maxCharsPerChat: params.maxCharsPerChat,
      preferUi: Boolean(params.preferUi),
      localOnly: Boolean(params.localOnly),
      brainDir: params.brainDir,
      readOnlyMode: Boolean(params.readOnlyMode) || process.env.STEWARD_READ_ONLY_MODE === '1',
      deps,
      runSingleAction: (subParams) => runIdeAction(subParams, deps),
      extractChatFromRaw: (rawText) => extractChatContent(rawText, { elements: [] }, adapter, {}).text || rawText,
    });
  }

  // Read-only reply fetch does NOT need to steal focus unless needed
  if (action === 'read-reply') {
    const read = await deps.readText(pid, app, windowId).catch((err) => ({
      text: '',
      trusted: false,
      error: err instanceof Error ? err.message : 'read_failed',
    }));
    const ui = await deps.inspectUI(pid, windowId, true).catch((err) => ({
      trusted: false,
      elements: [],
      error: err instanceof Error ? err.message : 'inspect_failed',
    }));
    const windowMismatchErr =
      (read?.error && read.matchedWindow === false ? read.error : null) ||
      (ui?.error && ui.matchedWindow === false ? ui.error : null) ||
      (read?.error && !read.text ? read.error : null);
    if (windowMismatchErr) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        windowId,
        app,
        replyText: '',
        reason: windowMismatchErr,
        error: `Could not read ${app} (${windowId || `pid ${pid}`}): ${windowMismatchErr}`,
      };
    }
    const activePanel = adapter.detectPanel ? adapter.detectPanel(ui, requestedPanel) : undefined;
    const claudeTabs = adapter.id === 'vscode' ? detectVscodeClaudeTabs(ui, activePanel) : [];
    const activeTab = claudeTabs.find((t) => t.active) || null;
    const activeTitle = activeTab?.title || (adapter.getActiveChatTitle ? adapter.getActiveChatTitle(ui) : '');
    const composer = findChatComposerElement(ui, adapter.composerLabels);
    const chat = extractChatContent(read.text || '', ui, adapter, {
      excludeComposerValue: composer?.value,
    });
    const wsMismatch = detectConversationWorkspaceMismatch({
      rawText: read.text || '',
      ui,
      windowProjectPath: intendedRepo || windowProjectPath || '',
      windowTitle: ui?.windowTitle || windowTitle || '',
    });

    const requestedReadChat = normalizeLabel(chatTitle);
    if (requestedReadChat && (!activeTitle || !chatTitlesMatch(requestedReadChat, activeTitle))) {
      return {
        ok: false,
        verified: false,
        refused: true,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        expectedChat: requestedReadChat,
        actualChat: activeTitle || undefined,
        selectedChat: activeTitle || undefined,
        ...(claudeTabs.length > 0 ? { availableChats: claudeTabs.map((t) => t.title) } : {}),
        ...(wsMismatch.mismatch
          ? {
              workspaceMismatch: true,
              workspaceMismatchReason: wsMismatch.reason,
              conversationWorkspace: wsMismatch.conversationWorkspace,
            }
          : {}),
        replyText: '',
        reason: wsMismatch.mismatch ? 'conversation_workspace_mismatch' : 'chat_mismatch',
        error: `Could not read requested chat "${requestedReadChat}" in ${app}: active chat is "${activeTitle || 'unknown'}".`,
      };
    }

    if (wsMismatch.mismatch && requestedReadChat && intendedRepo && !allowProjectMismatch) {
      return {
        ok: false,
        verified: false,
        refused: true,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        expectedChat: requestedReadChat,
        actualChat: activeTitle || undefined,
        selectedChat: activeTitle || undefined,
        workspaceMismatch: true,
        workspaceMismatchReason: wsMismatch.reason,
        conversationWorkspace: wsMismatch.conversationWorkspace,
        replyText: '',
        reason: 'conversation_workspace_mismatch',
        error: `Could not read "${requestedReadChat}" in ${app}: active conversation belongs to a different workspace${wsMismatch.conversationWorkspace ? ` ("${wsMismatch.conversationWorkspace}")` : ''}.`,
      };
    }

    if (!chat.hasChatContent) {
      const hasRawChrome = Boolean((read.text || '').trim());
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        selectedChat: activeTitle || undefined,
        ...(claudeTabs.length > 0 ? { availableChats: claudeTabs.map((t) => t.title) } : {}),
        ...(wsMismatch.mismatch
          ? {
              workspaceMismatch: true,
              workspaceMismatchReason: wsMismatch.reason,
              conversationWorkspace: wsMismatch.conversationWorkspace,
            }
          : {}),
        replyText: '',
        reason: hasRawChrome ? 'chrome_only_no_chat_content' : 'no_chat_content',
        error: hasRawChrome
          ? `Could not read chat content from ${app} (${windowId || `pid ${pid}`}): Accessibility returned only window chrome (sidebar/status bar/toolbar) with no visible chat messages.`
          : `Could not read chat content from ${app} (${windowId || `pid ${pid}`}): no visible chat messages found.`,
      };
    }

    const activity = detectAgentActivityState({
      ui,
      chat,
      rawText: read.text || '',
      adapter,
      composer,
    });

    return {
      ok: true,
      verified: true,
      action,
      adapter: adapter.id,
      panel: activePanel,
      windowId,
      app,
      selectedChat: activeTitle || undefined,
      ...(claudeTabs.length > 0 ? { availableChats: claudeTabs.map((t) => t.title) } : {}),
      ...(wsMismatch.mismatch
        ? {
            workspaceMismatch: true,
            workspaceMismatchReason: wsMismatch.reason,
            conversationWorkspace: wsMismatch.conversationWorkspace,
          }
        : {}),
      agentStatus: wsMismatch.mismatch ? 'idle' : activity.status,
      agentWorking: wsMismatch.mismatch ? false : activity.working,
      replyText: chat.text,
      detail: wsMismatch.mismatch
        ? `Workspace mismatch${activeTitle ? ` (${activeTitle})` : ''}: conversation is in ${wsMismatch.conversationWorkspace || 'a different workspace'}`
        : activeTitle
          ? `Active chat: ${activeTitle} (agent ${activity.status})`
          : `Read latest window output (agent ${activity.status})`,
    };
  }

  // Pre-focus repo/app mismatch guard: NEVER steal focus, open a chat, or send into the wrong app or folder!
  let preVerifiedRepoCheck = null;
  if (enforceRepoGuard) {
    if (intendedApp && !appsMatch(intendedApp, app)) {
      return {
        ok: false,
        verified: false,
        refused: true,
        ...(action === 'send-message' ? { delivered: false } : {}),
        action,
        adapter: adapter.id,
        windowId,
        app,
        reason: 'wrong_app',
        expectedApp: intendedApp,
        actualApp: app,
        expectedRepo: intendedRepo || undefined,
        error:
          `Refused ${action}: target window is in "${app}", not "${intendedApp}"` +
          `${intendedRepo ? ` (intended repo: ${intendedRepo})` : ''}. ` +
          `Open "${intendedApp}" on the target repo first, or pass allowProjectMismatch: true to override.`,
      };
    }

    if (intendedRepo && (windowProjectPath || documentPath || typeof deps.resolveWorkspace === 'function')) {
      const history = loadRepoHistory({ stewardHome: stewardHome || undefined });
      const resolvedWs =
        typeof deps.resolveWorkspace === 'function'
          ? await deps.resolveWorkspace({ id: windowId, app, pid, title: windowTitle, projectPath: windowProjectPath, documentPath })
          : null;
      const winForCheck = {
        id: windowId,
        app,
        pid,
        title: windowTitle,
        projectPath: resolvedWs?.projectPath || windowProjectPath || undefined,
        documentPath: documentPath || undefined,
      };
      const preCheck = await verifyWindowMatchesRepo(
        winForCheck,
        { expectedRepo: intendedRepo, expectedApp: intendedApp, allowProjectMismatch },
        {
          knownProjects: history.knownProjects,
          candidatePaths: [intendedRepo],
          skipDiskInspection: Boolean(injectedDeps),
        },
      );
      if (!preCheck.ok) {
        return {
          ok: false,
          verified: false,
          refused: true,
          ...(action === 'send-message' ? { delivered: false } : {}),
          action,
          adapter: adapter.id,
          windowId,
          app,
          reason: preCheck.reason,
          expectedRepo: preCheck.expectedRepo,
          expectedApp: preCheck.expectedApp,
          actualApp: app,
          actualProjectPath: preCheck.actualProjectPath,
          error: preCheck.detail,
        };
      }
      preVerifiedRepoCheck = preCheck;
    }
  }

  // Step 1: Focus exact target window & strictly verify focus + Space!
  const focus = await deps.focusWindow(pid, app, windowId, bundleId).catch((err) => ({
    focused: false,
    verified: false,
    reason: err instanceof Error ? err.message : 'focus_failed',
  }));
  if (!focus?.verified || !focus?.focused) {
    return {
      ok: false,
      verified: false,
      action,
      adapter: adapter.id,
      windowId,
      app,
      focus,
      error: `Could not focus ${app} (${windowId}) before running ${action}: ${focus?.reason || 'wrong window is frontmost'}.`,
    };
  }

  // Step 2: Inspect live Accessibility tree of THAT exact window
  let beforeUi = await deps.inspectUI(pid, windowId, true).catch(() => ({ trusted: false, elements: [] }));
  if (beforeUi.error || beforeUi.matchedWindow === false) {
    return {
      ok: false,
      verified: false,
      action,
      adapter: adapter.id,
      windowId,
      app,
      focus,
      error: `Could not inspect ${adapter.displayName} (${windowId || `pid ${pid}`}): ${beforeUi.error || 'window_not_matched'}.`,
    };
  }
  if (beforeUi.trusted === false) {
    return {
      ok: false,
      verified: false,
      action,
      adapter: adapter.id,
      windowId,
      app,
      focus,
      error: `Accessibility permission is required to operate ${adapter.displayName}. Grant Accessibility access to Steward in System Settings → Privacy & Security → Accessibility.`,
    };
  }

  // Post-inspect repo guard (when workspace folder wasn't pre-supplied and we now have live beforeUi.windowTitle)
  if (enforceRepoGuard && intendedRepo && !preVerifiedRepoCheck) {
    const history = loadRepoHistory({ stewardHome: stewardHome || undefined });
    const postCheck = await verifyWindowMatchesRepo(
      {
        id: windowId,
        app,
        pid,
        title: beforeUi.windowTitle || windowTitle || '',
        projectPath: windowProjectPath || undefined,
        documentPath: documentPath || undefined,
      },
      { expectedRepo: intendedRepo, expectedApp: intendedApp, allowProjectMismatch },
      {
        knownProjects: history.knownProjects,
        candidatePaths: [intendedRepo],
        windowTitle: beforeUi.windowTitle || windowTitle || '',
        skipDiskInspection: Boolean(injectedDeps),
      },
    );
    if (!postCheck.ok) {
      return {
        ok: false,
        verified: false,
        refused: true,
        ...(action === 'send-message' ? { delivered: false } : {}),
        action,
        adapter: adapter.id,
        windowId,
        app,
        reason: postCheck.reason,
        expectedRepo: postCheck.expectedRepo,
        expectedApp: postCheck.expectedApp,
        actualApp: app,
        actualProjectPath: postCheck.actualProjectPath,
        focus,
        error: postCheck.detail,
      };
    }
    preVerifiedRepoCheck = postCheck;
  }

  const activePanel = adapter.detectPanel ? adapter.detectPanel(beforeUi, requestedPanel) : undefined;
  const newChatSpecs = adapter.newChatSpecsFor ? adapter.newChatSpecsFor(activePanel) : adapter.newChatSpecs;
  const historySpecs = adapter.historySpecsFor ? adapter.historySpecsFor(activePanel) : adapter.historySpecs;
  const ensurePanelSpecs = adapter.ensurePanelSpecsFor ? adapter.ensurePanelSpecsFor(activePanel) : adapter.ensurePanelSpecs || [];
  const inputTarget = { pid, windowId };

  const makeRefusal = (stepLabel, detail, focusInfo = focus) => ({
    ok: false,
    verified: false,
    refused: true,
    ...(action === 'send-message' ? { delivered: false } : {}),
    action,
    adapter: adapter.id,
    panel: activePanel,
    windowId,
    app,
    focus: focusInfo,
    error: detail || `Refused ${stepLabel}: target ${app} (${windowId || `pid ${pid}`}) is not frontmost and visible on screen.`,
  });

  const assertFocusBeforeInput = async (stepLabel) => {
    if (typeof deps.verifyFocus !== 'function') return null;
    const fv = await deps.verifyFocus(pid, windowId).catch((err) => ({
      focused: false,
      verified: false,
      onCurrentSpace: false,
      reason: err instanceof Error ? err.message : 'verify_focus_failed',
    }));
    if (fv?.verified === false || fv?.focused === false || fv?.onCurrentSpace === false) {
      const reason = fv?.reason || (fv?.onCurrentSpace === false ? 'window_on_other_space' : 'focus_lost');
      const frontDesc = fv?.frontmostApp ? ` (frontmost is ${fv.frontmostApp})` : '';
      return makeRefusal(
        stepLabel,
        `Refused ${stepLabel}: focus left ${app} (${windowId || `pid ${pid}`}) before input (${reason})${frontDesc}.`,
        fv,
      );
    }
    return null;
  };

  // If the AI chat panel is collapsed/hidden, try opening it first inside this exact window.
  // Never toggle the panel closed if an open sidebar/history view (e.g. Close Sidebar / Conversations) is already visible!
  const hasComposerOrNew =
    Boolean(findChatComposerElement(beforeUi, adapter.composerLabels)) ||
    newChatSpecs.some((s) => findMatchingElement(beforeUi, s).length > 0) ||
    historySpecs.some((s) => findMatchingElement(beforeUi, s).length > 0) ||
    (beforeUi.elements || []).some((e) => {
      const lbl = elementLabel(e);
      return /^(close sidebar|conversations|new conversation|new session|session history|search sessions)$/i.test(lbl);
    });

  if (!hasComposerOrNew && ensurePanelSpecs.length > 0) {
    const openedPanel = await tryClickSpecs(deps, pid, windowId, ensurePanelSpecs, beforeUi);
    if (openedPanel.clicked) {
      await deps.sleep(450);
      beforeUi = await deps.inspectUI(pid, windowId, true).catch(() => beforeUi);
    }
  }

  // === ACTION: NEW CHAT ===
  if (action === 'new-chat') {
    const beforeTitle = getCurrentActiveChatTitle(beforeUi, adapter, activePanel);
    const beforeRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));
    const beforeComposer = findChatComposerElement(beforeUi, adapter.composerLabels);
    const beforeChat = extractChatContent(beforeRead.text || '', beforeUi, adapter, {
      excludeComposerValue: beforeComposer?.value,
    });
    const beforeTabs = adapter.id === 'vscode' ? detectVscodeClaudeTabs(beforeUi, activePanel) : [];
    const beforeActiveTab = beforeTabs.find((t) => t.active) || null;

    let clickRes = await tryClickSpecs(deps, pid, windowId, newChatSpecs, beforeUi);
    if (clickRes.refused) {
      return makeRefusal(
        'clicking New Chat',
        clickRes.error || `Refused clicking New Chat: target ${app} lost focus (${clickRes.reason || 'focus_lost'}).`,
        clickRes.focus || focus,
      );
    }
    if (!clickRes.clicked) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        focus,
        error: `Could not find ${adapter.displayName}'s New Chat button inside "${beforeUi.windowTitle || app}". Make sure its AI chat panel is open.`,
      };
    }

    await deps.sleep(500);
    let postFocus = await deps.verifyFocus(pid, windowId).catch(() => focus);
    let afterUi = await deps.inspectUI(pid, windowId, true).catch(() => ({ elements: [] }));
    let afterTitle = adapter.getActiveChatTitle ? adapter.getActiveChatTitle(afterUi) : '';
    let afterRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));
    let afterComposer = findChatComposerElement(afterUi, adapter.composerLabels);

    const checkNewChatVerified = () => {
      const focusOk = postFocus?.verified !== false && postFocus?.focused !== false;
      const afterChat = extractChatContent(afterRead.text || '', afterUi, adapter, {
        excludeComposerValue: afterComposer?.value,
      });
      const afterTabs = adapter.id === 'vscode' ? detectVscodeClaudeTabs(afterUi, activePanel) : [];
      const afterActiveTab = afterTabs.find((t) => t.active) || null;
      const newTabOpened = Boolean(
        adapter.id === 'vscode' &&
          (afterTabs.length > beforeTabs.length ||
            (afterActiveTab?.untitled && !beforeActiveTab?.untitled)),
      );

      const hadNamedChat = Boolean(
        beforeTitle && !/^(new\s+(chat|session|conversation|thread)|claude code|codex|cursor|conductor)$/i.test(beforeTitle),
      );
      const titleChanged = Boolean(beforeTitle && afterTitle !== beforeTitle);
      const beforeLen = beforeChat.text.trim().length;
      const afterLen = afterChat.text.trim().length;
      // Only treat text change as clearing a chat when real chat content (excluding chrome!) substantially cleared
      const chatClearedOrReplaced = beforeLen > 120 && (afterLen < beforeLen * 0.5 || afterLen < 80);
      const textChanged = Boolean(beforeChat.hasChatContent && afterChat.text !== beforeChat.text);
      const composerReady = Boolean(afterComposer && (!afterComposer.value || afterComposer.value.trim() === ''));
      const composerChanged = Boolean(beforeComposer?.value && afterComposer && afterComposer.value !== beforeComposer.value);

      // Ground-truth: if the screen genuinely transitioned to a new chat (title/tab/transcript cleared),
      // do not falsely report failure just because another app grabbed focus after the click!
      if (hadNamedChat) {
        return { focusOk, verified: titleChanged || chatClearedOrReplaced || newTabOpened, titleChanged };
      }
      if (beforeLen > 80) {
        return { focusOk, verified: titleChanged || textChanged || composerChanged || newTabOpened, titleChanged };
      }
      return {
        focusOk,
        verified: newTabOpened || titleChanged || textChanged || composerChanged || (focusOk && composerReady),
        titleChanged,
      };
    };

    let check = checkNewChatVerified();
    // If a popover/history dropdown was open, the first click only dismissed the popover — click New Chat once more!
    if (!check.verified && check.focusOk) {
      const retryClick = await tryClickSpecs(deps, pid, windowId, newChatSpecs, afterUi);
      if (retryClick.refused) {
        return makeRefusal(
          'retrying New Chat',
          retryClick.error || `Refused retrying New Chat: target ${app} lost focus (${retryClick.reason || 'focus_lost'}).`,
          retryClick.focus || postFocus,
        );
      }
      if (retryClick.clicked) {
        clickRes = retryClick;
        await deps.sleep(550);
        postFocus = await deps.verifyFocus(pid, windowId).catch(() => focus);
        afterUi = await deps.inspectUI(pid, windowId, true).catch(() => afterUi);
        afterTitle = adapter.getActiveChatTitle ? adapter.getActiveChatTitle(afterUi) : '';
        afterRead = await deps.readText(pid, app, windowId).catch(() => afterRead);
        afterComposer = findChatComposerElement(afterUi, adapter.composerLabels);
        check = checkNewChatVerified();
      }
    }

    if (!check.verified) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        buttonClicked: clickRes.label,
        method: clickRes.method,
        focus: postFocus,
        error: !check.focusOk
          ? `Window focus drifted away from ${app} while opening a new chat.`
          : `Clicked "${clickRes.label || 'New Chat'}" in ${adapter.displayName}, but the previous chat is still open (new chat could not be verified).`,
      };
    }

    const finalNewChatTitle = getCurrentActiveChatTitle(afterUi, adapter, activePanel);
    return {
      ok: true,
      verified: true,
      action,
      adapter: adapter.id,
      panel: activePanel,
      windowId,
      app,
      selectedChat: finalNewChatTitle || undefined,
      buttonClicked: clickRes.label || 'New Chat',
      method: clickRes.method,
      detail: check.titleChanged
        ? `Started a new chat in ${adapter.displayName} (was "${beforeTitle}")`
        : `Clicked "${clickRes.label || 'New Chat'}" and verified new chat opened in ${adapter.displayName}`,
      focus: postFocus,
    };
  }

  // === ACTION: LIST CHATS (OLD CHATS / HISTORY) ===
  if (action === 'list-chats') {
    let clickRes = { clicked: false, label: '', method: '' };
    let afterUi = beforeUi;
    let baselineUi = beforeUi;

    const isAntigravitySidebarVisible = (uiTree) => {
      if (adapter.id !== 'antigravity') return false;
      const els = uiTree?.elements || [];
      if (
        els.some((e) => {
          const lbl = elementLabel(e);
          return (
            (e.role === 'AXButton' && /^(?:conversations|close sidebar)$/i.test(lbl)) ||
            ((e.role === 'AXTextField' || e.subrole === 'AXSearchField') && /search conversations/i.test(lbl))
          );
        })
      ) {
        return true;
      }
      // Antigravity Agent Manager / multi-window: left sidebar is already open when multiple chat rows/links exist in sidebarRegion
      if (adapter.sidebarRegion) {
        const leftChats = extractChatItems({ elements: [] }, uiTree, {
          region: adapter.sidebarRegion,
          excludePredicate: (_raw, el) => /^conversation\s*:/i.test(elementLabel(el)),
        });
        if (leftChats.chats.length >= 2) return true;
      }
      return false;
    };

    const sidebarAlreadyOpen = isAntigravitySidebarVisible(beforeUi);

    // First try clicking the app's explicit History / Past Conversations button
    if (historySpecs.length > 0 && !sidebarAlreadyOpen) {
      clickRes = await tryClickSpecs(deps, pid, windowId, historySpecs, beforeUi);
      if (clickRes.clicked) {
        await deps.sleep(500);
        afterUi = await deps.inspectUI(pid, windowId, true).catch(() => beforeUi);
      }
    }

    const postFocus = await deps.verifyFocus(pid, windowId).catch(() => focus);
    const focusStillGood = postFocus?.verified !== false && postFocus?.focused !== false;

    const excludeHeaderDropdown = (_raw, el) => /^conversation\s*:/i.test(elementLabel(el));

    let extracted = extractChatItems(sidebarAlreadyOpen ? { elements: [] } : baselineUi, afterUi, {
      region: adapter.historyRegion,
      excludePredicate: excludeHeaderDropdown,
    });

    // Support Antigravity Agent Manager left sidebar & always-visible sidebars
    if (extracted.chats.length === 0 && adapter.sidebarRegion) {
      extracted = extractChatItems(sidebarAlreadyOpen ? { elements: [] } : baselineUi, afterUi, {
        region: adapter.sidebarRegion,
        excludePredicate: excludeHeaderDropdown,
      });
    }
    if (extracted.chats.length === 0 && (adapter.sidebarAlwaysVisible || sidebarAlreadyOpen)) {
      extracted = extractChatItems({ elements: [] }, afterUi, {
        region: adapter.sidebarRegion || adapter.historyRegion,
        excludePredicate: excludeHeaderDropdown,
      });
    }
    if (extracted.chats.length === 0 && clickRes.clicked && /toggle sidebar/i.test(clickRes.label || '')) {
      // Sidebar may have already been open and got toggled closed -> toggle it right back open!
      await tryClickSpecs(deps, pid, windowId, historySpecs, afterUi);
      await deps.sleep(450);
      const reopenedUi = await deps.inspectUI(pid, windowId, true).catch(() => afterUi);
      extracted = extractChatItems(afterUi, reopenedUi, {
        region: adapter.historyRegion,
        excludePredicate: excludeHeaderDropdown,
      });
      if (extracted.chats.length === 0 && adapter.sidebarRegion) {
        extracted = extractChatItems(afterUi, reopenedUi, {
          region: adapter.sidebarRegion,
          excludePredicate: excludeHeaderDropdown,
        });
      }
      afterUi = reopenedUi;
    }
    if (extracted.chats.length === 0 && clickRes.clicked) {
      // Final wider scan in case history popover opened outside default historyRegion
      extracted = extractChatItems(baselineUi, afterUi, {
        excludePredicate: excludeHeaderDropdown,
      });
    }

    const historyVisible = Boolean(
      focusStillGood &&
        (extracted.chats.length > 0 || (clickRes.clicked && extracted.newlyAppearedCount > 0)),
    );

    if (!focusStillGood) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        focus: postFocus,
        error: `Window focus drifted away from ${app} while opening chat history.`,
      };
    }

    if (!clickRes.clicked && !adapter.sidebarAlwaysVisible && extracted.chats.length === 0) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        focus: postFocus,
        historyVisible: false,
        chats: [],
        error: `Could not find ${adapter.displayName}'s Chat History button inside "${beforeUi.windowTitle || app}".`,
      };
    }

    if (!historyVisible) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        buttonClicked: clickRes.label || undefined,
        method: clickRes.method || undefined,
        focus: postFocus,
        historyVisible: false,
        chats: [],
        error: `Opened history trigger in ${adapter.displayName}, but no chat history list appeared on screen.`,
      };
    }

    return {
      ok: true,
      verified: true,
      action,
      adapter: adapter.id,
      panel: activePanel,
      windowId,
      app,
      buttonClicked: clickRes.label || undefined,
      method: clickRes.method || 'sidebar',
      historyVisible: true,
      chats: extracted.chats,
      detail:
        extracted.chats.length > 0
          ? `Found ${extracted.chats.length} past ${extracted.chats.length === 1 ? 'chat' : 'chats'} in ${adapter.displayName}`
          : `Opened chat history in ${adapter.displayName}`,
      focus: postFocus,
    };
  }

  // === ACTION: SWITCH CHAT ===
  if (action === 'switch-chat') {
    const wantedTitle = normalizeLabel(chatTitle);
    const wantedIdx = typeof chatIndex === 'number' && Number.isInteger(chatIndex) && chatIndex >= 0 ? chatIndex : -1;
    if (!wantedTitle && wantedIdx < 0) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        focus,
        error: 'Select a chat from history to switch to.',
      };
    }

    const beforeTitle = getCurrentActiveChatTitle(beforeUi, adapter, activePanel);
    const beforeRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));

    // 1. If the target chat is ALREADY active, verify and return immediately without extra clicks!
    if (wantedTitle && beforeTitle && chatTitlesMatch(wantedTitle, beforeTitle)) {
      const activeWsMismatch = detectConversationWorkspaceMismatch({
        rawText: beforeRead.text || '',
        ui: beforeUi,
        windowProjectPath: intendedRepo || windowProjectPath || '',
        windowTitle: beforeUi?.windowTitle || windowTitle || '',
      });
      return {
        ok: true,
        verified: true,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        selectedChat: beforeTitle,
        method: 'already_active',
        ...(activeWsMismatch.mismatch
          ? {
              workspaceMismatch: true,
              workspaceMismatchReason: activeWsMismatch.reason,
              conversationWorkspace: activeWsMismatch.conversationWorkspace,
            }
          : {}),
        replyText: beforeRead.text || '',
        detail: `${adapter.displayName} is already on "${beforeTitle}"`,
        focus,
      };
    }

    // 2. For VS Code with open Claude tabs, switch directly via the tab strip before falling back to history!
    const openClaudeTabs = adapter.id === 'vscode' ? detectVscodeClaudeTabs(beforeUi, activePanel) : [];
    if (wantedTitle && openClaudeTabs.length > 0) {
      const matchedTab =
        openClaudeTabs.find((t) => t.title.toLowerCase() === wantedTitle.toLowerCase()) ||
        openClaudeTabs.find((t) => chatTitlesMatch(wantedTitle, t.title));
      if (matchedTab) {
        if (matchedTab.active) {
          return {
            ok: true,
            verified: true,
            action,
            adapter: adapter.id,
            panel: activePanel,
            windowId,
            app,
            selectedChat: matchedTab.title,
            availableChats: openClaudeTabs.map((t) => t.title),
            method: 'already_active',
            replyText: beforeRead.text || '',
            detail: `${adapter.displayName} is already on "${matchedTab.title}"`,
            focus,
          };
        }
        const preTabRefusal = await assertFocusBeforeInput(`switching to Claude tab "${matchedTab.title}"`);
        if (preTabRefusal) return preTabRefusal;
        const safeTabX = matchedTab.x + Math.min(matchedTab.width * 0.35, Math.max(16, matchedTab.width - 34));
        const safeTabY = matchedTab.y + matchedTab.height * 0.5;
        const tabClickRes = await deps.mouseClick(safeTabX, safeTabY, inputTarget);
        if (tabClickRes?.refused || tabClickRes?.clicked === false) {
          return makeRefusal(
            `switching to Claude tab "${matchedTab.title}"`,
            tabClickRes?.error || `Refused clicking Claude tab "${matchedTab.title}" in ${app}.`,
          );
        }
        await deps.sleep(350);
        const postFocus = await deps.verifyFocus(pid, windowId).catch(() => focus);
        const afterUi = await deps.inspectUI(pid, windowId, true).catch(() => ({ elements: [] }));
        const afterTitle = getCurrentActiveChatTitle(afterUi, adapter, activePanel);
        const afterRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));
        const focusOk = postFocus?.verified !== false && postFocus?.focused !== false;
        const matchedAfter = Boolean(afterTitle && chatTitlesMatch(wantedTitle, afterTitle));
        if (!focusOk || !matchedAfter) {
          return {
            ok: false,
            verified: false,
            refused: true,
            reason: 'tab_switch_failed',
            action,
            adapter: adapter.id,
            panel: activePanel,
            windowId,
            app,
            expectedChat: wantedTitle,
            actualChat: afterTitle || beforeTitle || undefined,
            selectedChat: afterTitle || beforeTitle || undefined,
            availableChats: openClaudeTabs.map((t) => t.title),
            focus: postFocus,
            error: `Clicked Claude tab "${matchedTab.title}" in ${app}, but active chat is "${afterTitle || beforeTitle || 'unknown'}" (expected "${wantedTitle}").`,
          };
        }
        return {
          ok: true,
          verified: true,
          action,
          adapter: adapter.id,
          panel: activePanel,
          windowId,
          app,
          selectedChat: afterTitle,
          availableChats: openClaudeTabs.map((t) => t.title),
          buttonClicked: matchedTab.title,
          method: 'tab_click',
          replyText: afterRead.text || '',
          detail: `Switched ${adapter.displayName} to "${afterTitle}"`,
          focus: postFocus,
        };
      }
    }

    // Exclude only the active chat's own header dropdown ("Conversation: ...") or active-title rename button —
    // NEVER blindly exclude valid top-of-list history rows at ry < 0.15!
    const notHeaderTitle = (raw, el) => {
      const lbl = normalizeLabel(raw || elementLabel(el));
      if (/^conversation\s*:/i.test(lbl)) return true;
      if (adapter.sidebarAlwaysVisible) return false;
      if (beforeTitle && el.role === 'AXButton') {
        const ry = beforeUi?.windowHeight > 0 ? (el.y - beforeUi.windowY) / beforeUi.windowHeight : 0;
        if (ry < 0.14 && chatTitlesMatch(beforeTitle, lbl)) return true;
      }
      return false;
    };

    const normalizeLooseChat = (s) =>
      normalizeLabel(s)
        .replace(/^[•·▪◦●\-\s]+/, '')
        .replace(/^(?:running|idle|working|active)\s*[·:\-–—]\s*/i, '')
        .replace(/\s*[·•]\s*(?:just\s+now|\d+\s*(?:s|m|h|d|min|mins|hr|hrs|day|days)\s+ago)$/i, '')
        .trim();

    const findTarget = (items) => {
      if (wantedTitle) {
        const wantedLower = wantedTitle.toLowerCase();
        const exact = items.find((c) => c.title.toLowerCase() === wantedLower);
        if (exact) return exact;
        const matched = items.find((c) => chatTitlesMatch(wantedTitle, c.title));
        if (matched) return matched;
        const looseMatched = items.find((c) => chatTitlesMatch(wantedTitle, normalizeLooseChat(c.title)));
        if (looseMatched) return looseMatched;
        if (wantedLower.length >= 8) {
          const containing = items
            .filter((c) => c.title.toLowerCase().includes(wantedLower))
            .sort((a, b) => a.title.length - b.title.length);
          if (containing.length > 0) return containing[0];
        }
      }
      if (wantedIdx >= 0 && wantedIdx < items.length) return items[wantedIdx];
      return null;
    };

    const scanUiForTarget = (baseline, uiTree) => {
      const seenItems = [];
      const seenKey = new Set();
      const collect = (res) => {
        for (const c of res.chats) {
          const k = c.title.toLowerCase();
          if (!seenKey.has(k)) {
            seenKey.add(k);
            seenItems.push(c);
          }
        }
        return findTarget(res.chats);
      };

      // 1. Primary historyRegion (prefer newly appeared when baseline is non-empty, then all candidates)
      let hit = collect(
        extractChatItems(baseline, uiTree, {
          region: adapter.historyRegion,
          excludePredicate: notHeaderTitle,
          maxItems: 80,
        }),
      );
      if (hit) return { target: hit, items: seenItems };

      // 2. Sidebar region (e.g. Antigravity Agent Manager left sidebar / Conductor / Claude / Codex)
      if (adapter.sidebarRegion) {
        hit = collect(
          extractChatItems(baseline, uiTree, {
            region: adapter.sidebarRegion,
            excludePredicate: notHeaderTitle,
            includeAllCandidates: true,
            maxItems: 80,
          }),
        );
        if (hit) return { target: hit, items: seenItems };
      }

      // 3. All visible items in historyRegion (catches items that were ALREADY in beforeUi so not marked isNew!)
      hit = collect(
        extractChatItems({ elements: [] }, uiTree, {
          region: adapter.historyRegion,
          excludePredicate: notHeaderTitle,
          includeAllCandidates: true,
          maxItems: 80,
        }),
      );
      if (hit) return { target: hit, items: seenItems };

      // 4. Full-window search (including AXStaticText fallback for custom DOM rows)
      hit = collect(
        extractChatItems({ elements: [] }, uiTree, {
          excludePredicate: notHeaderTitle,
          includeAllCandidates: true,
          allowStaticTextFallback: true,
          maxItems: 80,
        }),
      );
      return { target: hit, items: seenItems };
    };

    let uiWithHistory = beforeUi;
    // Phase A: ALWAYS check if the target chat is ALREADY visible in beforeUi first
    // (e.g., list-chats just left Antigravity's sidebar open, or Agent Manager's left sidebar is open!).
    const preScan = scanUiForTarget({ elements: [] }, beforeUi);
    let currentItems = preScan.items;
    let targetItem = preScan.target;

    // Phase B: If not already visible, open history via historySpecs (and recover if Toggle Sidebar closed an open sidebar)
    if (!targetItem && historySpecs.length > 0) {
      const triedSpecs = new Set();
      const attemptOpenAndScan = async (specsToTry, baseUi) => {
        const openedHist = await tryClickSpecs(deps, pid, windowId, specsToTry, baseUi);
        if (!openedHist.clicked) return { openedHist, ui: baseUi, scan: { target: null, items: [] } };
        await deps.sleep(500);
        const nextUi = await deps.inspectUI(pid, windowId, true).catch(() => baseUi);
        const scan = scanUiForTarget(baseUi, nextUi);
        return { openedHist, ui: nextUi, scan };
      };

      let firstTry = await attemptOpenAndScan(historySpecs, beforeUi);
      if (firstTry.openedHist.clicked) {
        triedSpecs.add((firstTry.openedHist.label || '').toLowerCase());
        uiWithHistory = firstTry.ui;
        if (firstTry.scan.items.length > 0) currentItems = firstTry.scan.items;
        targetItem = firstTry.scan.target;

        // If clicking Toggle Sidebar closed an already-open sidebar (0 items / target still missing), toggle it back open!
        if (!targetItem && /toggle sidebar/i.test(firstTry.openedHist.label || '')) {
          const reopenTry = await attemptOpenAndScan(historySpecs, uiWithHistory);
          if (reopenTry.openedHist.clicked) {
            uiWithHistory = reopenTry.ui;
            if (reopenTry.scan.items.length > 0) currentItems = reopenTry.scan.items;
            targetItem = reopenTry.scan.target;
          }
        }

        // If still not found and adapter has another distinct history trigger (e.g. Search Conversations / Conversation: dropdown), try it!
        if (!targetItem && historySpecs.length > 1) {
          const remainingSpecs = historySpecs.filter((sp) => {
            const labels = [...(sp.exactLabels || []), ...(sp.containsLabels || [])].map((s) => s.toLowerCase());
            return !labels.some((l) => triedSpecs.has(l));
          });
          if (remainingSpecs.length > 0) {
            const secondTry = await attemptOpenAndScan(remainingSpecs, uiWithHistory);
            if (secondTry.openedHist.clicked) {
              uiWithHistory = secondTry.ui;
              if (secondTry.scan.items.length > 0) currentItems = secondTry.scan.items;
              targetItem = secondTry.scan.target;
            }
          }
        }
      }
    }

    let clickRes = { clicked: false, label: '', method: '' };
    const clickTargetChat = async (preferAxPress) => {
      if (preferAxPress && (targetItem?.title || wantedTitle)) {
        const axRes = await deps
          .clickElement(pid, windowId, {
            roles: targetItem?.role ? [targetItem.role] : ['AXLink', 'AXButton', 'AXRow', 'AXMenuItem'],
            containsLabels: [targetItem?.title || wantedTitle],
            forceMouseClick: false,
          })
          .catch(() => ({ clicked: false }));
        if (axRes?.clicked) return axRes;
      }
      if (targetItem && typeof targetItem.x === 'number' && typeof targetItem.y === 'number') {
        const focusRefusal = await assertFocusBeforeInput('clicking chat row');
        if (focusRefusal) return { clicked: false, refused: true, refusalResponse: focusRefusal };
        // Click slightly toward the left side of the row text (avoiding right-side hover Archive/More buttons!)
        const safeX =
          targetItem.width && targetItem.width > 120
            ? Math.round(targetItem.x - targetItem.width * 0.22)
            : targetItem.x;
        const mRes = await deps.mouseClick(safeX, targetItem.y, inputTarget);
        return { ...mRes, label: targetItem.title };
      }
      if (wantedTitle) {
        return deps
          .clickElement(pid, windowId, {
            containsLabels: [wantedTitle],
            forceMouseClick: true,
          })
          .catch(() => ({ clicked: false }));
      }
      return { clicked: false };
    };

    // For AXLink items (e.g. Antigravity sidebar links), AXPress invokes the DOM link click directly;
    // for popover buttons (e.g. VS Code Claude session list), mouseClick at row coords works instantly.
    const preferAxFirst = targetItem?.role === 'AXLink';
    clickRes = await clickTargetChat(preferAxFirst);

    if (clickRes?.refused) {
      return (
        clickRes.refusalResponse ||
        makeRefusal('switching chat', clickRes.error || `Refused clicking chat: focus left ${app}.`)
      );
    }

    if (!clickRes.clicked) {
      const avail = Array.from(
        new Set([...openClaudeTabs.map((t) => t.title), ...currentItems.map((c) => c.title)].filter(Boolean)),
      );
      return {
        ok: false,
        verified: false,
        refused: true,
        reason: 'requested_chat_not_found',
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        expectedChat: wantedTitle || undefined,
        actualChat: beforeTitle || undefined,
        selectedChat: beforeTitle || undefined,
        ...(avail.length > 0 ? { availableChats: avail } : {}),
        focus,
        error: `Could not locate chat "${wantedTitle || `#${wantedIdx + 1}`}" inside ${adapter.displayName}'s history list.`,
      };
    }

    await deps.sleep(600);
    let postFocus = await deps.verifyFocus(pid, windowId).catch(() => focus);
    let afterUi = await deps.inspectUI(pid, windowId, true).catch(() => ({ elements: [] }));
    let afterTitle = getCurrentActiveChatTitle(afterUi, adapter, activePanel);
    let afterRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));

    const chosenLabel = targetItem?.title || wantedTitle || clickRes.label || 'selected chat';
    const checkSwitched = () => {
      const focusOk = postFocus?.verified !== false && postFocus?.focused !== false;
      const expectedCheck = wantedTitle || chosenLabel;
      const titleMatchesChosen = Boolean(afterTitle && chatTitlesMatch(expectedCheck, afterTitle));
      const titleChanged = Boolean(afterTitle && afterTitle !== beforeTitle);
      const beforeNorm = (beforeRead.text || '').trim();
      const afterNorm = (afterRead.text || '').trim();
      const textChanged = Boolean(afterNorm && afterNorm !== beforeNorm);
      if (wantedTitle) {
        // Strict verification: if active title is observable, it MUST match wantedTitle!
        if (afterTitle) {
          return { focusOk, verified: focusOk && titleMatchesChosen, mismatch: !titleMatchesChosen };
        }
        return {
          focusOk,
          verified: focusOk && Boolean(targetItem && chatTitlesMatch(wantedTitle, targetItem.title) && textChanged),
          mismatch: false,
        };
      }
      return {
        focusOk,
        verified: focusOk && (titleMatchesChosen || titleChanged || textChanged),
        mismatch: false,
      };
    };

    let sw = checkSwitched();
    // If first click method didn't switch (e.g. first click focused webview or hovered row), retry with alternate click method!
    if (!sw.verified && sw.focusOk) {
      const retryClick = await clickTargetChat(!preferAxFirst);
      if (retryClick?.clicked) {
        clickRes = retryClick;
        await deps.sleep(650);
        postFocus = await deps.verifyFocus(pid, windowId).catch(() => focus);
        afterUi = await deps.inspectUI(pid, windowId, true).catch(() => afterUi);
        afterTitle = getCurrentActiveChatTitle(afterUi, adapter, activePanel);
        afterRead = await deps.readText(pid, app, windowId).catch(() => afterRead);
        sw = checkSwitched();
      }
    }

    // If Antigravity's sidebar overlay is still open after switching, close it so the active chat title & content are visible
    if (adapter.id === 'antigravity') {
      const closeSidebarBtn = (afterUi.elements || []).find(
        (e) => e.role === 'AXButton' && /^close sidebar$/i.test(elementLabel(e)),
      );
      if (closeSidebarBtn) {
        const sidebarRefusal = await assertFocusBeforeInput('closing sidebar');
        if (!sidebarRefusal) {
          await deps
            .mouseClick(
              closeSidebarBtn.x + closeSidebarBtn.width * 0.5,
              closeSidebarBtn.y + closeSidebarBtn.height * 0.5,
              inputTarget,
            )
            .catch(() => undefined);
          await deps.sleep(350);
          afterUi = await deps.inspectUI(pid, windowId, true).catch(() => afterUi);
          afterTitle = getCurrentActiveChatTitle(afterUi, adapter, activePanel);
          afterRead = await deps.readText(pid, app, windowId).catch(() => afterRead);
          sw = checkSwitched();
        }
      }
    }

    if (!sw.verified) {
      return {
        ok: false,
        verified: false,
        refused: true,
        reason: sw.mismatch ? 'chat_mismatch' : 'chat_switch_failed',
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        expectedChat: wantedTitle || chosenLabel,
        actualChat: afterTitle || beforeTitle || undefined,
        selectedChat: afterTitle || beforeTitle || undefined,
        focus: postFocus,
        error: sw.mismatch
          ? `Clicked "${chosenLabel}" in ${adapter.displayName}, but active chat is "${afterTitle}" (expected "${wantedTitle || chosenLabel}").`
          : `Clicked "${chosenLabel}" in ${adapter.displayName}, but could not verify that the chat switched.`,
      };
    }

    const afterWsMismatch = detectConversationWorkspaceMismatch({
      rawText: afterRead.text || '',
      ui: afterUi,
      windowProjectPath: intendedRepo || windowProjectPath || '',
      windowTitle: afterUi?.windowTitle || windowTitle || '',
    });

    return {
      ok: true,
      verified: true,
      action,
      adapter: adapter.id,
      panel: activePanel,
      windowId,
      app,
      selectedChat: afterTitle || chosenLabel,
      buttonClicked: chosenLabel,
      method: clickRes.method,
      ...(afterWsMismatch.mismatch
        ? {
            workspaceMismatch: true,
            workspaceMismatchReason: afterWsMismatch.reason,
            conversationWorkspace: afterWsMismatch.conversationWorkspace,
          }
        : {}),
      replyText: afterRead.text || '',
      detail: `Switched ${adapter.displayName} to "${afterTitle || chosenLabel}"`,
      focus: postFocus,
    };
  }

  // === ACTION: SEND MESSAGE ===
  if (action === 'send-message') {
    const rawCleanMsg = String(message || '').trim();
    const cleanMsg = rawCleanMsg
      ? stripRoutingPreamble(rawCleanMsg, {
          targetWindowTitle: beforeUi?.windowTitle || '',
        }).text
      : '';
    const validMediaPaths = Array.isArray(mediaPaths)
      ? mediaPaths.filter((p) => typeof p === 'string' && p.trim().length > 0 && fs.existsSync(p.trim())).map((p) => p.trim())
      : [];
    if (!cleanMsg && validMediaPaths.length === 0) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        focus,
        error: 'Message text or media attachment is required.',
      };
    }

    let beforeRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));
    let initialComposer = findChatComposerElement(beforeUi, adapter.composerLabels);
    let beforeChat = extractChatContent(beforeRead.text || '', beforeUi, adapter, {
      excludeComposerValue: initialComposer?.value,
    });

    // Multi-tab Claude routing in VS Code: never silently paste into an empty Untitled tab when real chat tabs exist.
    let claudeTabs = adapter.id === 'vscode' ? detectVscodeClaudeTabs(beforeUi, activePanel) : [];
    let activeTab = claudeTabs.find((t) => t.active) || null;
    let switchedFromTab = '';
    const requestedChatTitle = normalizeLabel(chatTitle);

    const activateClaudeTab = async (targetTab) => {
      const preTabRefusal = await assertFocusBeforeInput(`switching to Claude tab "${targetTab.title}"`);
      if (preTabRefusal) return { switched: false, refusal: preTabRefusal };
      // Click safely on the left side of the tab title (avoiding the right-side close '×' button)
      const safeTabX = targetTab.x + Math.min(targetTab.width * 0.35, Math.max(16, targetTab.width - 34));
      const safeTabY = targetTab.y + targetTab.height * 0.5;
      const tabClickRes = await deps.mouseClick(safeTabX, safeTabY, inputTarget);
      if (tabClickRes?.refused || tabClickRes?.clicked === false) {
        return {
          switched: false,
          refusal: makeRefusal(
            `switching to Claude tab "${targetTab.title}"`,
            tabClickRes?.error || `Refused clicking Claude tab "${targetTab.title}" in ${app}.`,
          ),
        };
      }
      await deps.sleep(350);
      const refreshedUi = await deps.inspectUI(pid, windowId, true).catch(() => beforeUi);
      const refreshedTabs = detectVscodeClaudeTabs(refreshedUi, activePanel);
      const refreshedActive = refreshedTabs.find((t) => t.active) || null;
      const headerTitle = adapter.getActiveChatTitle ? adapter.getActiveChatTitle(refreshedUi) : '';
      const switched = Boolean(
        (refreshedActive && chatTitlesMatch(targetTab.title, refreshedActive.title)) ||
          (headerTitle && chatTitlesMatch(targetTab.title, headerTitle)),
      );
      if (switched) {
        beforeUi = refreshedUi;
        beforeRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));
        initialComposer = findChatComposerElement(beforeUi, adapter.composerLabels);
        beforeChat = extractChatContent(beforeRead.text || '', beforeUi, adapter, {
          excludeComposerValue: initialComposer?.value,
        });
        claudeTabs = refreshedTabs;
        activeTab = refreshedActive || targetTab;
      }
      return { switched, refreshedTabs };
    };

    if (adapter.id === 'vscode' && claudeTabs.length > 0) {
      if (requestedChatTitle) {
        const matchedTab =
          claudeTabs.find((t) => t.title.toLowerCase() === requestedChatTitle.toLowerCase()) ||
          claudeTabs.find((t) => chatTitlesMatch(requestedChatTitle, t.title));
        if (!matchedTab) {
          return {
            ok: false,
            verified: false,
            delivered: false,
            refused: true,
            action,
            adapter: adapter.id,
            panel: activePanel,
            windowId,
            app,
            reason: 'requested_chat_not_found',
            expectedChat: requestedChatTitle,
            actualChat: activeTab?.title || undefined,
            selectedChat: activeTab?.title || undefined,
            availableChats: claudeTabs.map((t) => t.title),
            focus,
            error: `Could not find requested Claude tab "${requestedChatTitle}" in ${app}. Open Claude tabs: ${claudeTabs.map((t) => `"${t.title}"`).join(', ')}.`,
          };
        }
        if (!matchedTab.active) {
          const prevTitle = activeTab?.title || '';
          const tabRes = await activateClaudeTab(matchedTab);
          if (tabRes.refusal) return tabRes.refusal;
          if (!tabRes.switched) {
            return {
              ok: false,
              verified: false,
              delivered: false,
              refused: true,
              action,
              adapter: adapter.id,
              panel: activePanel,
              windowId,
              app,
              reason: 'tab_switch_failed',
              expectedChat: requestedChatTitle,
              actualChat: prevTitle || undefined,
              selectedChat: prevTitle || undefined,
              availableChats: claudeTabs.map((t) => t.title),
              focus,
              error: `Clicked Claude tab "${matchedTab.title}" in ${app}, but could not verify that it became active.`,
            };
          }
          switchedFromTab = prevTitle;
        }
      } else if (!allowUntitled && activeTab?.untitled && !beforeChat.hasChatContent) {
        const namedTabs = claudeTabs.filter((t) => !t.untitled);
        if (namedTabs.length === 1) {
          const prevTitle = activeTab.title;
          const tabRes = await activateClaudeTab(namedTabs[0]);
          if (tabRes.refusal) return tabRes.refusal;
          if (!tabRes.switched) {
            return {
              ok: false,
              verified: false,
              delivered: false,
              refused: true,
              action,
              adapter: adapter.id,
              panel: activePanel,
              windowId,
              app,
              reason: 'tab_switch_failed',
              selectedChat: prevTitle,
              availableChats: claudeTabs.map((t) => t.title),
              focus,
              error: `Active tab in ${app} is an empty Untitled tab ("${prevTitle}"). Tried switching to "${namedTabs[0].title}" but could not verify the switch; refused to paste into the empty Untitled tab.`,
            };
          }
          switchedFromTab = prevTitle;
        } else if (namedTabs.length > 1) {
          return {
            ok: false,
            verified: false,
            delivered: false,
            refused: true,
            action,
            adapter: adapter.id,
            panel: activePanel,
            windowId,
            app,
            reason: 'ambiguous_claude_tabs',
            selectedChat: activeTab.title,
            availableChats: claudeTabs.map((t) => t.title),
            focus,
            error: `Active tab in ${app} is an empty Untitled tab ("${activeTab.title}"), and multiple named Claude tabs are open (${namedTabs.map((t) => `"${t.title}"`).join(', ')}). Refused to silently paste into the empty Untitled tab — pass --chat "<title>" to pick a tab or --new-chat to use the Untitled tab.`,
          };
        }
      }
    } else if (requestedChatTitle) {
      // Non-tab chat switching (Antigravity, Cursor, Conductor, Claude, Codex, or VS Code session history):
      // switch-chat first and verify active chat title matches before touching the composer!
      const currentActiveTitle = getCurrentActiveChatTitle(beforeUi, adapter, activePanel);
      if (!chatTitlesMatch(requestedChatTitle, currentActiveTitle)) {
        const switchRes = await runIdeAction(
          {
            action: 'switch-chat',
            agentKind,
            pid,
            app,
            windowId,
            bundleId,
            panel: activePanel,
            chatTitle: requestedChatTitle,
            allowProjectMismatch: true,
          },
          deps,
        );
        const switchedOk = Boolean(
          switchRes?.ok &&
            switchRes?.verified &&
            switchRes?.selectedChat &&
            chatTitlesMatch(requestedChatTitle, switchRes.selectedChat),
        );
        if (!switchedOk) {
          return {
            ok: false,
            verified: false,
            delivered: false,
            refused: true,
            action,
            adapter: adapter.id,
            panel: activePanel,
            windowId,
            app,
            reason: switchRes?.reason || 'chat_mismatch',
            expectedChat: requestedChatTitle,
            actualChat: switchRes?.actualChat || switchRes?.selectedChat || currentActiveTitle || undefined,
            selectedChat: switchRes?.actualChat || switchRes?.selectedChat || currentActiveTitle || undefined,
            ...(switchRes?.availableChats ? { availableChats: switchRes.availableChats } : {}),
            focus: switchRes?.focus || focus,
            error:
              switchRes?.error ||
              `Refused to send: active chat "${switchRes?.actualChat || currentActiveTitle || 'unknown'}" in ${app} does not match requested chat "${requestedChatTitle}".`,
          };
        }
        switchedFromTab = currentActiveTitle || '';
        beforeUi = await deps.inspectUI(pid, windowId, true).catch(() => beforeUi);
        beforeRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));
        initialComposer = findChatComposerElement(beforeUi, adapter.composerLabels);
        beforeChat = extractChatContent(beforeRead.text || '', beforeUi, adapter, {
          excludeComposerValue: initialComposer?.value,
        });
      }
    }

    const selectedChatLabel = getCurrentActiveChatTitle(beforeUi, adapter, activePanel);

    // Final defense-in-depth active chat verification before touching composer or typing
    if (requestedChatTitle && (!selectedChatLabel || !chatTitlesMatch(requestedChatTitle, selectedChatLabel))) {
      return {
        ok: false,
        verified: false,
        delivered: false,
        refused: true,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        reason: 'chat_mismatch',
        expectedChat: requestedChatTitle,
        actualChat: selectedChatLabel || undefined,
        selectedChat: selectedChatLabel || undefined,
        ...(claudeTabs.length > 0 ? { availableChats: claudeTabs.map((t) => t.title) } : {}),
        focus,
        error: `Refused to send: active chat "${selectedChatLabel || 'unknown'}" in ${app} does not match requested chat "${requestedChatTitle}".`,
      };
    }

    // Cross-workspace conversation guard: NEVER send into a conversation showing
    // "This conversation is in a different workspace." or whose workspace doesn't match the window's folder
    // unless explicitly overridden with allowProjectMismatch: true.
    const sendWsMismatch = detectConversationWorkspaceMismatch({
      rawText: beforeRead.text || '',
      ui: beforeUi,
      windowProjectPath: intendedRepo || windowProjectPath || '',
      windowTitle: beforeUi?.windowTitle || windowTitle || '',
    });
    if (sendWsMismatch.mismatch && !allowProjectMismatch) {
      return {
        ok: false,
        verified: false,
        delivered: false,
        refused: true,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        reason: 'conversation_workspace_mismatch',
        selectedChat: selectedChatLabel || undefined,
        actualChat: selectedChatLabel || undefined,
        expectedRepo: intendedRepo || windowProjectPath || undefined,
        actualProjectPath: sendWsMismatch.conversationWorkspace || undefined,
        workspaceMismatch: true,
        workspaceMismatchReason: sendWsMismatch.reason,
        conversationWorkspace: sendWsMismatch.conversationWorkspace,
        focus,
        error:
          `Refused to send: active conversation${selectedChatLabel ? ` "${selectedChatLabel}"` : ''} in ${app} ` +
          `belongs to a different workspace${sendWsMismatch.conversationWorkspace ? ` ("${sendWsMismatch.conversationWorkspace}")` : ''}` +
          `${sendWsMismatch.bannerText ? ` (${sendWsMismatch.bannerText})` : ''}. ` +
          `Switch to a conversation in this window's workspace, pass --new-chat, or pass allowProjectMismatch: true to override.`,
      };
    }

    const chatDetailSuffix = selectedChatLabel
      ? ` (chat: "${selectedChatLabel}"${switchedFromTab ? `, switched from "${switchedFromTab}"` : ''})`
      : '';

    // Idempotency guard: if the message (or its first ~80 chars) is ALREADY in the target chat,
    // do NOT resend — report already delivered with full verified readback!
    if (cleanMsg && messageAlreadyInChat(beforeChat, cleanMsg)) {
      const deliveryCheck = buildDeliveryVerification({
        beforeChat,
        afterChat: beforeChat,
        afterUi: beforeUi,
        beforeUi: null,
        afterReadText: beforeRead.text || '',
        adapter,
        composer: initialComposer,
        message: cleanMsg,
        alreadyDelivered: true,
        queued: false,
      });
      return {
        ok: true,
        verified: true,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        delivered: true,
        alreadyDelivered: true,
        selectedChat: selectedChatLabel || undefined,
        ...(switchedFromTab ? { switchedFromTab } : {}),
        ...(claudeTabs.length > 1 ? { availableChats: claudeTabs.map((t) => t.title) } : {}),
        method: 'already_in_chat',
        messageCount: deliveryCheck.messageCount,
        messageAppearedOnce: deliveryCheck.messageAppearedOnce,
        duplicateDetected: deliveryCheck.duplicateDetected,
        agentStatus: deliveryCheck.agentStatus,
        agentWorking: deliveryCheck.agentWorking,
        chatTail: deliveryCheck.chatTail,
        deliveryCheck,
        replyText: beforeChat.text || '',
        detail: `Message is already present in ${adapter.displayName}${chatDetailSuffix} (${deliveryCheck.messageCount}x, agent ${deliveryCheck.agentStatus}) — skipped resend (already delivered).`,
        focus,
      };
    }

    const composer = findChatComposerElement(beforeUi, adapter.composerLabels);
    if (!composer) {
      return {
        ok: false,
        verified: false,
        delivered: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        reason: 'composer_not_found',
        selectedChat: selectedChatLabel || undefined,
        ...(switchedFromTab ? { switchedFromTab } : {}),
        ...(claudeTabs.length > 1 ? { availableChats: claudeTabs.map((t) => t.title) } : {}),
        focus,
        error: `Could not locate ${adapter.displayName}'s chat input box inside "${beforeUi.windowTitle || app}".`,
      };
    }

    // Focus the exact chat composer (never the code editor!) — re-check focus right before clicking!
    const preClickRefusal = await assertFocusBeforeInput('clicking chat composer');
    if (preClickRefusal) return preClickRefusal;

    const cx = composer.x + composer.width * 0.5;
    const cy = composer.y + composer.height * 0.5;
    const composerClickRes = await deps.mouseClick(cx, cy, inputTarget);
    if (composerClickRes?.refused || composerClickRes?.clicked === false) {
      return makeRefusal(
        'clicking chat composer',
        composerClickRes?.error || `Refused clicking chat composer in ${app} (${composerClickRes?.reason || 'focus_lost'}).`,
      );
    }
    await deps.sleep(140);

    // Inject attached media files via target-guarded native clipboard paste before typing text
    let pastedMediaCount = 0;
    if (validMediaPaths.length > 0 && typeof deps.pasteMedia === 'function') {
      for (const mp of validMediaPaths) {
        const prePasteRefusal = await assertFocusBeforeInput('pasting media');
        if (prePasteRefusal) return prePasteRefusal;
        const pasteRes = await deps.pasteMedia(mp, inputTarget).catch((err) => ({
          pasted: false,
          refused: true,
          error: err instanceof Error ? err.message : String(err),
        }));
        if (pasteRes?.refused) {
          return makeRefusal(
            'pasting media',
            pasteRes.error || `Refused pasting media into ${app} (${pasteRes.reason || 'focus_lost'}).`,
          );
        }
        if (pasteRes?.pasted) pastedMediaCount += 1;
        await deps.sleep(350);
      }
    }

    // Anti-double-paste check: inspect whether the exact message (or a partial prefix from an interrupted
    // previous attempt) is already sitting in the composer.
    const existingComposerVal = normalizeForMatch(composer.value || '');
    const normCleanMsg = normalizeForMatch(cleanMsg);
    const alreadyInComposer = Boolean(cleanMsg && existingComposerVal && messageMatchesText(composer.value, cleanMsg));
    const partialPrefixInComposer = Boolean(
      cleanMsg &&
        !alreadyInComposer &&
        existingComposerVal.length >= 12 &&
        normCleanMsg.startsWith(existingComposerVal) &&
        existingComposerVal.length < normCleanMsg.length,
    );

    let sawMessageInComposer = alreadyInComposer;
    let reusedComposerDraft = false;
    let inputError = null;

    // Paste text & press Enter (or submit existing composer draft / media-only) — re-check focus right before input!
    if (cleanMsg) {
      if (alreadyInComposer) {
        // Message was already pasted in an earlier interrupted attempt — submit without pasting a duplicate!
        reusedComposerDraft = true;
        const preKeyRefusal = await assertFocusBeforeInput('submitting existing composer draft');
        if (preKeyRefusal) return preKeyRefusal;
        if (typeof deps.hotkey === 'function') {
          const keyRes = await deps.hotkey('return', inputTarget).catch((err) => ({
            sent: false,
            refused: true,
            reason: 'hotkey_failed',
            error: err instanceof Error ? err.message : String(err),
          }));
          if (keyRes?.refused || keyRes?.sent === false) {
            inputError = {
              refused: Boolean(keyRes?.refused),
              reason: keyRes?.reason || 'hotkey_failed',
              error: keyRes?.error || `Refused pressing Return in ${app} (${keyRes?.reason || 'focus_lost'}).`,
            };
          }
        }
      } else {
        const preTypeRefusal = await assertFocusBeforeInput('typing message');
        if (preTypeRefusal) return preTypeRefusal;
        // If a partial paste from an interrupted send is sitting in the composer, select all first so we replace it cleanly
        if (partialPrefixInComposer && typeof deps.hotkey === 'function') {
          await deps.hotkey('cmd+a', inputTarget).catch(() => undefined);
          await deps.sleep(80);
        }
        const typeRes = await deps.typeText(cleanMsg, true, inputTarget).catch((err) => ({
          typed: false,
          refused: true,
          reason: 'type_failed',
          error: err instanceof Error ? err.message : String(err),
        }));
        if (typeRes?.refused || typeRes?.typed === false) {
          // Do NOT blindly report failure yet — focus may have been stolen AFTER Cmd+V or AFTER Enter!
          // Record the error and fall through to ground-truth screen inspection below.
          inputError = {
            refused: Boolean(typeRes?.refused),
            reason: typeRes?.reason || 'type_failed',
            error: typeRes?.error || `Typing message into ${app} reported failure (${typeRes?.reason || 'focus_lost'}).`,
          };
        }
      }
    } else if (pastedMediaCount > 0) {
      if (typeof deps.hotkey === 'function') {
        const preKeyRefusal = await assertFocusBeforeInput('pressing Return');
        if (preKeyRefusal) return preKeyRefusal;
        const keyRes = await deps.hotkey('return', inputTarget).catch((err) => ({
          sent: false,
          refused: true,
          reason: 'hotkey_failed',
          error: err instanceof Error ? err.message : String(err),
        }));
        if (keyRes?.refused || keyRes?.sent === false) {
          inputError = {
            refused: Boolean(keyRes?.refused),
            reason: keyRes?.reason || 'hotkey_failed',
            error: keyRes?.error || `Refused pressing Return in ${app} (${keyRes?.reason || 'focus_lost'}).`,
          };
        }
      }
    }
    await deps.sleep(450);

    // Read ground-truth screen state BEFORE deciding whether to click Send button (prevents double-submit!)
    let afterUi = await deps.inspectUI(pid, windowId, true).catch(() => ({ elements: [] }));
    let afterComposer = findChatComposerElement(afterUi, adapter.composerLabels);
    let postFocus = await deps.verifyFocus(pid, windowId).catch(() => focus);
    let afterRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));

    const evaluateDelivery = () => {
      const focusStillGood = postFocus?.verified !== false && postFocus?.focused !== false;
      const composerStillHasMessage = Boolean(
        cleanMsg && afterComposer?.value && messageMatchesText(afterComposer.value, cleanMsg),
      );
      const afterChat = extractChatContent(afterRead.text || '', afterUi, adapter, {
        excludeComposerValue: afterComposer?.value,
      });
      const seenInChat = Boolean(
        cleanMsg && !composerStillHasMessage && messageNewlyAppearedInChat(beforeChat, afterChat, cleanMsg),
      );
      const composerEmptiedAfterSend = Boolean(
        sawMessageInComposer &&
          afterComposer &&
          !composerStillHasMessage &&
          normalizeLabel(afterComposer.value || '').length === 0,
      );
      const newUserMessageAppeared = hasNewNonChromeChatLines(beforeChat, afterChat);
      const queuedIndicatorAppeared = hasNewQueuedIndicator(
        beforeUi,
        beforeRead.text || '',
        afterUi,
        afterRead.text || '',
      );
      // Ground-truth delivery: if the sent message actually appeared in the target chat (or composer
      // clearly emptied after send AND a new user message / queued indicator appeared), it WAS delivered —
      // even if another app grabbed focus after Enter!
      const delivered = cleanMsg
        ? !composerStillHasMessage &&
          (seenInChat ||
            (composerEmptiedAfterSend && (newUserMessageAppeared || queuedIndicatorAppeared)) ||
            (queuedIndicatorAppeared && focusStillGood))
        : focusStillGood && pastedMediaCount > 0 && (newUserMessageAppeared || queuedIndicatorAppeared || Boolean(sendButtonUsed));
      return {
        focusStillGood,
        composerStillHasMessage,
        afterChat,
        seenInChat,
        composerEmptiedAfterSend,
        newUserMessageAppeared,
        queuedIndicatorAppeared,
        delivered,
      };
    };

    let sendButtonUsed = '';
    let evalRes = evaluateDelivery();
    if (evalRes.composerStillHasMessage) {
      sawMessageInComposer = true;
    }

    // Only click the Send button if the message is STILL sitting unsent in the composer AND has NOT
    // already appeared in the chat (prevents double-Enter / double-Send!).
    if (
      !evalRes.delivered &&
      evalRes.focusStillGood &&
      (evalRes.composerStillHasMessage || (!cleanMsg && pastedMediaCount > 0)) &&
      adapter.sendButtonSpecs?.length
    ) {
      const sendClick = await tryClickSpecs(deps, pid, windowId, adapter.sendButtonSpecs, afterUi);
      if (sendClick.clicked) {
        sendButtonUsed = sendClick.label || 'Send message';
        await deps.sleep(450);
        postFocus = await deps.verifyFocus(pid, windowId).catch(() => postFocus);
        afterUi = await deps.inspectUI(pid, windowId, true).catch(() => afterUi);
        afterComposer = findChatComposerElement(afterUi, adapter.composerLabels);
        afterRead = await deps.readText(pid, app, windowId).catch(() => afterRead);
        evalRes = evaluateDelivery();
      }
    }

    // Allow brief settle checks for slow Electron rendering or queued messages when not stuck in composer
    const settleWaits = evalRes.focusStillGood && !inputError ? [450, 650] : [350];
    for (const waitMs of settleWaits) {
      if (evalRes.delivered || evalRes.composerStillHasMessage) break;
      await deps.sleep(waitMs);
      postFocus = await deps.verifyFocus(pid, windowId).catch(() => postFocus);
      afterUi = await deps.inspectUI(pid, windowId, true).catch(() => afterUi);
      afterComposer = findChatComposerElement(afterUi, adapter.composerLabels);
      afterRead = await deps.readText(pid, app, windowId).catch(() => afterRead);
      evalRes = evaluateDelivery();
    }

    if (!evalRes.delivered) {
      let reason = 'message_not_seen_in_chat';
      let errorMsg = `Sent text was not seen in ${adapter.displayName}'s chat transcript after paste+Enter (composer remained empty; input may not have landed in the chat).`;
      let partialPaste = false;
      let refused = false;

      if (evalRes.composerStillHasMessage && (inputError || !evalRes.focusStillGood)) {
        reason = 'focus_lost_after_paste_in_composer';
        partialPaste = true;
        refused = Boolean(inputError?.refused);
        errorMsg = `Message was pasted into ${adapter.displayName}'s composer, but focus left ${app} before it could be submitted (text is still sitting unsent in the composer).`;
      } else if (evalRes.composerStillHasMessage) {
        reason = 'stuck_in_composer';
        partialPaste = true;
        errorMsg = `Typed message into ${adapter.displayName}, but it stayed in the input box and was not submitted.`;
      } else if (inputError) {
        reason = inputError.reason || 'input_failed';
        refused = Boolean(inputError.refused);
        errorMsg = `${inputError.error} (Verified chat after error: message was not seen in the chat.)`;
      } else if (!evalRes.afterChat.hasChatContent) {
        const hasRawChrome = Boolean((afterRead.text || '').trim());
        reason = hasRawChrome ? 'chat_unreadable_chrome_only' : 'chat_unreadable_empty';
        errorMsg = hasRawChrome
          ? `Could not verify delivery to ${adapter.displayName}: Accessibility returned only window chrome (no readable chat content), and the sent text was not seen in the chat.`
          : `Could not verify delivery to ${adapter.displayName}: no readable chat content was found after sending, and the sent text was not seen in the chat.`;
      } else if (!evalRes.focusStillGood) {
        reason = postFocus?.reason || 'focus_lost';
        errorMsg = `Window focus left ${app} and the message was not seen in the chat.`;
      }

      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        delivered: false,
        ...(refused ? { refused: true } : {}),
        ...(partialPaste ? { partialPaste: true } : {}),
        reason,
        selectedChat: selectedChatLabel || undefined,
        ...(switchedFromTab ? { switchedFromTab } : {}),
        ...(claudeTabs.length > 1 ? { availableChats: claudeTabs.map((t) => t.title) } : {}),
        focus: postFocus,
        error: errorMsg,
      };
    }

    const focusLostAfterSend = !evalRes.focusStillGood || Boolean(inputError);
    const method = reusedComposerDraft
      ? (sendButtonUsed ? 'composer_draft_send_button' : 'composer_draft_enter')
      : pastedMediaCount > 0
        ? (sendButtonUsed ? 'composer_media_paste_and_send_button' : 'composer_media_paste_and_enter')
        : (sendButtonUsed ? 'composer_paste_and_send_button' : 'composer_paste_and_enter');

    // Read-back verification in the same call: check occurrence count + whether the agent is working or idle.
    // If agent still looks idle on the immediate 450ms read, wait one brief beat (900ms) and re-read once
    // so the IDE has time to show its Stop button / "Thinking..." indicator without requiring a second tool call.
    const isQueuedOnly = Boolean(evalRes.queuedIndicatorAppeared && !evalRes.seenInChat);
    let finalUi = afterUi;
    let finalComposer = afterComposer;
    let finalRead = afterRead;
    let finalChat = evalRes.afterChat;
    let deliveryCheck = buildDeliveryVerification({
      beforeChat,
      afterChat: finalChat,
      afterUi: finalUi,
      beforeUi,
      afterReadText: finalRead.text || '',
      adapter,
      composer: finalComposer,
      message: cleanMsg,
      alreadyDelivered: false,
      queued: isQueuedOnly,
    });

    if (!deliveryCheck.agentWorking && evalRes.focusStillGood && !inputError) {
      await deps.sleep(900);
      const refreshedUi = await deps.inspectUI(pid, windowId, true).catch(() => null);
      const refreshedRead = await deps.readText(pid, app, windowId).catch(() => null);
      if (refreshedUi || refreshedRead?.text) {
        const candUi = refreshedUi || finalUi;
        const candComposer = findChatComposerElement(candUi, adapter.composerLabels);
        const candReadText = refreshedRead?.text ?? finalRead.text ?? '';
        const candChat = extractChatContent(candReadText, candUi, adapter, {
          excludeComposerValue: candComposer?.value,
        });
        if (candChat.hasChatContent || (cleanMsg && messageMatchesText(candReadText, cleanMsg))) {
          finalUi = candUi;
          finalComposer = candComposer;
          finalRead = refreshedRead || finalRead;
          finalChat = candChat;
          deliveryCheck = buildDeliveryVerification({
            beforeChat,
            afterChat: finalChat,
            afterUi: finalUi,
            beforeUi,
            afterReadText: finalRead.text || '',
            adapter,
            composer: finalComposer,
            message: cleanMsg,
            alreadyDelivered: false,
            queued: isQueuedOnly || hasNewQueuedIndicator(beforeUi, beforeRead.text || '', finalUi, finalRead.text || ''),
          });
        }
      }
    }

    const presenceLabel = isQueuedOnly && deliveryCheck.messageCount === 0
      ? 'queued behind active run'
      : deliveryCheck.messageAppearedOnce
        ? 'verified in chat once (1x)'
        : deliveryCheck.duplicateDetected
          ? `warning: seen ${deliveryCheck.messageCount}x in chat`
          : `seen ${deliveryCheck.messageCount}x in chat`;

    const postSendChatLabel = getCurrentActiveChatTitle(finalUi, adapter, activePanel);
    const finalSelectedChatLabel =
      postSendChatLabel && (!isPlaceholderChatTitle(postSendChatLabel) || !selectedChatLabel)
        ? postSendChatLabel
        : selectedChatLabel;

    return {
      ok: true,
      verified: true,
      action,
      adapter: adapter.id,
      panel: activePanel,
      windowId,
      app,
      delivered: true,
      ...(isQueuedOnly ? { queued: true } : {}),
      ...(focusLostAfterSend ? { focusLostAfterSend: true } : {}),
      selectedChat: finalSelectedChatLabel || undefined,
      ...(switchedFromTab ? { switchedFromTab } : {}),
      ...(claudeTabs.length > 1 ? { availableChats: claudeTabs.map((t) => t.title) } : {}),
      buttonClicked: sendButtonUsed || undefined,
      method,
      messageCount: deliveryCheck.messageCount,
      messageAppearedOnce: deliveryCheck.messageAppearedOnce,
      duplicateDetected: deliveryCheck.duplicateDetected,
      agentStatus: deliveryCheck.agentStatus,
      agentWorking: deliveryCheck.agentWorking,
      chatTail: deliveryCheck.chatTail,
      deliveryCheck,
      replyText: finalChat.text || finalRead.text || '',
      detail:
        (pastedMediaCount > 0
          ? `Delivered ${pastedMediaCount} media file${pastedMediaCount === 1 ? '' : 's'}${cleanMsg ? ' and message' : ''} to ${adapter.displayName}`
          : isQueuedOnly
            ? `Queued message in ${adapter.displayName}`
            : `Delivered message to ${adapter.displayName}`) +
        chatDetailSuffix +
        ` — ${presenceLabel}, agent ${deliveryCheck.agentStatus}.` +
        (focusLostAfterSend ? ' (confirmed in chat despite focus drift after send)' : ''),
      focus: postFocus,
    };
  }

  return {
    ok: false,
    verified: false,
    action,
    adapter: adapter.id,
    windowId,
    app,
    error: `Unsupported IDE action: ${action}`,
  };
}

// CLI entrypoint when invoked by scripts/macos/ide-action.sh
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const payloadArg = process.argv[2] || '';
  if (!payloadArg) {
    console.error(JSON.stringify({ ok: false, verified: false, error: 'Missing JSON payload argument' }));
    process.exit(1);
  }
  let parsed;
  try {
    parsed = JSON.parse(payloadArg);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, verified: false, error: `Invalid JSON payload: ${err.message}` }));
    process.exit(1);
  }
  runIdeAction(parsed)
    .then((result) => {
      console.log(JSON.stringify(result));
      process.exit(result.ok && result.verified ? 0 : 1);
    })
    .catch((err) => {
      console.log(
        JSON.stringify({
          ok: false,
          verified: false,
          action: parsed.action || 'unknown',
          adapter: parsed.agentKind || 'unknown',
          windowId: parsed.windowId || '',
          app: parsed.app || '',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      process.exit(1);
    });
}
