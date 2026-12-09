/**
 * Shared helpers for normalizing, validating, and matching IDE chat bindings on AgentTask.
 *
 * A task bound to a chat stores `{ chatTitle, chatPanel }` independently of `windowTitle`
 * (which in multi-chat IDEs like VS Code changes whenever another tab becomes active and
 * must never be treated as a chat identity).
 */

const PLACEHOLDER_CHAT_TITLE_RE =
  /^(?:untitled(?:[-\s]*\d+)?|new\s+(?:chat|session|conversation|thread|task)|claude(?:\s+code)?|codex|cursor|conductor|chat|copilot)$/i;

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
  return !clean || PLACEHOLDER_CHAT_TITLE_RE.test(clean);
}

/**
 * Returns a clean chat title suitable for persisting as a task's bound chat,
 * or `undefined` if empty or a generic placeholder (e.g. "Untitled", "Claude Code", "New chat").
 */
export function sanitizeBoundChatTitle(title?: string | null): string | undefined {
  const clean = normalizeChatTitle(title);
  if (!clean || PLACEHOLDER_CHAT_TITLE_RE.test(clean)) return undefined;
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
