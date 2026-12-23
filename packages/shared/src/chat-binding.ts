/**
 * Shared helpers for normalizing, validating, and matching IDE chat bindings on AgentTask.
 *
 * A task bound to a chat stores `{ chatTitle, chatPanel }` independently of `windowTitle`
 * (which in multi-chat IDEs like VS Code changes whenever another tab becomes active and
 * must never be treated as a chat identity).
 */

const PLACEHOLDER_CHAT_TITLE_RE =
  /^(?:untitled(?:[-\s]*\d+)?|new\s+(?:chat|session|conversation|thread|task)|claude(?:\s+code)?|codex|cursor|conductor|chat|copilot|welcome|settings|explorer|search|source\s+control|run\s+and\s+debug|extensions|problems|output|terminal|debug\s+console|outline|timeline)$/i;

const FILENAME_LIKE_CHAT_TITLE_RE =
  /^(?:[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}|makefile|dockerfile|jenkinsfile|procfile|gemfile|rakefile|podfile|cartfile|brewfile|vagrantfile|cmakelists\.txt|readme|license|changelog|notice)$/i;

export function normalizeChatTitle(title?: string | null): string {
  return String(title ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeChatPanel(panel?: string | null): string | undefined {
  const clean = String(panel ?? '')
    .trim()
    .toLowerCase();
  if (!clean || clean === 'auto') return undefined;
  return clean;
}

export function isPlaceholderChatTitle(title?: string | null): boolean {
  const clean = normalizeChatTitle(title);
  return !clean || PLACEHOLDER_CHAT_TITLE_RE.test(clean) || FILENAME_LIKE_CHAT_TITLE_RE.test(clean);
}

/**
 * Returns a clean chat title suitable for persisting as a task's bound chat,
 * or `undefined` if empty, a generic placeholder (e.g. "Untitled", "Claude Code", "New chat"),
 * or a code/editor filename (e.g. "server.ts", "package.json", "Makefile").
 */
export function sanitizeBoundChatTitle(title?: string | null): string | undefined {
  const clean = normalizeChatTitle(title);
  if (!clean || PLACEHOLDER_CHAT_TITLE_RE.test(clean) || FILENAME_LIKE_CHAT_TITLE_RE.test(clean)) return undefined;
  return clean;
}

function isWordBoundaryMatch(longer: string, shorter: string): boolean {
  if (!longer.startsWith(shorter)) return false;
  if (longer.length === shorter.length) return true;
  const nextChar = longer[shorter.length];
  return !/[a-z0-9]/i.test(nextChar);
}

/**
 * Compares an expected bound chat title against a live observed chat title.
 * - Exact case-insensitive match succeeds.
 * - Generic placeholders (e.g. "Claude Code", "Untitled") never match a named chat.
 * - Handles UI ellipsis truncation ("Coin counter and shop po…" vs "Coin counter and shop potions").
 * - Handles shorthand prefix matches ("Coin counter" vs "Coin counter and shop potions") on a word boundary.
 */
export function chatTitlesMatch(expectedRaw?: string | null, actualRaw?: string | null): boolean {
  const expected = normalizeChatTitle(expectedRaw);
  const actual = normalizeChatTitle(actualRaw);
  if (!expected || !actual) return false;
  if (expected.toLowerCase() === actual.toLowerCase()) return true;

  if (isPlaceholderChatTitle(expected) || isPlaceholderChatTitle(actual)) {
    return false;
  }

  const expTruncated = /(?:\.\.\.|…)+$/.test(expected);
  const actTruncated = /(?:\.\.\.|…)+$/.test(actual);
  const expBase = expected.replace(/(?:\.\.\.|…)+$/g, '').trim().toLowerCase();
  const actBase = actual.replace(/(?:\.\.\.|…)+$/g, '').trim().toLowerCase();
  if (!expBase || !actBase) return false;
  if (expBase === actBase) return true;

  if (actTruncated && actBase.length >= 6 && expBase.startsWith(actBase)) return true;
  if (expTruncated && expBase.length >= 6 && actBase.startsWith(expBase)) return true;

  const minLen = Math.min(expBase.length, actBase.length);
  if (minLen >= 6) {
    if (actBase.length > expBase.length && isWordBoundaryMatch(actBase, expBase)) return true;
    if (expBase.length > actBase.length && isWordBoundaryMatch(expBase, actBase)) return true;
  }

  return false;
}

export interface WorkspaceUiElementHint {
  role?: string;
  title?: string;
  description?: string;
  help?: string;
  value?: string;
}

export interface WorkspaceMismatchInput {
  rawText?: string | null;
  uiElements?: WorkspaceUiElementHint[];
  windowProjectPath?: string | null;
  windowProjectName?: string | null;
  windowTitle?: string | null;
  conversationWorkspace?: string | null;
}

export interface WorkspaceMismatchInfo {
  mismatch: boolean;
  reason?: 'different_workspace_banner' | 'workspace_folder_mismatch';
  bannerText?: string;
  conversationWorkspace?: string;
  windowWorkspace?: string;
  detail?: string;
}

export const DIFFERENT_WORKSPACE_BANNER_RE =
  /\b(?:this\s+)?conversation\s+(?:is\s+in|belongs\s+to)\s+(?:a\s+different|another)\s+workspace\b/i;

const SELECT_PROJECT_CURRENT_RE = /\bselect\s+project\s*,\s*current\s*:\s*([^\n,;]+)/i;
const EXPLICIT_WORKSPACE_LINE_RE = /^(?:workspace|project)\s*:\s*([^\n]+)$/i;
const PLACEHOLDER_WORKSPACE_RE =
  /^(?:none|no\s+workspace|no\s+folder(?:\s+opened)?|default|auto|untitled|select\s+project|playground|antigravity(?:\s+ide)?|agent\s+manager|conversations|new\s+conversation|local|web|agent|running|idle|settings)$/i;

function normalizeWorkspacePathLike(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[.,;:!?]+$/, '')
    .replace(/\/+$/, '');
}

function workspaceBasename(raw: string): string {
  const clean = normalizeWorkspacePathLike(raw);
  if (!clean) return '';
  const parts = clean.split('/').filter(Boolean);
  return (parts[parts.length - 1] ?? clean).trim();
}

function isMeaningfulWorkspaceLabel(raw?: string | null): boolean {
  const clean = normalizeWorkspacePathLike(String(raw ?? ''));
  if (!clean || clean.length < 2 || clean.length > 180) return false;
  if (PLACEHOLDER_WORKSPACE_RE.test(clean)) return false;
  return true;
}

function looksLikePathOrRepoSlug(raw: string): boolean {
  const clean = normalizeWorkspacePathLike(raw);
  if (!isMeaningfulWorkspaceLabel(clean)) return false;
  if (clean.startsWith('/') || clean.startsWith('~/')) return true;
  // Single folder/repo slug like "sword-game", "remote-control", "my_repo"
  if (/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(clean) && !/\s/.test(clean)) {
    return true;
  }
  return false;
}

export function workspacesMatch(
  conversationWorkspaceRaw?: string | null,
  windowProjectPathRaw?: string | null,
  windowProjectNameRaw?: string | null,
): boolean {
  const convClean = normalizeWorkspacePathLike(String(conversationWorkspaceRaw ?? ''));
  const winPath = normalizeWorkspacePathLike(String(windowProjectPathRaw ?? ''));
  const winName = normalizeWorkspacePathLike(String(windowProjectNameRaw ?? ''));
  if (!convClean || (!winPath && !winName)) return true;

  const convIsPath = convClean.startsWith('/') || convClean.startsWith('~/');
  const winIsPath = winPath.startsWith('/') || winPath.startsWith('~/');
  if (convIsPath && winIsPath) {
    const convLower = convClean.toLowerCase();
    const winLower = winPath.toLowerCase();
    if (convLower === winLower) return true;
    if (convLower.startsWith(`${winLower}/`) || winLower.startsWith(`${convLower}/`)) return true;
    return false;
  }

  const convBase = workspaceBasename(convClean).toLowerCase();
  const winTargets = new Set(
    [winName, winPath ? workspaceBasename(winPath) : '']
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  if (winTargets.size === 0) return true;
  if (winTargets.has(convBase)) return true;

  const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const convCompact = compact(convBase);
  if (convCompact.length >= 3) {
    for (const target of winTargets) {
      if (compact(target) === convCompact) return true;
    }
  }
  return false;
}

/**
 * Extracts a conversation's active title from raw AX text when present (e.g. `Conversation: <title>`),
 * ignoring placeholders and bare repo/app names.
 */
export function extractActiveChatTitleFromText(
  rawText?: string | null,
  options?: { app?: string; windowTitle?: string; projectName?: string; projectPath?: string },
): string | undefined {
  const text = String(rawText ?? '');
  const forbidden = new Set<string>(
    [
      options?.app,
      options?.projectName,
      options?.projectPath ? workspaceBasename(options.projectPath) : undefined,
      'antigravity',
      'antigravity ide',
      'agent manager',
      'conversation log',
      'you said',
      'agent said',
      'agent working',
    ]
      .map((s) => normalizeChatTitle(s).toLowerCase())
      .filter(Boolean),
  );

  for (const rawLine of text.split(/\r?\n/).slice(0, 40)) {
    const line = rawLine.trim();
    const m = line.match(/^conversation\s*:\s*(.+)$/i);
    if (m) {
      const candidate = sanitizeBoundChatTitle(m[1]);
      if (candidate && !forbidden.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
  }

  const winTitle = normalizeChatTitle(options?.windowTitle);
  if (winTitle && !forbidden.has(winTitle.toLowerCase())) {
    const firstSeg = winTitle.split(/\s+[—–]\s+/)[0]?.trim() ?? '';
    const candidate = sanitizeBoundChatTitle(firstSeg);
    if (candidate && !forbidden.has(candidate.toLowerCase())) {
      return candidate;
    }
  }

  return undefined;
}

/**
 * Detects when the conversation currently displayed in an IDE window belongs to a different
 * workspace than the window's open folder — either via Antigravity's explicit banner
 * ("This conversation is in a different workspace.") or via a workspace selector/header mismatch.
 */
export function detectConversationWorkspaceMismatch(input: WorkspaceMismatchInput): WorkspaceMismatchInfo {
  const rawText = String(input.rawText ?? '');
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const uiTexts: string[] = [];
  for (const el of input.uiElements ?? []) {
    for (const field of [el.title, el.description, el.help, el.value]) {
      const clean = normalizeChatTitle(field);
      if (clean) uiTexts.push(clean);
    }
  }

  // 1. Extract explicit conversation workspace from params, UI, or header text
  let conversationWorkspace = isMeaningfulWorkspaceLabel(input.conversationWorkspace)
    ? normalizeWorkspacePathLike(String(input.conversationWorkspace))
    : undefined;

  if (!conversationWorkspace) {
    for (const textItem of [...uiTexts, ...lines.slice(0, 60)]) {
      const selMatch = textItem.match(SELECT_PROJECT_CURRENT_RE);
      if (selMatch?.[1] && isMeaningfulWorkspaceLabel(selMatch[1])) {
        conversationWorkspace = normalizeWorkspacePathLike(selMatch[1]);
        break;
      }
      const wsMatch = textItem.match(EXPLICIT_WORKSPACE_LINE_RE);
      if (wsMatch?.[1] && isMeaningfulWorkspaceLabel(wsMatch[1])) {
        conversationWorkspace = normalizeWorkspacePathLike(wsMatch[1]);
        break;
      }
    }
  }

  // Also inspect Antigravity header line immediately above "Restart to Update" / "## Conversation Log"
  if (!conversationWorkspace && lines.length > 0) {
    const headerMarkerIdx = lines.findIndex(
      (l, idx) =>
        idx < 12 &&
        (/^##\s*Conversation Log$/i.test(l) ||
          /^Restart to Update$/i.test(l) ||
          DIFFERENT_WORKSPACE_BANNER_RE.test(l)),
    );
    if (headerMarkerIdx > 0) {
      const headerCandidates = lines.slice(0, headerMarkerIdx);
      for (const hc of headerCandidates) {
        if (/^conversation\s*:/i.test(hc) || /^##\s*/.test(hc)) continue;
        if (looksLikePathOrRepoSlug(hc)) {
          conversationWorkspace = normalizeWorkspacePathLike(hc);
          break;
        }
      }
    }
  }

  const windowWorkspace =
    normalizeWorkspacePathLike(String(input.windowProjectPath ?? '')) ||
    normalizeWorkspacePathLike(String(input.windowProjectName ?? '')) ||
    undefined;

  // 2. Check for explicit cross-workspace banner in AX text or UI elements
  const bannerFromText = lines.find((l) => DIFFERENT_WORKSPACE_BANNER_RE.test(l));
  const bannerFromUi = !bannerFromText ? uiTexts.find((t) => DIFFERENT_WORKSPACE_BANNER_RE.test(t)) : undefined;
  const bannerText = bannerFromText ?? bannerFromUi;

  if (bannerText) {
    // Also try to pick up "Open <workspace>" / "Switch to <workspace>" right beside the banner
    if (!conversationWorkspace) {
      const openMatch = [...uiTexts, ...lines].find((t) =>
        /^(?:open|switch\s+to)\s+(?:workspace\s+)?([a-z0-9._/~-]{2,80})$/i.test(t),
      );
      const m = openMatch?.match(/^(?:open|switch\s+to)\s+(?:workspace\s+)?([a-z0-9._/~-]{2,80})$/i);
      if (m?.[1] && looksLikePathOrRepoSlug(m[1]) && !/^ide$/i.test(m[1])) {
        conversationWorkspace = normalizeWorkspacePathLike(m[1]);
      }
    }
    return {
      mismatch: true,
      reason: 'different_workspace_banner',
      bannerText,
      conversationWorkspace,
      windowWorkspace,
      detail: `Active conversation is in a different workspace${conversationWorkspace ? ` ("${conversationWorkspace}")` : ''}${windowWorkspace ? ` than this window ("${windowWorkspace}")` : ''}: "${bannerText}"`,
    };
  }

  // 3. Compare conversation's workspace against the window's open folder/project
  if (
    conversationWorkspace &&
    windowWorkspace &&
    !workspacesMatch(conversationWorkspace, input.windowProjectPath, input.windowProjectName)
  ) {
    return {
      mismatch: true,
      reason: 'workspace_folder_mismatch',
      conversationWorkspace,
      windowWorkspace,
      detail: `Active conversation belongs to workspace "${conversationWorkspace}", which does not match this window's folder "${windowWorkspace}".`,
    };
  }

  return {
    mismatch: false,
    conversationWorkspace,
    windowWorkspace,
  };
}
