import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const HEAD_READ_BYTES = 24 * 1024;
const TAIL_READ_BYTES = 48 * 1024;
const USER_REQ_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g;
const WORKSPACE_LINE_RE = /Active Workspaces:\s*\n-\s*([^\n\r"]+)/;
const ACTIVE_DOC_RE = /Active Document:\s*([^\n\r("]+)/;

async function readHeadAndTail(filePath, size) {
  const fh = await fs.open(filePath, 'r');
  try {
    const headLen = Math.min(size, HEAD_READ_BYTES);
    const headBuf = Buffer.alloc(headLen);
    await fh.read(headBuf, 0, headLen, 0);

    let tailText = '';
    if (size > headLen) {
      const tailOffset = Math.max(headLen, size - TAIL_READ_BYTES);
      const tailLen = size - tailOffset;
      const tailBuf = Buffer.alloc(tailLen);
      await fh.read(tailBuf, 0, tailLen, tailOffset);
      tailText = tailBuf.toString('utf8');
    }
    return {
      headText: headBuf.toString('utf8'),
      tailText,
    };
  } finally {
    await fh.close();
  }
}

function parseJsonLinesLoose(chunk) {
  const out = [];
  for (const line of chunk.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{') || !t.endsWith('}')) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      // ignore partial boundary line
    }
  }
  return out;
}

function extractUserRequestsFromText(raw) {
  const matches = [];
  let m;
  USER_REQ_RE.lastIndex = 0;
  while ((m = USER_REQ_RE.exec(raw)) !== null) {
    const clean = m[1].trim();
    if (clean) matches.push(clean);
  }
  return matches;
}

function inferTitleFromPrompt(promptText, fallbackId) {
  if (!promptText) return fallbackId;
  const firstLine = promptText.split('\n')[0].replace(/\s+/g, ' ').trim();
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

function inferWorkspaceFromMetadata(raw) {
  const wsMatch = raw.match(WORKSPACE_LINE_RE);
  if (wsMatch?.[1]?.trim()?.startsWith('/')) {
    return wsMatch[1].trim();
  }
  const docMatch = raw.match(ACTIVE_DOC_RE);
  if (!docMatch?.[1]) return undefined;
  const fullPath = docMatch[1].trim();
  if (!fullPath.startsWith('/')) return undefined;
  const parts = fullPath.split('/').filter(Boolean);
  const pkgIdx = parts.findIndex(
    (p) => p === 'packages' || p === 'src' || p === 'docs' || p === 'scripts' || p === 'tests' || p === 'game',
  );
  if (pkgIdx > 0) {
    return '/' + parts.slice(0, pkgIdx).join('/');
  }
  const dir = path.dirname(fullPath);
  return dir && dir !== '.' && dir !== '/' ? dir : undefined;
}

/**
 * Rung-1 zero-cursor reader for Antigravity local conversation transcripts (`<30 ms` for 10 chats).
 * Uses bounded head+tail `fd.read` slices so multi-megabyte transcripts are never loaded in full.
 */
export async function readAntigravityLocalChats(options = {}) {
  const limit = Math.max(1, Math.min(30, Number(options.limit ?? 10)));
  const defaultChars = limit >= 8 ? 320 : 650;
  const maxChars = Math.max(100, Math.min(2400, Number(options.maxCharsPerChat ?? defaultChars)));
  const brainDir = options.brainDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

  let entries;
  try {
    entries = await fs.readdir(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === 'tempmediaStorage' || ent.name.startsWith('.')) continue;
    const transcriptPath = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = await fs.stat(transcriptPath);
      if (st.isFile() && st.size > 20) {
        candidates.push({ id: ent.name, transcriptPath, mtimeMs: st.mtimeMs, size: st.size });
      }
    } catch {
      // skip dirs without transcript.jsonl
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const selected = candidates.slice(0, limit);

  const summaries = await Promise.all(
    selected.map(async (item, index) => {
      const { headText, tailText } = await readHeadAndTail(item.transcriptPath, item.size);
      const headObjs = parseJsonLinesLoose(headText);
      const tailObjs = tailText ? parseJsonLinesLoose(tailText) : [];
      const allObjs = [...headObjs, ...tailObjs];

      const collectPrompts = (objs) => {
        const prompts = [];
        for (const o of objs) {
          if (typeof o?.content !== 'string') continue;
          const reqs = extractUserRequestsFromText(o.content);
          if (reqs.length > 0) {
            prompts.push(...reqs);
          } else if (o.type === 'USER_INPUT' && o.content.trim()) {
            prompts.push(o.content.trim());
          }
        }
        return prompts;
      };

      const headUserReqs = collectPrompts(headObjs);
      const tailUserReqs = collectPrompts(tailObjs);
      const firstPrompt = headUserReqs[0] || tailUserReqs[0] || '';
      const latestPrompt = tailUserReqs[tailUserReqs.length - 1] || headUserReqs[headUserReqs.length - 1] || firstPrompt;

      let latestReply = '';
      for (let i = allObjs.length - 1; i >= 0; i--) {
        const o = allObjs[i];
        if (o?.type === 'PLANNER_RESPONSE' && typeof o.content === 'string' && o.content.trim()) {
          latestReply = o.content.trim();
          break;
        }
      }

      const combinedContent = allObjs
        .map((o) => (typeof o?.content === 'string' ? o.content : ''))
        .filter(Boolean)
        .join('\n');
      const lastEntry = allObjs[allObjs.length - 1];
      const updatedAt =
        (typeof lastEntry?.created_at === 'string' && lastEntry.created_at) || new Date(item.mtimeMs).toISOString();
      const workspace = inferWorkspaceFromMetadata(combinedContent);

      return {
        index,
        conversationId: item.id,
        title: inferTitleFromPrompt(firstPrompt, item.id),
        updatedAt,
        ...(workspace ? { workspaceName: path.basename(workspace), workspace } : {}),
        firstPrompt: firstPrompt.slice(0, 180),
        ...(latestPrompt && latestPrompt !== firstPrompt ? { latestPrompt: latestPrompt.slice(0, 180) } : {}),
        latestReply: latestReply.slice(0, maxChars),
      };
    }),
  );

  return summaries;
}

/**
 * Single-call multi-chat reader (`ide-action read-chats`).
 * 1. Uses zero-cursor local transcripts on Antigravity (<30 ms, zero focus steal, safe while Paused) unless `preferUi: true`.
 * 2. Otherwise performs a fast single-pass UI sidebar sweep (keeps sidebar open, adaptive 50 ms delta poll, restores active chat).
 */
export async function executeReadChatsAction(ctx) {
  const {
    adapter,
    pid,
    app,
    windowId,
    bundleId = '',
    limit: rawLimit = 10,
    maxCharsPerChat: rawMaxChars,
    preferUi = false,
    readOnlyMode = process.env.STEWARD_READ_ONLY_MODE === '1',
    deps,
    runSingleAction,
    extractChatFromRaw,
  } = ctx;

  const limit = Math.max(1, Math.min(25, Number(rawLimit || 10)));
  const maxChars = Math.max(100, Math.min(2400, Number(rawMaxChars ?? (limit >= 8 ? 320 : 650))));

  if (adapter.id === 'antigravity' && !preferUi) {
    const localChats = await readAntigravityLocalChats({
      limit,
      maxCharsPerChat: maxChars,
      brainDir: ctx.brainDir,
    });
    if (localChats.length > 0) {
      return {
        ok: true,
        verified: true,
        action: 'read-chats',
        adapter: adapter.id,
        windowId,
        app,
        source: 'local_transcripts',
        count: localChats.length,
        chats: localChats,
        detail: `Read ${localChats.length} recent Antigravity conversations directly from local transcripts (0 UI clicks).`,
      };
    }
  }

  if (ctx.localOnly) {
    return { ok: false, verified: false, error: 'No local transcripts available' };
  }
  if (readOnlyMode) {
    const single = await runSingleAction({
      action: 'read-reply',
      agentKind: adapter.id,
      pid,
      app,
      windowId,
      bundleId,
    });
    return {
      ok: Boolean(single?.ok),
      verified: Boolean(single?.ok),
      action: 'read-chats',
      adapter: adapter.id,
      windowId,
      app,
      source: 'active_window_readonly',
      count: single?.ok ? 1 : 0,
      chats: single?.ok
        ? [
            {
              index: 0,
              title: single.selectedChat || app,
              workspaceName: single.conversationWorkspace,
              workspaceMismatch: single.workspaceMismatch,
              latestReply: String(single.replyText || '').slice(-maxChars),
            },
          ]
        : [],
      detail: 'Steward is in read-only mode; returned currently visible chat without clicking sidebar.',
    };
  }

  // Fast single-pass GUI sidebar sweep
  const beforeReply = await runSingleAction({
    action: 'read-reply',
    agentKind: adapter.id,
    pid,
    app,
    windowId,
    bundleId,
  }).catch(() => null);
  const initialTitle = beforeReply?.selectedChat || '';

  const listed = await runSingleAction({
    action: 'list-chats',
    agentKind: adapter.id,
    pid,
    app,
    windowId,
    bundleId,
  });
  if (!listed?.ok || !Array.isArray(listed.chats) || listed.chats.length === 0) {
    return {
      ok: false,
      verified: false,
      action: 'read-chats',
      adapter: adapter.id,
      windowId,
      app,
      count: 0,
      chats: [],
      error: listed?.error || `No chat history items found in ${app}.`,
    };
  }

  const targets = listed.chats.slice(0, limit);
  const results = [];
  let prevDigest = '';

  for (let i = 0; i < targets.length; i++) {
    const item = targets[i];
    if (initialTitle && i === 0 && item.title === initialTitle && beforeReply?.replyText) {
      prevDigest = beforeReply.replyText.slice(-300);
      results.push({
        index: i,
        title: item.title,
        ...(beforeReply.workspaceMismatch
          ? {
              workspaceMismatch: true,
              workspaceName: beforeReply.conversationWorkspace,
            }
          : {}),
        latestReply: String(beforeReply.replyText).slice(-maxChars),
      });
      continue;
    }

    // Click sidebar link directly via AXPress first (fast, keeps sidebar open!), falling back to row click
    let clicked = false;
    if (item.role === 'AXLink' || item.title) {
      const axClick = await deps
        .clickElement(pid, windowId, {
          roles: item.role ? [item.role] : ['AXLink', 'AXButton', 'AXRow'],
          containsLabels: [item.title],
          forceMouseClick: false,
        })
        .catch(() => ({ clicked: false }));
      clicked = Boolean(axClick?.clicked);
    }
    if (!clicked && typeof item.x === 'number' && typeof item.y === 'number') {
      const safeX = item.width && item.width > 120 ? Math.round(item.x - item.width * 0.22) : item.x;
      const mClick = await deps.mouseClick(safeX, item.y, { pid, windowId }).catch(() => ({ clicked: false }));
      clicked = Boolean(mClick?.clicked);
    }

    let text = '';
    for (let poll = 0; poll < 7; poll++) {
      await deps.sleep(55);
      const raw = await deps.readText(pid, app, windowId).catch(() => ({ text: '' }));
      const extracted = extractChatFromRaw ? extractChatFromRaw(raw.text || '') : raw.text || '';
      const digest = extracted.slice(-300);
      if (extracted && digest !== prevDigest) {
        text = extracted;
        prevDigest = digest;
        break;
      }
      text = extracted;
    }

    results.push({
      index: i,
      title: item.title,
      clicked,
      latestReply: String(text || '').slice(-maxChars),
    });
  }

  if (initialTitle && results.length > 1) {
    await deps
      .clickElement(pid, windowId, {
        roles: ['AXLink', 'AXButton', 'AXRow'],
        containsLabels: [initialTitle],
        forceMouseClick: false,
      })
      .catch(() => undefined);
  }

  return {
    ok: results.length > 0,
    verified: results.length > 0,
    action: 'read-chats',
    adapter: adapter.id,
    windowId,
    app,
    source: 'ui_sweep',
    count: results.length,
    chats: results,
    detail: `Swept ${results.length} chats in ${app}.`,
  };
}
