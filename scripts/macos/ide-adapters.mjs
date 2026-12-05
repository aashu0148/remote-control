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
  return [el.title, el.description, el.help, el.value, el.domId]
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

  // Prefer newly appeared clickable items (popovers/modals/drawers) when at least 1 real item appeared
  const preferredPool =
    newlyAppeared.filter((i) => i.role !== 'AXStaticText').length > 0
      ? newlyAppeared.filter((i) => i.role !== 'AXStaticText')
      : newlyAppeared.length > 0
        ? newlyAppeared
        : allCandidates.filter((i) => i.role !== 'AXStaticText');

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
    if (deduped.length >= 25) break;
  }

  return {
    chats: deduped,
    newlyAppearedCount: newlyAppeared.length,
  };
}

function findMatchingElement(ui, spec) {
  const els = ui?.elements || [];
  const roles = spec.roles ? new Set(spec.roles.map((r) => r.toLowerCase())) : null;
  const exact = (spec.exactLabels || []).map((s) => s.toLowerCase());
  const contains = (spec.containsLabels || []).map((s) => s.toLowerCase());
  const excludes = (spec.excludeLabels || []).map((s) => s.toLowerCase());
  const region =
    spec.region ||
    (spec.minXRatio !== undefined || spec.maxXRatio !== undefined || spec.minYRatio !== undefined || spec.maxYRatio !== undefined
      ? { minX: spec.minXRatio, maxX: spec.maxXRatio, minY: spec.minYRatio, maxY: spec.maxYRatio }
      : null);

  const hits = [];
  for (const el of els) {
    if (roles && !roles.has(String(el.role || '').toLowerCase())) continue;
    if (region && !inRatioRegion(el, ui, region)) continue;
    const texts = elementAllText(el);
    if (excludes.length > 0 && texts.some((t) => excludes.some((ex) => t.includes(ex)))) continue;
    if (exact.length > 0 && !texts.some((t) => exact.includes(t))) continue;
    if (contains.length > 0 && !texts.some((t) => contains.some((c) => t.includes(c)))) continue;
    hits.push(el);
  }
  return hits;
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
      const btn = (ui?.elements || []).find((e) =>
        e.role === 'AXButton' && /^conversation:\s*/i.test(elementLabel(e)),
      );
      if (btn) return elementLabel(btn).replace(/^conversation:\s*/i, '').trim();
      return '';
    },
    historyRegion: { minX: 0.35, maxX: 1.0, minY: 0.06, maxY: 0.92 },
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
    async mouseClick(x, y) {
      await execFileAsync(path.join(scriptsMacDir, 'mouse-click.sh'), [String(Math.round(x)), String(Math.round(y))], {
        timeout: 5000,
      });
      return { clicked: true, method: 'mouse_click', x, y };
    },
    async typeText(text, pressEnter = true) {
      if (helperBin) {
        const args = pressEnter ? ['type', text, '--enter'] : ['type', text];
        await execFileAsync(helperBin, args, { timeout: 8000 });
        return { typed: true };
      }
      await execFileAsync(
        path.join(scriptsMacDir, 'type-text.sh'),
        pressEnter ? [text, '--enter'] : [text],
        { timeout: 8000 },
      );
      return { typed: true };
    },
    async hotkey(combo) {
      await execFileAsync(path.join(scriptsMacDir, 'hotkey.sh'), [combo], { timeout: 5000 });
      return { sent: true };
    },
    async readText(pid, app, windowId) {
      if (helperBin) {
        const ax = await runJson(helperBin, ['read-ax', String(pid), windowId || ''], 8000);
        return { source: 'accessibility', text: ax.text || '', focusedTitle: ax.focusedTitle || '', trusted: ax.trusted !== false };
      }
      return runJson(path.join(scriptsMacDir, 'read-window.sh'), [String(pid), app, windowId || '', '--no-ocr'], 8000);
    },
  };
}

async function tryClickSpecs(deps, pid, windowId, specs, cachedUi = null) {
  // Fast path: match directly against the already-inspected live AX tree of THIS exact window
  // and click its exact center via CGEvent (instant & reliable on React/Radix/Base-UI Electron buttons!).
  if (cachedUi?.elements?.length) {
    for (const spec of specs) {
      const hits = findMatchingElement(cachedUi, spec);
      if (hits.length > 0) {
        const target = spec.preferLast ? hits[hits.length - 1] : hits[0];
        if (typeof target.x === 'number' && typeof target.y === 'number' && target.width > 0 && target.height > 0) {
          const cx = target.x + target.width * 0.5;
          const cy = target.y + target.height * 0.5;
          // Prefer AX element click if mocked/non-coordinate test overrides clickElement, otherwise direct click
          if (deps.preferClickElement) {
            const axRes = await deps.clickElement(pid, windowId, spec).catch(() => ({ clicked: false }));
            if (axRes?.clicked) return axRes;
          }
          const mRes = await deps.mouseClick(cx, cy).catch(() => ({ clicked: false }));
          if (mRes?.clicked) {
            return {
              clicked: true,
              label: elementLabel(target),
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
    const res = await deps.clickElement(pid, windowId, spec).catch(() => ({ clicked: false }));
    if (res?.clicked) return res;
  }
  return { clicked: false };
}

/**
 * Executes a direct, verified IDE quick action (no AI agent!) on the target window.
 */
export async function runIdeAction(params, injectedDeps) {
  const deps = injectedDeps || createMacDeps();
  const { action, agentKind, pid, app, windowId, bundleId = '', panel: requestedPanel = 'auto', chatTitle = '', chatIndex, message = '' } = params;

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

  // Read-only reply fetch does NOT need to steal focus unless needed
  if (action === 'read-reply') {
    const read = await deps.readText(pid, app, windowId).catch(() => ({ text: '', trusted: false }));
    const ui = await deps.inspectUI(pid, windowId, false).catch(() => ({ trusted: false, elements: [] }));
    const activeTitle = adapter.getActiveChatTitle ? adapter.getActiveChatTitle(ui) : '';
    return {
      ok: true,
      verified: Boolean(read.text || ui.trusted),
      action,
      adapter: adapter.id,
      windowId,
      app,
      selectedChat: activeTitle || undefined,
      replyText: read.text || '',
      detail: activeTitle ? `Active chat: ${activeTitle}` : 'Read latest window output',
    };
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

  const activePanel = adapter.detectPanel ? adapter.detectPanel(beforeUi, requestedPanel) : undefined;
  const newChatSpecs = adapter.newChatSpecsFor ? adapter.newChatSpecsFor(activePanel) : adapter.newChatSpecs;
  const historySpecs = adapter.historySpecsFor ? adapter.historySpecsFor(activePanel) : adapter.historySpecs;
  const ensurePanelSpecs = adapter.ensurePanelSpecsFor ? adapter.ensurePanelSpecsFor(activePanel) : adapter.ensurePanelSpecs || [];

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
    const beforeTitle = adapter.getActiveChatTitle ? adapter.getActiveChatTitle(beforeUi) : '';
    const beforeRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));
    const beforeComposer = findChatComposerElement(beforeUi, adapter.composerLabels);

    let clickRes = await tryClickSpecs(deps, pid, windowId, newChatSpecs, beforeUi);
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
      const hadNamedChat = Boolean(
        beforeTitle && !/^(new\s+(chat|session|conversation|thread)|claude code|codex|cursor|conductor)$/i.test(beforeTitle),
      );
      const titleChanged = Boolean(beforeTitle && afterTitle !== beforeTitle);
      const beforeLen = (beforeRead.text || '').trim().length;
      const afterLen = (afterRead.text || '').trim().length;
      // Only treat text change as clearing a chat when it substantially changed (not merely closing a small popover!)
      const chatClearedOrReplaced = beforeLen > 120 && (afterLen < beforeLen * 0.5 || afterLen < 80);
      const textChanged = Boolean(beforeRead.text && afterRead.text !== beforeRead.text);
      const composerReady = Boolean(afterComposer && (!afterComposer.value || afterComposer.value.trim() === ''));
      const composerChanged = Boolean(beforeComposer?.value && afterComposer && afterComposer.value !== beforeComposer.value);

      if (hadNamedChat) {
        // Strict: if a named conversation was open, it MUST no longer show that exact same chat title (or its transcript cleared)!
        return { focusOk, verified: focusOk && (titleChanged || chatClearedOrReplaced), titleChanged };
      }
      if (beforeLen > 80) {
        return { focusOk, verified: focusOk && (titleChanged || textChanged || composerChanged), titleChanged };
      }
      return { focusOk, verified: focusOk && (titleChanged || textChanged || composerChanged || composerReady), titleChanged };
    };

    let check = checkNewChatVerified();
    // If a popover/history dropdown was open, the first click only dismissed the popover — click New Chat once more!
    if (!check.verified && check.focusOk) {
      const retryClick = await tryClickSpecs(deps, pid, windowId, newChatSpecs, afterUi);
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

    return {
      ok: true,
      verified: true,
      action,
      adapter: adapter.id,
      panel: activePanel,
      windowId,
      app,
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

    // Also if Antigravity's Conversations sidebar is ALREADY open, read it directly without toggling it closed!
    const sidebarAlreadyOpen =
      adapter.id === 'antigravity' &&
      (beforeUi.elements || []).some((e) => e.role === 'AXButton' && /^conversations$/i.test(elementLabel(e)));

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

    let extracted = extractChatItems(sidebarAlreadyOpen ? { elements: [] } : baselineUi, afterUi, {
      region: adapter.historyRegion,
    });

    // For apps whose sidebar is already open (e.g. Conductor, Claude, Codex, or Antigravity with sidebar already toggled open):
    // if clicking Toggle Sidebar closed it or sidebar wasn't toggled, scan the sidebar region directly.
    if (extracted.chats.length === 0 && adapter.sidebarAlwaysVisible) {
      extracted = extractChatItems({ elements: [] }, afterUi, { region: adapter.sidebarRegion || adapter.historyRegion });
    }
    if (extracted.chats.length === 0 && clickRes.clicked && /toggle sidebar/i.test(clickRes.label || '')) {
      // Sidebar may have already been open and got toggled closed -> toggle it right back open!
      await tryClickSpecs(deps, pid, windowId, historySpecs, afterUi);
      await deps.sleep(450);
      const reopenedUi = await deps.inspectUI(pid, windowId, true).catch(() => afterUi);
      extracted = extractChatItems(afterUi, reopenedUi, { region: adapter.historyRegion });
      afterUi = reopenedUi;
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

    const beforeTitle = adapter.getActiveChatTitle ? adapter.getActiveChatTitle(beforeUi) : '';
    const beforeRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));

    // Determine whether the history list/sidebar/popover is ALREADY open in beforeUi.
    // Never mistake the active chat's top header/rename title button (yRatio < 0.14) for a history list item!
    const historyAlreadyOpen =
      Boolean(adapter.sidebarAlwaysVisible) ||
      (beforeUi.elements || []).some((e) => {
        const lbl = elementLabel(e);
        return /^(conversations|search sessions|filter sessions|past sessions|chat history)$/i.test(lbl);
      });

    const notHeaderTitle = (_raw, el) => {
      if (adapter.sidebarAlwaysVisible) return false;
      const ry = beforeUi?.windowHeight > 0 ? (el.y - beforeUi.windowY) / beforeUi.windowHeight : 0;
      return ry < 0.15 && el.role === 'AXButton';
    };

    let uiWithHistory = beforeUi;
    let currentItems = historyAlreadyOpen
      ? extractChatItems({ elements: [] }, beforeUi, {
          region: adapter.historyRegion,
          excludePredicate: notHeaderTitle,
        }).chats
      : [];

    const findTarget = (items) => {
      if (wantedTitle) {
        const exact = items.find((c) => c.title.toLowerCase() === wantedTitle.toLowerCase());
        if (exact) return exact;
        const partial = items.find(
          (c) =>
            c.title.toLowerCase().includes(wantedTitle.toLowerCase()) ||
            wantedTitle.toLowerCase().includes(c.title.toLowerCase()),
        );
        if (partial) return partial;
      }
      if (wantedIdx >= 0 && wantedIdx < items.length) return items[wantedIdx];
      return null;
    };

    let targetItem = findTarget(currentItems);
    if (!targetItem && historySpecs.length > 0) {
      const openedHist = await tryClickSpecs(deps, pid, windowId, historySpecs, beforeUi);
      if (openedHist.clicked) {
        await deps.sleep(500);
        uiWithHistory = await deps.inspectUI(pid, windowId, true).catch(() => beforeUi);
        const extracted = extractChatItems(beforeUi, uiWithHistory, {
          region: adapter.historyRegion,
          excludePredicate: notHeaderTitle,
        });
        currentItems = extracted.chats;
        targetItem = findTarget(currentItems);
        // Also try full-window search in case popover is positioned outside historyRegion
        if (!targetItem) {
          const wider = extractChatItems(beforeUi, uiWithHistory, { excludePredicate: notHeaderTitle });
          targetItem = findTarget(wider.chats);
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
        // Click slightly toward the left side of the row text (avoiding right-side hover Archive/More buttons!)
        const safeX =
          targetItem.width && targetItem.width > 120
            ? Math.round(targetItem.x - targetItem.width * 0.22)
            : targetItem.x;
        const mRes = await deps.mouseClick(safeX, targetItem.y);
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
        error: `Could not locate chat "${wantedTitle || `#${wantedIdx + 1}`}" inside ${adapter.displayName}'s history list.`,
      };
    }

    await deps.sleep(600);
    let postFocus = await deps.verifyFocus(pid, windowId).catch(() => focus);
    let afterUi = await deps.inspectUI(pid, windowId, true).catch(() => ({ elements: [] }));
    let afterTitle = adapter.getActiveChatTitle ? adapter.getActiveChatTitle(afterUi) : '';
    let afterRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));

    const chosenLabel = targetItem?.title || wantedTitle || clickRes.label || 'selected chat';
    const checkSwitched = () => {
      const focusOk = postFocus?.verified !== false && postFocus?.focused !== false;
      const chosenPrefix = chosenLabel.toLowerCase().slice(0, 18);
      const titleMatchesChosen =
        Boolean(afterTitle) &&
        (afterTitle.toLowerCase().includes(chosenPrefix) ||
          chosenLabel.toLowerCase().includes(afterTitle.toLowerCase().slice(0, 18)));
      const titleChanged = Boolean(afterTitle && afterTitle !== beforeTitle);
      const beforeNorm = (beforeRead.text || '').trim();
      const afterNorm = (afterRead.text || '').trim();
      const textChanged = Boolean(afterNorm && afterNorm !== beforeNorm);
      return {
        focusOk,
        verified: focusOk && (titleMatchesChosen || titleChanged || textChanged),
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
        afterTitle = adapter.getActiveChatTitle ? adapter.getActiveChatTitle(afterUi) : '';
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
        await deps.mouseClick(closeSidebarBtn.x + closeSidebarBtn.width * 0.5, closeSidebarBtn.y + closeSidebarBtn.height * 0.5).catch(() => undefined);
        await deps.sleep(350);
        afterUi = await deps.inspectUI(pid, windowId, true).catch(() => afterUi);
        afterTitle = adapter.getActiveChatTitle ? adapter.getActiveChatTitle(afterUi) : '';
        afterRead = await deps.readText(pid, app, windowId).catch(() => afterRead);
        sw = checkSwitched();
      }
    }

    if (!sw.verified) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        selectedChat: chosenLabel,
        focus: postFocus,
        error: `Clicked "${chosenLabel}" in ${adapter.displayName}, but could not verify that the chat switched.`,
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
      selectedChat: afterTitle || chosenLabel,
      buttonClicked: chosenLabel,
      method: clickRes.method,
      replyText: afterRead.text || '',
      detail: `Switched ${adapter.displayName} to "${afterTitle || chosenLabel}"`,
      focus: postFocus,
    };
  }

  // === ACTION: SEND MESSAGE ===
  if (action === 'send-message') {
    const cleanMsg = String(message || '').trim();
    if (!cleanMsg) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        focus,
        error: 'Message text is required.',
      };
    }

    const beforeRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));
    const composer = findChatComposerElement(beforeUi, adapter.composerLabels);
    if (!composer) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        focus,
        error: `Could not locate ${adapter.displayName}'s chat input box inside "${beforeUi.windowTitle || app}".`,
      };
    }

    // Focus the exact chat composer (never the code editor!)
    const cx = composer.x + composer.width * 0.5;
    const cy = composer.y + composer.height * 0.5;
    await deps.mouseClick(cx, cy);
    await deps.sleep(140);

    // Paste & press Enter
    await deps.typeText(cleanMsg, true);
    await deps.sleep(450);

    // Check if the message is still sitting unsent inside the composer — if so, click the app's Send button!
    let afterUi = await deps.inspectUI(pid, windowId, true).catch(() => ({ elements: [] }));
    let afterComposer = findChatComposerElement(afterUi, adapter.composerLabels);
    const snippet = cleanMsg.slice(0, 24).toLowerCase();
    const stillInComposer = Boolean(
      afterComposer?.value && afterComposer.value.toLowerCase().includes(snippet),
    );
    let sendButtonUsed = '';
    if (stillInComposer && adapter.sendButtonSpecs?.length) {
      const sendClick = await tryClickSpecs(deps, pid, windowId, adapter.sendButtonSpecs, afterUi);
      if (sendClick.clicked) {
        sendButtonUsed = sendClick.label || 'Send message';
        await deps.sleep(450);
        afterUi = await deps.inspectUI(pid, windowId, true).catch(() => afterUi);
        afterComposer = findChatComposerElement(afterUi, adapter.composerLabels);
      }
    }

    const postFocus = await deps.verifyFocus(pid, windowId).catch(() => focus);
    const afterRead = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));
    const focusStillGood = postFocus?.verified !== false && postFocus?.focused !== false;

    const composerStillHasMessage = Boolean(
      afterComposer?.value && afterComposer.value.toLowerCase().includes(snippet),
    );
    const appearedInTranscript = Boolean(afterRead.text && afterRead.text.toLowerCase().includes(snippet));
    const textChanged = Boolean(afterRead.text && afterRead.text !== beforeRead.text);
    const stopButtonVisible = (afterUi.elements || []).some((e) => {
      if (e.role !== 'AXButton') return false;
      const hay = elementAllText(e).join(' ');
      return (adapter.stopButtonLabels || []).some((lbl) => hay.includes(lbl));
    });
    const composerCleared = Boolean(afterComposer && (!afterComposer.value || !composerStillHasMessage));

    const delivered =
      focusStillGood &&
      !composerStillHasMessage &&
      (appearedInTranscript || textChanged || stopButtonVisible || composerCleared);

    if (!delivered) {
      return {
        ok: false,
        verified: false,
        action,
        adapter: adapter.id,
        panel: activePanel,
        windowId,
        app,
        delivered: false,
        focus: postFocus,
        error: composerStillHasMessage
          ? `Typed message into ${adapter.displayName}, but it stayed in the input box and was not submitted.`
          : !focusStillGood
            ? `Window focus left ${app} before the message could be delivered.`
            : `Could not verify that the message was delivered to ${adapter.displayName}.`,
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
      delivered: true,
      buttonClicked: sendButtonUsed || undefined,
      method: sendButtonUsed ? 'composer_paste_and_send_button' : 'composer_paste_and_enter',
      replyText: afterRead.text || '',
      detail: `Delivered message to ${adapter.displayName}`,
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
