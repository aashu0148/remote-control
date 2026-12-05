#!/usr/bin/env node
/**
 * Deterministic non-AI Claude Code PreToolUse Hook (Security / Prompt Injection Defense).
 * Inspects every Bash/Write/Edit tool call BEFORE Claude CLI executes it.
 * Blocks destructive actions (rm -rf, deletions outside project roots, git push --force,
 * outbound email/messaging, sudo/system setting writes) with exit code 2 so Steward can
 * require explicit phone confirmation even when triggered indirectly or via prompt injection.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DESTRUCTIVE_RULES = [
  { re: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--force\s+--recursive|-rf|-fr)\b/i, reason: 'Recursive forced file deletion (rm -rf)' },
  { re: /\bgit\s+push\b.*(--force|-f|--force-with-lease)\b/i, reason: 'Git force push rewrites remote history' },
  { re: /\bgit\s+reset\s+--hard\b/i, reason: 'Hard git reset discards uncommitted changes' },
  { re: /\b(mail|sendmail|osascript.*(?:Mail|Messages)|curl\s+.*(-X\s*POST|-d\s)|gh\s+pr\s+merge|smtp)\b/i, reason: 'Outbound email, message, or external mutation' },
  { re: /\b(sudo|defaults\s+write|pmset|launchctl\s+(unload|remove)|systemctl\s+(disable|mask)|diskutil|mkfs|dd\s+if=|shutdown|reboot)\b/i, reason: 'Modifies host system settings or privileges' },
];

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function isInsideRoots(targetPath, roots) {
  const resolved = path.resolve(expandHome(targetPath));
  return roots.some((r) => {
    const rr = path.resolve(expandHome(r));
    return resolved === rr || resolved.startsWith(rr + path.sep);
  });
}

let raw = '';
try {
  raw = fs.readFileSync(0, 'utf8');
} catch {
  process.exit(0);
}

if (!raw.trim()) process.exit(0);

// Skip guard only when Steward explicitly marks a user-approved confirmation execution
if (process.env.STEWARD_SKIP_TOOL_GUARD === '1') {
  process.exit(0);
}

let payload;
try {
  payload = JSON.parse(raw);
} catch {
  process.exit(0);
}

const toolName = String(payload.tool_name || payload.toolName || '');
const toolInput = payload.tool_input || payload.toolInput || {};
const projectRoots = (process.env.STEWARD_PROJECT_ROOTS || '~/code,~/coding,~/projects,~/Developer')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const SYNTHETIC_OS_INPUT_RE =
  /(?:\bsteward-os(?:\.sh)?\s+(?:focus-window|relay-message|open-app|close-app|mouse-click|mouse-move|right-click|mouse-drag|mouse-scroll|click-button|type-text|hotkey|chrome)\b|\bsteward-helper\s+(?:click|right-click|move|drag|scroll|type|hotkey|focus|focus-chat-input|click-button)\b|scripts\/(?:macos|linux)\/(?:focus-window|relay-message|open-app|close-app|mouse-click|mouse-move|right-click|mouse-drag|mouse-scroll|click-button|type-text|hotkey|chrome)\.sh\b|\b(?:osascript|cliclick|xdotool|ydotool|wmctrl)\b|\bopen\s+-[a-zA-Z]*a\b)/;

function markSyntheticActivity() {
  try {
    const home = process.env.STEWARD_HOME || path.join(os.homedir(), '.steward');
    const dir = path.join(home, '.synthetic-activity');
    fs.mkdirSync(dir, { recursive: true });
    const lastPath = path.join(dir, 'last');
    fs.writeFileSync(lastPath, `${Date.now()}\n`, 'utf8');
  } catch {
    // Best-effort hint; never block tool execution on filesystem errors
  }
}

if (toolName === 'Bash' && typeof toolInput.command === 'string') {
  const cmd = toolInput.command;
  const reasons = [];
  for (const rule of DESTRUCTIVE_RULES) {
    if (rule.re.test(cmd)) reasons.push(rule.reason);
  }
  const delMatch = cmd.match(/\b(?:rm|unlink|trash|rmdir)\s+(?:-[a-zA-Z]+\s+)*([^\s;|&]+)/);
  if (delMatch && delMatch[1]) {
    const candidate = delMatch[1].replace(/^['"]|['"]$/g, '');
    if ((candidate.startsWith('/') || candidate.startsWith('~')) && !isInsideRoots(candidate, projectRoots)) {
      reasons.push(`Deletes file outside project folders: ${candidate}`);
    }
  }
  if (reasons.length > 0) {
    process.stderr.write(`BLOCKED_REQUIRES_PHONE_CONFIRMATION: ${reasons.join('; ')} [cmd=${cmd.slice(0, 120)}]\n`);
    process.exit(2);
  }
  if (SYNTHETIC_OS_INPUT_RE.test(cmd)) {
    markSyntheticActivity();
  }
}

process.exit(0);
