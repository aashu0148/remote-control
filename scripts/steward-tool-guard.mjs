#!/usr/bin/env node
/**
 * Deterministic non-AI Claude Code PreToolUse Hook (Security / Prompt Injection Defense).
 * Inspects every Bash/Write/Edit tool call BEFORE Claude CLI executes it.
 * Parses shell commands into executable segments (stripping quoted data arguments and
 * literal heredocs while still recursively inspecting command substitutions, shell `-c`
 * invocations, and `eval`) so words like "shutdown" or "reboot" inside quoted message
 * text (e.g. `steward-os.sh hand-task ... "fix host shutdown bug"`) are never falsely
 * blocked, while real destructive commands are hard-blocked with exit code 2.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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

/**
 * Extracts balanced `$(...)` starting at index `start` (pointing at `$` of `$(`).
 * Returns `{ content, endIndex }` where `endIndex` is the index after the closing `)`.
 */
function extractDollarParen(str, start) {
  let i = start + 2; // skip '$('
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  let content = '';
  while (i < str.length && depth > 0) {
    const ch = str[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      content += ch;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < str.length) {
        content += ch + str[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      content += ch;
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < str.length) {
      content += ch + str[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      content += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      content += ch;
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      content += ch;
      i += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth > 0) content += ch;
      i += 1;
      continue;
    }
    content += ch;
    i += 1;
  }
  return { content, endIndex: i };
}

/**
 * Extracts backtick command substitution starting at index `start` (pointing at `` ` ``).
 */
function extractBacktick(str, start) {
  let i = start + 1;
  let content = '';
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) {
      content += str[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      return { content, endIndex: i + 1 };
    }
    content += ch;
    i += 1;
  }
  return { content, endIndex: i };
}

/**
 * Extracts `$(...)` and `` `...` `` command substitutions from an unquoted heredoc body.
 */
function extractSubstitutionsFromText(text) {
  const subs = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') {
      const { content, endIndex } = extractDollarParen(text, i);
      if (content.trim()) subs.push(content);
      i = endIndex;
      continue;
    }
    if (ch === '`') {
      const { content, endIndex } = extractBacktick(text, i);
      if (content.trim()) subs.push(content);
      i = endIndex;
      continue;
    }
    i += 1;
  }
  return subs;
}

/**
 * Strips heredoc bodies from a shell script, returning the cleaned command text plus
 * metadata about each heredoc (`{ quoted, body }`) and any command substitutions inside
 * unquoted heredocs.
 */
function stripHeredocs(script) {
  const lines = script.split('\n');
  const outLines = [];
  const heredocs = [];
  const embeddedCommands = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    outLines.push(line);

    // Find heredoc operators (`<<EOF`, `<<'EOF'`, `<<"EOF"`, `<<-EOF`) outside quotes
    const specs = [];
    let j = 0;
    let inSingle = false;
    let inDouble = false;
    while (j < line.length) {
      const ch = line[j];
      if (inSingle) {
        if (ch === "'") inSingle = false;
        j += 1;
        continue;
      }
      if (inDouble) {
        if (ch === '\\' && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (ch === '"') inDouble = false;
        j += 1;
        continue;
      }
      if (ch === '\\' && j + 1 < line.length) {
        j += 2;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        j += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        j += 1;
        continue;
      }
      if (ch === '#') break;
      if (ch === '<' && line[j + 1] === '<' && line[j + 2] !== '<') {
        let k = j + 2;
        let stripTabs = false;
        if (line[k] === '-') {
          stripTabs = true;
          k += 1;
        }
        while (k < line.length && (line[k] === ' ' || line[k] === '\t')) k += 1;
        let delim = '';
        let quoted = false;
        if (line[k] === "'" || line[k] === '"') {
          quoted = true;
          const q = line[k];
          k += 1;
          while (k < line.length && line[k] !== q) {
            delim += line[k];
            k += 1;
          }
          if (line[k] === q) k += 1;
        } else {
          while (k < line.length && !/[\s;|&<>()]/.test(line[k])) {
            if (line[k] === '\\' && k + 1 < line.length) {
              quoted = true;
              delim += line[k + 1];
              k += 2;
            } else {
              delim += line[k];
              k += 1;
            }
          }
        }
        if (delim) {
          specs.push({ delim, quoted, stripTabs });
        }
        j = k;
        continue;
      }
      j += 1;
    }

    i += 1;
    for (const spec of specs) {
      const bodyLines = [];
      while (i < lines.length) {
        const candidate = spec.stripTabs ? lines[i].replace(/^\t+/, '') : lines[i];
        if (candidate === spec.delim) {
          i += 1;
          break;
        }
        bodyLines.push(lines[i]);
        i += 1;
      }
      const body = bodyLines.join('\n');
      heredocs.push({ quoted: spec.quoted, body });
      if (!spec.quoted && body) {
        embeddedCommands.push(...extractSubstitutionsFromText(body));
      }
    }
  }

  return { cleaned: outLines.join('\n'), heredocs, embeddedCommands };
}

/**
 * Splits a shell command string (with heredocs already stripped) into simple commands
 * (arrays of unquoted token strings) and collects any embedded `$(...)` / backtick
 * command substitutions (including those inside double quotes).
 */
function parseSimpleCommands(cmd) {
  let redirectsOutput = false;
  const commands = [];
  const embeddedCommands = [];
  let currentTokens = [];
  let cur = '';
  let hasToken = false;
  let i = 0;

  const flushToken = () => {
    if (hasToken) {
      currentTokens.push(cur);
      cur = '';
      hasToken = false;
    }
  };
  const flushCommand = () => {
    flushToken();
    if (currentTokens.length > 0) {
      commands.push(currentTokens);
      currentTokens = [];
    }
  };

  while (i < cmd.length) {
    const ch = cmd[i];

    // Whitespace separates tokens
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken();
      i += 1;
      continue;
    }

    // Comment at start of a token extends to end of line
    if (ch === '#' && !hasToken) {
      while (i < cmd.length && cmd[i] !== '\n') i += 1;
      continue;
    }

    // Command separators: newline, ;, &&, ||, |&, |, &, (, )
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')') {
      flushCommand();
      i += 1;
      continue;
    }
    if (ch === '&' || ch === '|') {
      flushCommand();
      if (cmd[i + 1] === ch || (ch === '|' && cmd[i + 1] === '&')) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    // Redirections (>, >>, <, <<, <<<, 2>&1, etc.) — skip operator so it doesn't pollute argv
    if (ch === '>' || ch === '<') {
      if (ch === '>' && !/^>\s*(?:&[12]|\/dev\/null)(?:\s|[;&|]|$)/.test(cmd.slice(i))) redirectsOutput = true;
      flushToken();
      if (cmd[i + 1] === ch) {
        i += cmd[i + 2] === ch ? 3 : 2;
      } else if (cmd[i + 1] === '&' || cmd[i + 1] === '>') {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    // Single-quoted string (literal — no expansions)
    if (ch === "'") {
      hasToken = true;
      i += 1;
      while (i < cmd.length && cmd[i] !== "'") {
        cur += cmd[i];
        i += 1;
      }
      if (cmd[i] === "'") i += 1;
      continue;
    }

    // Double-quoted string (literal except $(...) and `...`)
    if (ch === '"') {
      hasToken = true;
      i += 1;
      while (i < cmd.length && cmd[i] !== '"') {
        if (cmd[i] === '\\' && i + 1 < cmd.length) {
          cur += cmd[i + 1];
          i += 2;
          continue;
        }
        if (cmd[i] === '$' && cmd[i + 1] === '(') {
          const { content, endIndex } = extractDollarParen(cmd, i);
          if (content.trim()) embeddedCommands.push(content);
          cur += `$(${content})`;
          i = endIndex;
          continue;
        }
        if (cmd[i] === '`') {
          const { content, endIndex } = extractBacktick(cmd, i);
          if (content.trim()) embeddedCommands.push(content);
          cur += `\`${content}\``;
          i = endIndex;
          continue;
        }
        cur += cmd[i];
        i += 1;
      }
      if (cmd[i] === '"') i += 1;
      continue;
    }

    // Unquoted escape
    if (ch === '\\' && i + 1 < cmd.length) {
      hasToken = true;
      cur += cmd[i + 1];
      i += 2;
      continue;
    }

    // Unquoted command substitution $(...)
    if (ch === '$' && cmd[i + 1] === '(') {
      hasToken = true;
      const { content, endIndex } = extractDollarParen(cmd, i);
      if (content.trim()) embeddedCommands.push(content);
      cur += `$(${content})`;
      i = endIndex;
      continue;
    }

    // Unquoted backtick substitution
    if (ch === '`') {
      hasToken = true;
      const { content, endIndex } = extractBacktick(cmd, i);
      if (content.trim()) embeddedCommands.push(content);
      cur += `\`${content}\``;
      i = endIndex;
      continue;
    }

    // Regular unquoted character
    hasToken = true;
    cur += ch;
    i += 1;
  }

  flushCommand();
  return { commands, embeddedCommands, redirectsOutput };
}

const SHELL_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'do',
  'done',
  'while',
  'until',
  'for',
  'in',
  'case',
  'esac',
  'time',
  '!',
  'nohup',
  'command',
  'exec',
  'builtin',
]);

const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function stripLeadingAssignmentsAndKeywords(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (ENV_ASSIGN_RE.test(t) || SHELL_KEYWORDS.has(t)) {
      idx += 1;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

function addReason(reasons, reason) {
  if (!reasons.includes(reason)) reasons.push(reason);
}

export const POINTER_REFUSAL = 'requires_system_pointer';

function inspectSimpleCommand(rawTokens, projectRoots, heredocs, reasons, depth) {
  if (depth > 8) return;
  let tokens = stripLeadingAssignmentsAndKeywords(rawTokens);
  if (tokens.length === 0) return;

  // Unwrap `env [flags] [VAR=VAL ...] <cmd>`
  if (path.basename(tokens[0]).toLowerCase() === 'env') {
    let idx = 1;
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t === '-u' || t === '-C' || t === '-S') {
        idx += 2;
        continue;
      }
      if (t.startsWith('-') || ENV_ASSIGN_RE.test(t)) {
        idx += 1;
        continue;
      }
      break;
    }
    tokens = stripLeadingAssignmentsAndKeywords(tokens.slice(idx));
    if (tokens.length === 0) return;
  }

  const cmdToken = tokens[0];
  const cmdName = path.basename(cmdToken).toLowerCase();
  const args = tokens.slice(1);

  // This policy is independent of a phone approval. Only inspect executable
  // arguments, so ordinary chat messages can discuss mouse tools.
  const rawInput = args.join(' ') + '\n' + heredocs.map(h => h.body).join('\n');
  if (['cliclick', 'ydotool', 'dotool', 'xte', 'xvkbd'].includes(cmdName) ||
      (cmdName === 'xdotool' && /\b(?:mousemove(?:_relative)?|mousedown|mouseup|click)\b/i.test(rawInput)) ||
      (cmdName === 'steward-helper' && /^(?:click(?:-element|-button)?|move|right-click|drag|scroll|focus-chat-input)$/.test(args[0])) ||
      (/^(?:osascript|swift|python[\d.]*|node|ruby|perl)$/.test(cmdName) &&
       /click\s+at\s*\{|CGWarpMouseCursorPosition|CGEventCreateMouseEvent|mouseCursorPosition|XTestFake(?:Motion|Button)|(?:pyautogui|mouse|robotjs)\s*\.\s*(?:move|click|drag|scroll|mouse|rightClick|doubleClick)/i.test(rawInput))) {
    addReason(reasons, POINTER_REFUSAL);
  }

  // Unwrap `xargs [flags] <cmd>`
  if (cmdName === 'xargs' && args.length > 0) {
    let idx = 0;
    const valueFlags = new Set(['-n', '-I', '-J', '-L', '-P', '-d', '-E', '-s', '-a', '-R']);
    while (idx < args.length && args[idx].startsWith('-')) {
      const flag = args[idx];
      if (flag === '--') {
        idx += 1;
        break;
      }
      idx += valueFlags.has(flag) ? 2 : 1;
    }
    if (idx < args.length) {
      inspectSimpleCommand(args.slice(idx), projectRoots, [], reasons, depth + 1);
    }
    return;
  }

  // Unwrap `find ... -exec <cmd> ... \;`
  if (cmdName === 'find') {
    for (let idx = 0; idx < args.length; idx += 1) {
      if (args[idx] === '-exec' || args[idx] === '-execdir' || args[idx] === '-ok') {
        const sub = [];
        for (let k = idx + 1; k < args.length; k += 1) {
          if (args[k] === ';' || args[k] === '+') break;
          sub.push(args[k]);
        }
        if (sub.length > 0) {
          inspectSimpleCommand(sub, projectRoots, [], reasons, depth + 1);
        }
      }
    }
    return;
  }

  // Recursively inspect `sh/bash/zsh -c "..."` or shell heredocs
  if (SHELL_INTERPRETERS.has(cmdName)) {
    for (let idx = 0; idx < args.length; idx += 1) {
      const a = args[idx];
      if (a === '--') break;
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a) && args[idx + 1]) {
        inspectScript(args[idx + 1], projectRoots, reasons, depth + 1);
        break;
      }
    }
    for (const h of heredocs) {
      if (h.body.trim()) {
        inspectScript(h.body, projectRoots, reasons, depth + 1);
      }
    }
    return;
  }

  // Recursively inspect `eval "..."`
  if (cmdName === 'eval' && args.length > 0) {
    inspectScript(args.join(' '), projectRoots, reasons, depth + 1);
    return;
  }

  // Rule 1: Recursive forced file deletion (rm -rf)
  if (cmdName === 'rm') {
    let hasRecursive = false;
    let hasForce = false;
    for (const a of args) {
      if (a === '--') break;
      if (a === '--recursive') hasRecursive = true;
      else if (a === '--force') hasForce = true;
      else if (a.startsWith('-') && !a.startsWith('--')) {
        if (/[rR]/.test(a)) hasRecursive = true;
        if (/f/.test(a)) hasForce = true;
      }
    }
    if (hasRecursive && hasForce) {
      addReason(reasons, 'Recursive forced file deletion (rm -rf)');
    }
  }

  // Rule 2 & 3: git push --force / git reset --hard
  if (cmdName === 'git') {
    let subIdx = 0;
    const gitValueFlags = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
    while (subIdx < args.length && args[subIdx].startsWith('-')) {
      const flag = args[subIdx];
      subIdx += gitValueFlags.has(flag) ? 2 : 1;
    }
    const subCmd = (args[subIdx] || '').toLowerCase();
    const subArgs = args.slice(subIdx + 1);
    if (subCmd === 'push') {
      const isForce = subArgs.some(
        (a) => a === '--force' || a === '-f' || a === '--force-with-lease' || a.startsWith('--force-with-lease='),
      );
      if (isForce) {
        addReason(reasons, 'Git force push rewrites remote history');
      }
    } else if (subCmd === 'reset') {
      if (subArgs.includes('--hard')) {
        addReason(reasons, 'Hard git reset discards uncommitted changes');
      }
    }
  }

  // Rule 4: Outbound email, message, or external mutation
  if (cmdName === 'mail' || cmdName === 'mailx' || cmdName === 'sendmail' || cmdName === 'smtp') {
    addReason(reasons, 'Outbound email, message, or external mutation');
  } else if (cmdName === 'osascript') {
    const scriptText = [...args, ...heredocs.map((h) => h.body)].join('\n');
    if (/\b(?:Mail|Messages)\b/i.test(scriptText)) {
      addReason(reasons, 'Outbound email, message, or external mutation');
    }
  } else if (cmdName === 'curl') {
    let hasMutation = false;
    for (let idx = 0; idx < args.length; idx += 1) {
      const a = args[idx];
      if ((a === '-X' || a === '--request') && /^(?:POST|PUT|DELETE|PATCH)$/i.test(args[idx + 1] || '')) {
        hasMutation = true;
        break;
      }
      if (/^-X(?:POST|PUT|DELETE|PATCH)$/i.test(a)) {
        hasMutation = true;
        break;
      }
      if (
        a === '-d' ||
        a === '-F' ||
        a === '--data' ||
        a === '--data-raw' ||
        a === '--data-binary' ||
        a === '--data-urlencode' ||
        a === '--form' ||
        a.startsWith('-d') ||
        a.startsWith('--data=') ||
        a.startsWith('--data-raw=') ||
        a.startsWith('--data-binary=')
      ) {
        hasMutation = true;
        break;
      }
    }
    if (hasMutation) {
      addReason(reasons, 'Outbound email, message, or external mutation');
    }
  } else if (cmdName === 'gh') {
    const positional = args.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
    if (positional[0] === 'pr' && positional[1] === 'merge') {
      addReason(reasons, 'Outbound email, message, or external mutation');
    }
  }

  // Rule 5: Modifies host system settings, privileges, or power state
  if (
    cmdName === 'sudo' ||
    cmdName === 'pmset' ||
    cmdName === 'diskutil' ||
    cmdName === 'mkfs' ||
    cmdName.startsWith('mkfs.') ||
    cmdName === 'shutdown' ||
    cmdName === 'reboot' ||
    cmdName === 'halt' ||
    cmdName === 'poweroff'
  ) {
    addReason(reasons, 'Modifies host system settings or privileges');
  } else if (cmdName === 'defaults' && (args[0] || '').toLowerCase() === 'write') {
    addReason(reasons, 'Modifies host system settings or privileges');
  } else if (cmdName === 'launchctl' && ['unload', 'remove'].includes((args[0] || '').toLowerCase())) {
    addReason(reasons, 'Modifies host system settings or privileges');
  } else if (cmdName === 'systemctl' && ['disable', 'mask'].includes((args[0] || '').toLowerCase())) {
    addReason(reasons, 'Modifies host system settings or privileges');
  } else if (cmdName === 'dd' && args.some((a) => /^if=/i.test(a))) {
    addReason(reasons, 'Modifies host system settings or privileges');
  }

  // Rule 6: Deletion outside configured project roots
  if (cmdName === 'rm' || cmdName === 'unlink' || cmdName === 'trash' || cmdName === 'rmdir') {
    let afterDoubleDash = false;
    for (const a of args) {
      if (!afterDoubleDash && a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a.startsWith('-')) {
        continue;
      }
      const candidate = a.trim();
      if ((candidate.startsWith('/') || candidate.startsWith('~')) && !isInsideRoots(candidate, projectRoots)) {
        addReason(reasons, `Deletes file outside project folders: ${candidate}`);
      }
    }
  }
}

function inspectScript(script, projectRoots, reasons, depth) {
  if (depth > 8 || !script || !script.trim()) return;
  const { cleaned, heredocs, embeddedCommands: heredocSubs } = stripHeredocs(script);
  const { commands, embeddedCommands } = parseSimpleCommands(cleaned);

  for (const tokens of commands) {
    inspectSimpleCommand(tokens, projectRoots, heredocs, reasons, depth);
  }
  for (const sub of [...heredocSubs, ...embeddedCommands]) {
    inspectScript(sub, projectRoots, reasons, depth + 1);
  }
}

export function inspectBashCommand(cmd, projectRoots) {
  const reasons = [];
  inspectScript(cmd, projectRoots, reasons, 0);
  return reasons;
}

const SYNTHETIC_OS_INPUT_RE =
  /(?:\bsteward-os(?:\.sh)?\s+(?:focus-window|switch-window|hand-task|ide-action|click-element|act-mark|batch-act|menu-click|relay-message|paste-media|recipe\s+run|open-app|close-app|mouse-click|mouse-move|right-click|mouse-drag|mouse-scroll|click-button|type-text|hotkey|chrome)\b|\bsteward-helper\s+(?:click|click-element|menu-click|right-click|move|drag|scroll|type|paste-media|hotkey|focus|focus-chat-input|click-button)\b|scripts\/(?:macos|linux)\/(?:focus-window|switch-window|hand-task|ide-action|click-element|act-mark|batch-act|menu-click|relay-message|paste-media|open-app|close-app|mouse-click|mouse-move|right-click|mouse-drag|mouse-scroll|click-button|type-text|hotkey|chrome)\.sh\b|\b(?:osascript|cliclick|xdotool|ydotool|wmctrl)\b|\bopen\s+-[a-zA-Z]*a\b)/;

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

const READ_ONLY_STEWARD_OS_ACTIONS = new Set([
  'list-windows',
  'window-context',
  'host-health',
  'idle-time',
  'screen-bounds',
  'inspect-ui',
]);

const READ_ONLY_SIMPLE_BINARIES = new Set([
  'ps', 'pgrep', 'lsof', 'ls', 'cat', 'head', 'tail', 'wc', 'date', 'sw_vers',
  'uname', 'df', 'du', 'which', 'stat', 'pwd', 'hostname', 'uptime', 'grep', 'rg',
  'cut', 'sort', 'uniq', 'tr', 'basename', 'dirname', 'realpath', 'echo', 'printf', 'true',
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'branch', 'rev-parse', 'show', 'ls-files', 'worktree', 'remote', 'describe', 'tag',
]);

// Apply the same delegation boundary to direct input and to embedded batch
// actions. A hand-task payload is agent instructions and is intentionally data.
function operatorDispatchAllowed([action, ...args]) {
  const repositoryInput = text => typeof text !== 'string' ||
    /(?:^|[;&|\n])\s*(?:git\s+(?:-C\s+\S+\s+)?(?:add|commit|push|pull|apply|reset|checkout|switch|restore|merge|rebase|cherry-pick|stash|revert|clean|rm|mv)|apply_patch|(?:npm|pnpm|yarn|bun)\s+(?:run|build|test|install|add|remove)|make(?:\s+(?:test|build|install|clean)|$)|cargo\s+(?:test|build))\b/i.test(text);
  if (action === 'hand-task') return !args.some(a => /^--(?:allow|force)-project-mismatch(?:=|$)/.test(a));
  if (action === 'type-text') return !args.some(repositoryInput);
  if (action === 'act-mark') return !args.some((v, i) => /^(--)?type$/.test(v) && repositoryInput(args[i + 1]));
  if (action === 'chrome') return args[0] !== 'js';
  if (action === 'ide-action') return !args.some(v => /"allowProjectMismatch"\s*:\s*true/.test(v));
  if (action !== 'batch-act') return true;
  try {
    const steps = JSON.parse(args.findLast(a => a.trim().startsWith('[')));
    return Array.isArray(steps) && steps.every(s => s && typeof s === 'object' &&
      s.chrome?.op !== 'js' && (s.type === undefined || !repositoryInput(s.type)));
  } catch {
    return false;
  }
}

// The operator may inspect a repository and drive Steward's OS tools. A coding
// agent owns mutations and builds. Parse executable tokens so quoted relay text
// such as "git add ... && git commit ..." stays data.
export function operatorCommandAllowed(command, depth = 0) {
  if (!command?.trim() || depth > 6) return false;
  const { cleaned, embeddedCommands: substitutions, heredocs } = stripHeredocs(command);
  const { commands, embeddedCommands, redirectsOutput } = parseSimpleCommands(cleaned);
  if (redirectsOutput || !commands.length) return false;
  if (![...substitutions, ...embeddedCommands].every(s => operatorCommandAllowed(s, depth + 1))) return false;
  let dispatcherAssigned = false;
  return commands.every(tokens => {
    for (const token of tokens) {
      if (!ENV_ASSIGN_RE.test(token)) break;
      if (token.startsWith('S=')) dispatcherAssigned = path.basename(token.slice(2)) === 'steward-os.sh';
    }
    const [exe, ...args] = stripLeadingAssignmentsAndKeywords(tokens);
    if (!exe) return true;
    const bin = path.basename(exe);
    if (SHELL_INTERPRETERS.has(bin)) {
      const i = args.findIndex(a => /^-[a-z]*c[a-z]*$/i.test(a));
      if (i >= 0) return operatorCommandAllowed(args[i + 1], depth + 1);
      return !heredocs.length && path.basename(args[0] || '') === 'steward-os.sh' && operatorDispatchAllowed(args.slice(1));
    }
    if (bin === 'steward-os.sh') return operatorDispatchAllowed(args);
    if (bin === '$S' || bin === '${S}') return dispatcherAssigned && operatorDispatchAllowed(args);
    if (bin === 'git') {
      let i = 0;
      while (args[i] === '-C' && args[i + 1]) i += 2;
      if (args[i] === '--no-pager') i++;
      const sub = args[i];
      const rest = args.slice(i + 1);
      if (rest.some(a => /^--(?:output|ext-diff|textconv|exec-path)(?:=|$)/.test(a))) return false;
      if (sub === 'branch' || sub === 'tag') return rest.every(a => ['--list', '--show-current', '-a', '-v', '-vv'].includes(a));
      if (sub === 'remote') return !rest.length || ['-v', 'get-url'].includes(rest[0]);
      if (sub === 'worktree') return rest[0] === 'list';
      return READ_ONLY_GIT_SUBCOMMANDS.has(sub);
    }
    if (bin === 'find') return !args.some(a => /^-(?:delete|exec|execdir|ok|okdir|fprint|fprintf)/.test(a));
    if (bin === 'rg' && args.some(a => a.startsWith('--pre'))) return false;
    if (bin === 'sort' && args.some(a => /^(-[^-]*o|--output)/.test(a))) return false;
    return READ_ONLY_SIMPLE_BINARIES.has(bin) ||
      ['cd', 'sleep', 'jq', 'readlink', 'file', 'mdls', 'mdfind', 'whoami', 'id', 'sw_vers'].includes(bin);
  });
}

export function inspectReadOnlyBashCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return [];
  // Block any shell output redirections or command substitutions that could write files
  if (/(?:^|[^2])>>?\s*[^\s&]|\btee\b|\bchmod\b|\bchown\b|\brm\b|\bmv\b|\bcp\b|\bmkdir\b|\btouch\b|\bkill\b|\bpkill\b|\bopen\b|\bosascript\b/i.test(cmd)) {
    return ['Paused read-only mode blocks file writes, process control, and GUI mutations'];
  }
  // Split top-level segments by ; && || | (respecting simple quotes)
  const segments = cmd
    .replace(/\b2>&1\b|\b2>\/dev\/null\b/g, ' ')
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (let seg of segments) {
    // Allow leading env assignments like S=/path/to/steward-os.sh
    while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s*/.test(seg)) {
      const rest = seg.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s*/, '').trim();
      if (!rest) { seg = ''; break; }
      seg = rest;
    }
    if (!seg) continue;

    // Allow `cd <dir>` as part of a read-only chain
    if (/^cd\s+/.test(seg)) continue;

    // Steward OS scripts: only strictly read-only observation commands (never focus/relay/click/type/open/close/screenshot)
    const stewardOsMatch = seg.match(/(?:steward-os(?:\.sh)?|\$S)\s+([a-z-]+)(.*)$/);
    if (stewardOsMatch) {
      const action = stewardOsMatch[1];
      const rest = stewardOsMatch[2] || '';
      if (READ_ONLY_STEWARD_OS_ACTIONS.has(action)) continue;
      if (action === 'read-window' && /--no-ocr\b/.test(rest)) continue;
      if (action === 'chrome' && /^\s*(?:windows|list-tabs|url|get|wait)\b/.test(rest)) continue;
      if (action === 'ide-action' && /^\s*(?:inspect|read-reply|read-chats)\b/.test(rest)) continue;
      if (action === 'menu-click' && /--search\b/.test(rest)) continue;
      if (action === 'recipe' && /^\s*(?:list|show)\b/.test(rest)) continue;
      return [`Paused read-only mode blocks mutating steward-os action "${action}"`];
    }

    // Git read-only subcommands (handle `git -C <dir> <subcmd>`)
    const gitMatch = seg.match(/^git\s+(?:(?:-C|--git-dir|--work-tree)\s+(?:"[^"]*"|'[^']*'|\S+)\s+)*([a-z-]+)/);
    if (gitMatch) {
      const sub = gitMatch[1];
      if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) {
        if (sub === 'branch' && /\s-[dDmMcC]\b/.test(seg)) {
          return ['Paused read-only mode blocks mutating git branch flags'];
        }
        if (sub === 'worktree' && !/\bworktree\s+list\b/.test(seg)) {
          return ['Paused read-only mode blocks mutating git worktree commands'];
        }
        if (sub === 'tag' && /\s-[dafs]\b/.test(seg)) {
          return ['Paused read-only mode blocks mutating git tag flags'];
        }
        continue;
      }
      return [`Paused read-only mode blocks git subcommand "${sub}"`];
    }

    if (/^pmset\s+-g\b/.test(seg)) continue;
    if (/^tmux\s+list-(?:sessions|windows|panes)\b/.test(seg)) continue;

    const firstToken = seg.split(/\s+/)[0]?.replace(/^["']|["']$/g, '') || '';
    const bin = path.basename(firstToken);
    if (READ_ONLY_SIMPLE_BINARIES.has(bin)) continue;

    return [`Paused read-only mode allows only read-only observation commands (blocked "${bin || seg.slice(0, 40)}")`];
  }
  return [];
}

function isLivePausedFromRuntimeFile() {
  if (process.env.STEWARD_ENFORCE_LIVE_PAUSE !== '1') return false;
  try {
    const home = process.env.STEWARD_HOME || path.join(os.homedir(), '.steward');
    const runtimePath = path.join(home, '.control-runtime.json');
    const raw = fs.readFileSync(runtimePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed?.state === 'paused' || parsed?.state === 'quit';
  } catch {
    return false;
  }
}

export function inspectFileMutationPath(rawFilePath, projectRoots) {
  const filePath = String(rawFilePath || '').trim();
  if (!filePath) return [];
  const resolved = path.resolve(expandHome(filePath));
  const home = os.homedir();
  const stewardHome = path.resolve(expandHome(process.env.STEWARD_HOME || path.join(home, '.steward')));

  // Hard-protect sensitive auth, shell startup, SSH/cloud credentials, and Steward control files
  const protectedExact = new Set([
    path.join(home, '.zshrc'),
    path.join(home, '.zprofile'),
    path.join(home, '.bashrc'),
    path.join(home, '.bash_profile'),
    path.join(home, '.profile'),
    path.join(stewardHome, 'config.json'),
    path.join(stewardHome, 'auth.json'),
    path.join(stewardHome, '.internal-token'),
    path.join(stewardHome, '.control-runtime.json'),
  ]);
  if (protectedExact.has(resolved)) {
    return [`Modifies protected configuration or credential file: ${filePath}`];
  }

  const protectedDirs = [
    path.join(home, '.ssh'),
    path.join(home, '.gnupg'),
    path.join(home, '.aws'),
  ];
  for (const dir of protectedDirs) {
    if (resolved === dir || resolved.startsWith(dir + path.sep)) {
      return [`Modifies sensitive credential directory: ${filePath}`];
    }
  }

  const safeExtraRoots = [
    '/tmp',
    '/private/tmp',
    os.tmpdir(),
    path.join(stewardHome, 'skills'),
    path.join(stewardHome, 'recipes'),
    path.join(stewardHome, 'memory'),
    path.join(stewardHome, 'media'),
    path.join(stewardHome, 'screenshots'),
  ];

  if (isInsideRoots(resolved, [...projectRoots, ...safeExtraRoots])) {
    return [];
  }

  return [`Writes or edits file outside allowed project folders: ${filePath}`];
}

async function requestMidTurnPhoneApproval({ toolName, targetSummary, reasons }) {
  const approvalUrl = (process.env.STEWARD_APPROVAL_URL || '').trim();
  if (!approvalUrl) return false;
  const token = (process.env.STEWARD_INTERNAL_TOKEN || '').trim();
  const channel = (process.env.STEWARD_CHANNEL || 'general').trim();
  try {
    const res = await fetch(approvalUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-steward-internal-token': token } : {}),
      },
      body: JSON.stringify({
        channel,
        toolName,
        targetSummary,
        reasons,
      }),
      signal: AbortSignal.timeout(85_000),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.approved === true);
  } catch {
    return false;
  }
}

async function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    process.exit(0);
  }

  if (!raw.trim()) process.exit(0);

  const isReadOnlyMode = process.env.STEWARD_READ_ONLY_MODE === '1' || isLivePausedFromRuntimeFile();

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

  if (!isReadOnlyMode && process.env.STEWARD_OPERATOR_ONLY === '1') {
    const edit = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch'].includes(toolName);
    if (edit || (toolName === 'Bash' && !operatorCommandAllowed(toolInput.command))) {
      process.stderr.write('BLOCKED_OPERATOR_ONLY: Delegate code and Git changes to the verified coding agent via steward-os.sh hand-task.\n');
      process.exit(2);
    }
  }

  // Skip guard only when Steward explicitly marks a user-approved confirmation execution (never bypasses read-only pause mode)
  if (!isReadOnlyMode && process.env.STEWARD_SKIP_TOOL_GUARD === '1') {
    process.exit(0);
  }

  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'NotebookEdit') {
    const filePath = String(toolInput.file_path || toolInput.path || toolInput.notebook_path || '');
    if (isReadOnlyMode) {
      process.stderr.write(`BLOCKED_PAUSED_READ_ONLY: Paused read-only mode blocks ${toolName} on ${filePath.slice(0, 120)}\n`);
      process.exit(2);
    }
    const reasons = inspectFileMutationPath(filePath, projectRoots);
    if (reasons.length > 0) {
      const approved = await requestMidTurnPhoneApproval({
        toolName,
        targetSummary: `${toolName} ${filePath}`,
        reasons,
      });
      if (!approved) {
        process.stderr.write(`BLOCKED_REQUIRES_PHONE_CONFIRMATION: ${reasons.join('; ')} [file=${filePath.slice(0, 120)}]\n`);
        process.exit(2);
      }
    }
    process.exit(0);
  }

  if (toolName === 'Bash' && typeof toolInput.command === 'string') {
    const cmd = toolInput.command;
    if (isReadOnlyMode) {
      const roReasons = inspectReadOnlyBashCommand(cmd);
      if (roReasons.length > 0) {
        process.stderr.write(`BLOCKED_PAUSED_READ_ONLY: ${roReasons.join('; ')} [cmd=${cmd.slice(0, 120)}]\n`);
        process.exit(2);
      }
      process.exit(0);
    }
    const reasons = inspectBashCommand(cmd, projectRoots);
    if (reasons.includes(POINTER_REFUSAL)) {
      process.stderr.write('requires_system_pointer: Skipped mouse input. Use a direct control action.\n');
      process.exit(2);
    }
    if (reasons.length > 0) {
      const approved = await requestMidTurnPhoneApproval({
        toolName: 'Bash',
        targetSummary: cmd,
        reasons,
      });
      if (!approved) {
        process.stderr.write(`BLOCKED_REQUIRES_PHONE_CONFIRMATION: ${reasons.join('; ')} [cmd=${cmd.slice(0, 120)}]\n`);
        process.exit(2);
      }
    }
    if (SYNTHETIC_OS_INPUT_RE.test(cmd)) {
      markSyntheticActivity();
    }
  }

  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main();
}
