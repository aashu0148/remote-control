export interface StripRoutingPreambleOptions {
  /** Absolute path of the repo already open in the target window, if known. */
  targetProjectPath?: string;
  /** Short repo/project name already open in the target window, if known. */
  targetProjectName?: string;
  /** Title of the target window (e.g. "Antigravity — remote-control"), if known. */
  targetWindowTitle?: string;
}

export interface StripRoutingPreambleResult {
  text: string;
  stripped: string[];
}

const KNOWN_AGENT_NAME_SRC =
  '(?:antigravity(?:\\s+ide)?|agy|claude(?:\\s+code)?|codex|cursor|conductor|chatgpt|windsurf|copilot|vs\\s*code|vscode|visual\\s+studio\\s+code|terminal|iterm2?|ghostty|warp)';

const QUALIFIER_STOP =
  '(?!not\\b|never\\b|don\'?t\\b|about\\b|why\\b|how\\b|what\\b|when\\b|where\\b|whether\\b|if\\b|that\\b|to\\b|and\\b|or\\b|in\\b|on\\b|for\\b)';

const AGENT_TARGET_SRC =
  `(?:it|them` +
  `|(?:the\\s+)?(?:coding\\s+)?(?:agent|ai|assistant|ide|window|chat|session|tab|terminal|bot)` +
  `|(?:the\\s+)?${KNOWN_AGENT_NAME_SRC}(?:\\s+(?:window|chat|session|tab|panel|pane|agent|ide))?(?:\\s+${QUALIFIER_STOP}[A-Za-z0-9._-]{2,32}){0,2}?` +
  `|(?:the\\s+)?(?:[A-Za-z0-9._-]{2,40}\\s+){1,2}(?:repo|repository|project|window|agent|chat|tab))`;

const OPTIONAL_NEW_CHAT_MOD_SRC =
  '(?:\\s+(?:in\\s+)?(?:a\\s+)?(?:new|fresh)\\s+(?:chat|session|thread|conversation))?';

// 1. "New task in the remote-control repo (/abs/path). ..."
//    "Start a new thing in the remote-control repo: ..."
const NEW_TASK_IN_REPO_RE =
  /^(?:please\s+)?(?:start\s+(?:a\s+)?)?(?:new|fresh)\s+(?:task|thing|item|chat|session|thread|conversation|work|job|fix)\s+(?:in|for|on)\s+(?:the\s+)?[A-Za-z0-9._/@~ -]{1,60}?\b(?:repo|repository|project|codebase|workspace|window|chat|session|thread)\b(?:\s*\([^)\n]{1,180}\))?\s*(?:[:.\-—–]+\s*|\n+)/i;

// 2. "New fix for Steward (remote-control repo). ..."
//    "New task in remote-control (/Users/...). ..."
const NEW_TASK_WITH_REPO_PAREN_RE =
  /^(?:please\s+)?(?:start\s+(?:a\s+)?)?(?:new|fresh)\s+(?:task|thing|item|chat|session|thread|conversation|work|job|fix)\s+(?:in|for|on)\s+(?:the\s+)?[A-Za-z0-9._-]{1,40}\s*\(\s*(?:(?:this|current)\s+(?:repo|repository|project)\s*,?\s*)?(?:\/[^\s)\n]+|~\/[^\s)\n]+|[A-Za-z0-9._-]+\s+(?:repo|repository|project))\s*\)\s*(?:[:.\-—–]+\s*|\n+)/i;

// 3a. "Start a new chat in Antigravity and ask it to ..." / "Open a new chat: ..."
const START_NEW_CHAT_RE = new RegExp(
  `^(?:please\\s+)?(?:start|open)\\s+(?:a\\s+)?(?:new|fresh)\\s+(?:chat|session|thread|conversation|task|thing)(?:\\s+(?:in|on|for)\\s+${AGENT_TARGET_SRC})?(?:\\s+and\\s+(?:(?:please\\s+)?(?:tell|ask|have|send|pass|give)\\s+(?:it|them|the\\s+(?:coding\\s+)?agent)\\s+(?:to\\s+)?)?|\\s*[:.\\-—–]+\\s*|\\s*\\n+)`,
  'i',
);

// 3b. "In a new chat, ..." / "In a fresh session in Antigravity: ..."
const IN_NEW_CHAT_RE = new RegExp(
  `^(?:please\\s+)?in\\s+(?:a\\s+)?(?:new|fresh)\\s+(?:chat|session|thread|conversation)(?:\\s+(?:in|on|for)\\s+${AGENT_TARGET_SRC})?\\s*(?:[,:.\\-—–]+\\s*|\\n+)`,
  'i',
);

// 3c. "New chat in Antigravity: ..." / "New task: ..." (requires explicit delimiter or newline)
const NEW_CHAT_OR_TASK_LABEL_RE = new RegExp(
  `^(?:please\\s+)?(?:new|fresh)\\s+(?:chat|session|thread|task)(?:\\s+(?:in|on|for)\\s+${AGENT_TARGET_SRC})?\\s*(?:[:.\\-—–]+\\s*|\\n+)`,
  'i',
);

// 4. "New job from the owner (via Steward, ...). ..." / "From the user via Steward: ..."
const VIA_STEWARD_META_RE =
  /^(?:new\s+(?:job|task|message|request|instruction)\s+)?(?:from\s+(?:the\s+)?(?:user|owner)\s*)?\(?\s*(?:relayed\s+)?via\s+steward\b[^)\n.]*\)?\s*(?:[:.\-—–]+\s*|\n+)/i;

// 5a. "Ask Antigravity to ..." / "Tell VS Code full-stack in a new chat to ..." / "Tell it to ..."
const ASK_OR_TELL_AGENT_RE = new RegExp(
  `^(?:please\\s+)?(?:tell|ask)\\s+${AGENT_TARGET_SRC}${OPTIONAL_NEW_CHAT_MOD_SRC}\\s+(?:to\\s+|[:\\-—–]+\\s*|\\n+)`,
  'i',
);

// 5b. "Have it ..." / "Have Antigravity ..."
const HAVE_AGENT_RE = new RegExp(
  `^(?:please\\s+)?have\\s+(?:it|them|the\\s+(?:coding\\s+)?agent|${KNOWN_AGENT_NAME_SRC})${OPTIONAL_NEW_CHAT_MOD_SRC}\\s+`,
  'i',
);

// 5c. "Send this to Codex: ..." / "Pass these items to VS Code full-stack:\n..." / "Hand this task to Cursor — ..."
const SEND_TO_AGENT_RE = new RegExp(
  `^(?:please\\s+)?(?:(?:here\\s+(?:are|is|'s)\\s+(?:the\\s+|some\\s+)?(?:items|tasks|fixes|list|notes)\\s+(?:to\\s+)?)?(?:hand(?:\\s+off)?|pass|send|forward|relay|route|give)\\s+(?:(?:this|these|the)\\s+(?:task|items|list|fixes|notes|instructions|message|following)\\s+|(?:this|these|it|them)\\s+)?(?:over\\s+)?to\\s+)${AGENT_TARGET_SRC}${OPTIONAL_NEW_CHAT_MOD_SRC}\\s*(?:[:\\-—–]+\\s*|\\n+)`,
  'i',
);

// 6. Leading "In this repo (/path): ..." (always redundant)
const IN_THIS_REPO_RE =
  /^(?:in|for)\s+(?:this|the\s+current)\s+(?:repo|repository|project|codebase)(?:\s*\([^)\n]{1,180}\))?\s*(?:[,:.\-—–]+\s*|\n+)/i;

// 7. Leading "In the <X> repo (/path): ..." (only stripped when X or path matches target window)
const IN_NAMED_REPO_RE =
  /^(?:in|for)\s+(?:the\s+)?([A-Za-z0-9._-]{2,50})\s+(?:repo|repository|project|codebase)(?:\s*\(([^)\n]{1,180})\))?\s*(?:[,:.\-—–]+\s*|\n+)/i;

const LEADING_PATTERNS: RegExp[] = [
  NEW_TASK_IN_REPO_RE,
  NEW_TASK_WITH_REPO_PAREN_RE,
  START_NEW_CHAT_RE,
  IN_NEW_CHAT_RE,
  NEW_CHAT_OR_TASK_LABEL_RE,
  VIA_STEWARD_META_RE,
  ASK_OR_TELL_AGENT_RE,
  HAVE_AGENT_RE,
  SEND_TO_AGENT_RE,
  IN_THIS_REPO_RE,
];

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeToken(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function collectTargetRepoTokens(options?: StripRoutingPreambleOptions): {
  names: string[];
  paths: string[];
} {
  const names = new Set<string>();
  const paths = new Set<string>();

  if (options?.targetProjectPath) {
    const cleanPath = options.targetProjectPath.trim().replace(/\/+$/, '');
    if (cleanPath) {
      paths.add(cleanPath);
      const base = cleanPath.split('/').pop();
      if (base && base.length >= 2) names.add(base);
    }
  }
  if (options?.targetProjectName) {
    const cleanName = options.targetProjectName.trim();
    if (cleanName.length >= 2) names.add(cleanName);
  }
  if (options?.targetWindowTitle) {
    const parts = options.targetWindowTitle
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

function matchesTargetRepo(
  candidateName: string | undefined,
  candidateParen: string | undefined,
  target: { names: string[]; paths: string[] },
): boolean {
  if (target.names.length === 0 && target.paths.length === 0) return false;
  const candNorm = candidateName ? normalizeToken(candidateName) : '';
  if (candNorm.length >= 2) {
    for (const n of target.names) {
      if (normalizeToken(n) === candNorm) return true;
    }
  }
  if (candidateParen) {
    const parenLower = candidateParen.toLowerCase();
    for (const p of target.paths) {
      if (parenLower.includes(p.toLowerCase())) return true;
    }
  }
  return false;
}

function stripRedundantFirstLineParen(
  text: string,
  target: { names: string[]; paths: string[] },
  stripped: string[],
): string {
  const nlIdx = text.indexOf('\n');
  const firstLine = nlIdx === -1 ? text : text.slice(0, nlIdx);
  const rest = nlIdx === -1 ? '' : text.slice(nlIdx);

  let updated = firstLine;

  // Always strip "(this repo)" or "(this repo, /abs/path)" on the first line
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

  // Strip parenthetical matching the target window's already-open repo/path, e.g. "(remote-control repo)" or "(/Users/.../remote-control)"
  if (target.names.length > 0 || target.paths.length > 0) {
    const parenParts: string[] = [];
    for (const p of target.paths) {
      parenParts.push(escapeRegex(p));
    }
    for (const n of target.names) {
      const esc = escapeRegex(n);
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

/**
 * Light safety net for outgoing agent prompts: detects and strips leading Steward routing
 * lines/prefixes (e.g., "New task in the X repo (/path).", "Ask Antigravity to ...",
 * "Send this to Codex:", "Start a new chat in ...", "New job from the owner (via Steward).")
 * while guaranteeing real task content is never stripped and non-empty input never becomes empty.
 */
export function stripRoutingPreamble(
  raw: string,
  options?: StripRoutingPreambleOptions,
): StripRoutingPreambleResult {
  const original = String(raw ?? '').trim();
  if (!original) return { text: '', stripped: [] };

  const target = collectTargetRepoTokens(options);
  const stripped: string[] = [];
  let current = original;

  for (let pass = 0; pass < 4; pass++) {
    let matched = false;

    for (const re of LEADING_PATTERNS) {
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

    // Context-aware leading "In the <repo> repo (/path): ..." — only strip if it matches the target window's repo
    const namedRepoMatch = current.match(IN_NAMED_REPO_RE);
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
  if (!finalText) {
    return { text: original, stripped: [] };
  }
  return { text: finalText, stripped };
}
