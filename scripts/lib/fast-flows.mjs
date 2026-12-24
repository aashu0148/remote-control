#!/usr/bin/env node
/**
 * Fast-path OS workflows & reusable recipe manager for Steward:
 *   - switch-window <query-or-window-id>
 *   - hand-task <target-query-or-window-id> <message> [--new-chat] [--panel <claude|codex|auto>] [--media <json-array>]
 *   - recipe <list|save|run|show|delete> [args...]
 *
 * Invoked via `scripts/steward-os.sh <action> ...` so every mutating action automatically
 * acquires a synthetic-activity lease and stays cross-platform.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { inspectBashCommand, POINTER_REFUSAL } from '../steward-tool-guard.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  buildDeliveryVerification,
  extractChatContent,
  messageAlreadyInChat,
  messageNewlyAppearedInChat,
  stripRoutingPreamble,
} from '../macos/ide-adapters.mjs';
import {
  appsMatch,
  isDedicatedIdeApp,
  isSameAppFamily,
  loadRepoHistory,
  normalizeRepoPath,
  pathsMatchRepo,
  resolveRepoHandoffTarget,
  resolveRepoPreference,
  resolveWindowWorkspacePath,
  verifyWindowMatchesRepo,
} from './repo-context.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCRIPTS_DIR = path.resolve(__dirname, '..');
const OS_DISPATCHER = path.join(SCRIPTS_DIR, 'steward-os.sh');
const STEWARD_HOME = path.resolve(process.env.STEWARD_HOME || path.join(os.homedir(), '.steward'));
const RECIPES_DIR = path.join(STEWARD_HOME, 'recipes');

function refusePointerRecipe(script) {
  if (inspectBashCommand(script, []).includes(POINTER_REFUSAL)) {
    console.log(JSON.stringify({ ok: false, skipped: true, reason: POINTER_REFUSAL, error: 'Skipped recipe. It needs your mouse.' }));
    process.exit(1);
  }
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'my', 'this', 'that', 'window', 'windows', 'tab', 'app', 'application',
  'ide', 'agent', 'chat', 'session', 'instance', 'panel', 'pane', 'please', 'pls', 'one',
  'with', 'in', 'on', 'of', 'for', 'to', 'into', 'open', 'running', 'current', 'active',
]);

const IDE_QUICK_KINDS = new Set(['antigravity', 'vscode', 'conductor', 'cursor', 'claude', 'codex']);

const APP_ALIASES = [
  {
    id: 'vscode',
    patterns: [/\bvs\s*code\b/i, /\bvscode\b/i, /\bvisual\s+studio\s+code\b/i, /\bcode\b/i],
    matches: (w) =>
      w.agentKind === 'vscode' ||
      String(w.app || '').toLowerCase() === 'code' ||
      String(w.app || '').toLowerCase().includes('visual studio code') ||
      String(w.bundleId || '').toLowerCase().includes('vscode'),
  },
  {
    id: 'antigravity-ide',
    patterns: [/\bantigravity\s+ide\b/i, /\bagy\s+ide\b/i],
    matches: (w) => String(w.app || '').trim().toLowerCase() === 'antigravity ide',
  },
  {
    id: 'antigravity',
    patterns: [/\bantigravity\b/i, /\bagy\b/i],
    matches: (w) => w.agentKind === 'antigravity' || String(w.app || '').toLowerCase().includes('antigravity'),
  },
  {
    id: 'cursor',
    patterns: [/\bcursor\b/i],
    matches: (w) => w.agentKind === 'cursor' || String(w.app || '').toLowerCase().includes('cursor'),
  },
  {
    id: 'conductor',
    patterns: [/\bconductor\b/i],
    matches: (w) => w.agentKind === 'conductor' || String(w.app || '').toLowerCase().includes('conductor'),
  },
  {
    id: 'claude',
    patterns: [/\bclaude(?:\s+code)?\b/i],
    matches: (w) =>
      w.agentKind === 'claude' ||
      String(w.app || '').toLowerCase().includes('claude') ||
      String(w.title || '').toLowerCase().includes('claude'),
  },
  {
    id: 'codex',
    patterns: [/\bcodex\b/i],
    matches: (w) =>
      w.agentKind === 'codex' ||
      String(w.app || '').toLowerCase().includes('codex') ||
      String(w.title || '').toLowerCase().includes('codex'),
  },
  {
    id: 'chatgpt',
    patterns: [/\bchatgpt\b/i],
    matches: (w) => w.agentKind === 'chatgpt' || String(w.app || '').toLowerCase().includes('chatgpt'),
  },
  {
    id: 'chrome',
    patterns: [/\bgoogle\s+chrome\b/i, /\bchrome\b/i],
    matches: (w) => String(w.app || '').toLowerCase().includes('chrome'),
  },
  {
    id: 'safari',
    patterns: [/\bsafari\b/i],
    matches: (w) => String(w.app || '').toLowerCase().includes('safari'),
  },
  {
    id: 'arc',
    patterns: [/\barc\b/i],
    matches: (w) => String(w.app || '').toLowerCase() === 'arc',
  },
  {
    id: 'terminal',
    patterns: [/\bterminal\b/i, /\biterm2?\b/i, /\bghostty\b/i, /\bwarp\b/i, /\bkitty\b/i, /\balacritty\b/i],
    matches: (w) => /\b(terminal|iterm|ghostty|warp|kitty|alacritty|wezterm)\b/i.test(String(w.app || '')),
  },
];

function classifyKind(win) {
  const app = String(win.app || '').toLowerCase();
  const bundle = String(win.bundleId || '').toLowerCase();
  if (app.includes('antigravity') || bundle.includes('antigravity')) return 'antigravity';
  if (app === 'code' || app.includes('visual studio code') || bundle.includes('vscode')) return 'vscode';
  if (app.includes('conductor') || bundle.includes('conductor')) return 'conductor';
  if (app.includes('cursor') || bundle.includes('todesktop.230313mzl4w4u92')) return 'cursor';
  if (app.includes('claude') || bundle.includes('anthropic.claude')) return 'claude';
  if (app.includes('codex') || bundle.includes('openai.codex')) return 'codex';
  if (app.includes('chatgpt') || bundle.includes('openai.chat')) return 'chatgpt';
  if (/\b(terminal|iterm|ghostty|warp|kitty|alacritty|wezterm)\b/.test(app)) return 'terminal';
  return 'other';
}

function normalizeStr(s) {
  return String(s || '').toLowerCase().replace(/[_/\\]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function compactAlnum(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function resolveWindowFromList(windows, rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query || !Array.isArray(windows) || windows.length === 0) {
    return { best: null, matches: [], ambiguous: false, panelHint: undefined };
  }

  let panelHint;
  if (/\b(?:vs\s*code|vscode|visual\s+studio\s+code)\b/i.test(query)) {
    if (/\bclaude(?:\s+code)?\b/i.test(query)) panelHint = 'claude';
    else if (/\bcodex\b/i.test(query)) panelHint = 'codex';
  }

  const enriched = windows.map((w) => ({ ...w, agentKind: w.agentKind || classifyKind(w) }));
  const exactId = enriched.find((w) => String(w.id || '').toLowerCase() === query.toLowerCase());
  if (exactId) {
    return { best: exactId, matches: [exactId], ambiguous: false, panelHint };
  }

  const matchedAliases = [];
  let remainder = query;
  for (const alias of APP_ALIASES) {
    if ((alias.id === 'claude' || alias.id === 'codex') && panelHint === alias.id) {
      for (const pat of alias.patterns) {
        remainder = remainder.replace(new RegExp(pat.source, 'gi'), ' ');
      }
      continue;
    }
    if (alias.patterns.some((p) => p.test(remainder))) {
      matchedAliases.push(alias);
      for (const pat of alias.patterns) {
        remainder = remainder.replace(new RegExp(pat.source, 'gi'), ' ');
      }
    }
  }

  const qualifierTokens = remainder
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .map((t) => t.replace(/^-+|-+$/g, ''))
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));

  const scored = [];
  for (const win of enriched) {
    const hay = normalizeStr([win.app, win.title, win.documentPath || '', win.projectPath || ''].join(' '));
    const hayCompact = compactAlnum([win.app, win.title, win.documentPath || '', win.projectPath || ''].join(' '));
    const titleNorm = normalizeStr(win.title);

    let score = 0;
    const matchedAlias = matchedAliases.length > 0 && matchedAliases.some((a) => a.matches(win));
    if (matchedAliases.length > 0) {
      if (matchedAlias) {
        score += 45;
        if (String(win.app || '').trim().toLowerCase() === query.trim().toLowerCase()) {
          score += 15;
        }
      } else {
        continue;
      }
    }
    if (matchedAliases.length === 0 && String(win.app || '').toLowerCase() === query.toLowerCase()) {
      score += 60;
    }

    let qualifierHits = 0;
    for (const tok of qualifierTokens) {
      const tokCompact = compactAlnum(tok);
      const tokSpaced = tok.replace(/-/g, ' ');
      if (hay.includes(tok) || hay.includes(tokSpaced) || (tokCompact.length >= 3 && hayCompact.includes(tokCompact))) {
        qualifierHits += 1;
        score += 30;
        if (titleNorm.includes(tok) || titleNorm.includes(tokSpaced)) score += 10;
      }
    }

    const matchedAllQualifiers = qualifierTokens.length === 0 || qualifierHits === qualifierTokens.length;
    if (qualifierTokens.length > 0 && matchedAllQualifiers) score += 20;

    if (score === 0) {
      const qNorm = normalizeStr(query);
      if (qNorm.length >= 3 && (hay.includes(qNorm) || hayCompact.includes(compactAlnum(qNorm)))) {
        score = 25;
      }
    }

    if (score > 0) scored.push({ win, score, matchedAllQualifiers });
  }

  if (scored.length === 0) {
    return { best: null, matches: [], ambiguous: false, panelHint };
  }

  const fullMatches = qualifierTokens.length > 0 ? scored.filter((s) => s.matchedAllQualifiers) : scored;
  const pool = fullMatches.length > 0 ? fullMatches : scored;

  if (qualifierTokens.length > 0 && fullMatches.length === 0 && !scored.some((s) => s.score > 45)) {
    return { best: null, matches: scored.map((s) => s.win), ambiguous: scored.length > 1, panelHint };
  }

  pool.sort((a, b) => b.score - a.score);
  const topScore = pool[0].score;
  const topCandidates = pool.filter((s) => topScore - s.score <= 10);
  if (topCandidates.length === 1) {
    return { best: topCandidates[0].win, matches: [topCandidates[0].win], ambiguous: false, panelHint };
  }
  return { best: null, matches: topCandidates.map((s) => s.win), ambiguous: true, panelHint };
}

function parseJsonLine(raw) {
  const lines = String(raw || '').trim().split('\n').filter((l) => l.trim().startsWith('{') || l.trim().startsWith('['));
  const target = lines.pop() || String(raw || '').trim();
  return JSON.parse(target);
}

async function runPlatformScript(action, args = [], timeoutMs = 20000) {
  const platformDir = process.platform === 'darwin' ? 'macos' : 'linux';
  const scriptPath = path.join(SCRIPTS_DIR, platformDir, `${action}.sh`);
  const { stdout } = await execFileAsync(scriptPath, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, STEWARD_HOME, STEWARD_SCRIPTS_DIR: SCRIPTS_DIR },
  });
  return stdout.trim();
}

async function listLiveWindows() {
  const raw = await runPlatformScript('list-windows', [], 8000);
  const parsed = parseJsonLine(raw);
  if (!Array.isArray(parsed) || (process.platform === 'darwin' && parsed.length === 0)) {
    throw new Error('Window inventory unavailable. Check desktop access before retrying through the host.');
  }
  return parsed;
}

function summarizeWin(w) {
  return {
    id: w.id,
    app: w.app,
    pid: w.pid,
    title: w.title,
    bundleId: w.bundleId || '',
    agentKind: w.agentKind || classifyKind(w),
    ...(w.projectPath ? { projectPath: w.projectPath } : {}),
    ...(w.gitBranch ? { gitBranch: w.gitBranch } : {}),
  };
}

function detectExplicitAppInQuery(query) {
  const q = String(query || '').trim();
  if (!q) return '';
  if (/\b(?:antigravity\s+ide|agy\s+ide)\b/i.test(q)) return 'Antigravity IDE';
  if (/\b(?:code\s*-\s*insiders|vs\s*code\s+insiders|vscode\s+insiders)\b/i.test(q)) return 'Code - Insiders';
  if (/\b(?:vs\s*code|vscode|visual\s+studio\s+code)\b/i.test(q)) return 'Code';
  if (/\bcursor\b/i.test(q)) return 'Cursor';
  if (/\bconductor\b/i.test(q)) return 'Conductor';
  if (/\bwindsurf\b/i.test(q)) return 'Windsurf';
  if (/\bclaude(?:\s+code)?\b/i.test(q)) return 'Claude';
  if (/\bcodex\b/i.test(q)) return 'Codex';
  if (/\bchatgpt\b/i.test(q)) return 'ChatGPT';
  if (/\b(?:antigravity|agy)\b/i.test(q)) return 'Antigravity';
  return '';
}

function stripAppTokensFromQuery(query) {
  let rem = String(query || '').trim();
  for (const alias of APP_ALIASES) {
    for (const pat of alias.patterns) {
      rem = rem.replace(new RegExp(pat.source, 'gi'), ' ');
    }
  }
  return rem.replace(/\s+/g, ' ').trim();
}

async function cmdSwitchWindow(args) {
  const query = args.join(' ').trim();
  if (!query) {
    console.log(JSON.stringify({ ok: false, verified: false, error: 'Usage: switch-window <query-or-window-id>' }));
    process.exit(1);
  }
  const windows = await listLiveWindows();
  const resolved = resolveWindowFromList(windows, query);
  if (!resolved.best) {
    console.log(
      JSON.stringify({
        ok: false,
        verified: false,
        ambiguous: resolved.ambiguous,
        query,
        matches: resolved.matches.map(summarizeWin),
        error: resolved.ambiguous
          ? `Multiple windows match "${query}". Specify a window ID or more specific title.`
          : `No open window matched "${query}".`,
      }),
    );
    process.exit(1);
  }

  const win = resolved.best;
  let focusOut = '';
  let focusErr = null;
  try {
    focusOut = await runPlatformScript('focus-window', [String(win.pid), win.app, String(win.id), win.bundleId || ''], 10000);
  } catch (err) {
    focusOut = String(err.stdout || '').trim();
    focusErr = String(err.stderr || err.message || 'focus-window failed').trim();
  }

  let focusJson = {};
  try {
    focusJson = focusOut ? parseJsonLine(focusOut) : {};
  } catch {}

  const ok = !focusErr && focusJson.verified !== false && focusJson.focused !== false;
  console.log(
    JSON.stringify({
      ok,
      verified: Boolean(ok),
      window: summarizeWin(win),
      focus: focusJson,
      error: ok ? undefined : focusJson.reason || focusErr || `Failed to switch focus to ${win.app}`,
    }),
  );
  process.exit(ok ? 0 : 1);
}

export async function executeHandTask(args, injectedDeps = null) {
  let newChat = false;
  let panel = '';
  let chatTitle = '';
  let mediaJson = '';
  let repoFlag = '';
  let appFlag = '';
  let allowProjectMismatch = false;
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--new-chat') {
      newChat = true;
    } else if (a === '--panel' && i + 1 < args.length) {
      panel = args[++i];
    } else if (a === '--chat' && i + 1 < args.length) {
      chatTitle = args[++i];
    } else if (a === '--media' && i + 1 < args.length) {
      mediaJson = args[++i];
    } else if ((a === '--repo' || a === '--project') && i + 1 < args.length) {
      repoFlag = args[++i];
    } else if (a === '--app' && i + 1 < args.length) {
      appFlag = args[++i];
    } else if (a === '--allow-project-mismatch' || a === '--force-project-mismatch') {
      allowProjectMismatch = true;
    } else {
      positional.push(a);
    }
  }

  const targetQuery = (positional[0] || '').trim();
  const rawMessage = positional.slice(1).join(' ').trim();
  let mediaPaths = [];
  if (mediaJson) {
    try {
      const parsed = JSON.parse(mediaJson);
      if (Array.isArray(parsed)) mediaPaths = parsed.filter((x) => typeof x === 'string' && x.trim());
    } catch {}
  }

  if (!targetQuery || (!rawMessage && mediaPaths.length === 0)) {
    return {
      exitCode: 1,
      payload: {
        ok: false,
        verified: false,
        delivered: false,
        error: 'Usage: hand-task <target-query-or-window-id> <message> [--repo <path-or-name>] [--app <app-name>] [--allow-project-mismatch] [--new-chat] [--panel <claude|codex|auto>] [--chat <title>] [--media <json-array>]',
      },
    };
  }

  const runScript = injectedDeps?.runPlatformScript || runPlatformScript;
  const getWindows = injectedDeps?.listLiveWindows || listLiveWindows;
  const stewardHome = injectedDeps?.stewardHome || STEWARD_HOME;
  const history = injectedDeps?.history || loadRepoHistory({ stewardHome });
  const skipDiskInspection = Boolean(injectedDeps?.skipDiskInspection);

  const windows = (await getWindows()).map(w => ({ ...w }));
  const exactIdWin = windows.find((w) => String(w.id || '').toLowerCase() === targetQuery.toLowerCase()) || null;

  if (!exactIdWin && /^(?:mac-(?:ax-)?\d|x11-)/i.test(targetQuery)) {
    return { exitCode: 1, payload: {
      ok: false, refused: true, verified: false, delivered: false, reason: 'no_window',
      error: 'The selected window has closed. Choose a current window.',
    } };
  }

  const queryWithoutApp = stripAppTokensFromQuery(targetQuery);
  const namedApp = windows.find(w => appsMatch(targetQuery, w.app))?.app;
  const queryExplicitApp = !exactIdWin ? namedApp || detectExplicitAppInQuery(targetQuery) : '';
  const queryRepoPref = !exactIdWin
    ? resolveRepoPreference(targetQuery, history) || (queryWithoutApp ? resolveRepoPreference(queryWithoutApp, history) : null)
    : null;
  const activeRepoPref = repoFlag ? resolveRepoPreference(repoFlag, history) : queryRepoPref;
  let intendedRepo = activeRepoPref?.repoPath || '';
  let expectedApp = appFlag.trim() || exactIdWin?.app || queryExplicitApp;

  // A project name can refer to the selected checkout, even if an older
  // checkout with the same name is in history. Absolute paths stay strict.
  const name = repoFlag || (!exactIdWin ? queryWithoutApp : '');
  if (name && !name.includes('/') && name !== '~') {
    const key = s => s.toLowerCase().replace(/[\s_-]+/g, '-');
    const scope = (exactIdWin ? [exactIdWin] : windows).filter(w =>
      expectedApp ? appsMatch(expectedApp, w.app) : isDedicatedIdeApp(w.app));
    // Raw OS inventory may have only AX document paths or IDE metadata.
    // Do not seed this lookup with a guessed folder from history.
    await Promise.all(scope.map(async w => {
      if (w.projectPath) return;
      const ws = injectedDeps?.resolveWorkspace ? await injectedDeps.resolveWorkspace(w)
        : await resolveWindowWorkspacePath(w, { windows, skipDiskInspection });
      if (ws?.projectPath) w.projectPath = ws.projectPath;
    }));
    const live = scope.filter(w => w.projectPath && key(path.basename(w.projectPath)) === key(name));
    const paths = new Set(live.map(w => normalizeRepoPath(w.projectPath)));
    if (paths.size > 1) {
      return { exitCode: 1, payload: { ok: false, refused: true, delivered: false, verified: false,
        reason: 'ambiguous', ambiguous: true, matches: live.map(summarizeWin), error: 'Choose a specific checkout.' } };
    }
    if (live.length) intendedRepo = normalizeRepoPath(live[0].projectPath);
  }
  if (!intendedRepo && repoFlag) {
    if (!repoFlag.includes('/')) {
      return { exitCode: 1, payload: { ok: false, refused: true, delivered: false, verified: false,
        reason: 'no_repo', error: 'Could not verify the requested project. Specify its folder.' } };
    }
    intendedRepo = normalizeRepoPath(repoFlag);
  }

  // A generic family name may fall back to its remembered variant only
  // when the requested variant has no live window on this project.
  if (!appFlag && !exactIdWin && queryExplicitApp === 'Antigravity' &&
      activeRepoPref?.preferredApp && isSameAppFamily(activeRepoPref.preferredApp, queryExplicitApp) &&
      !windows.some(w => appsMatch(queryExplicitApp, w.app) && w.projectPath && pathsMatchRepo(w.projectPath, intendedRepo))) {
    expectedApp = activeRepoPref.preferredApp;
  }

  let win = null;
  let resolvedPanelHint;
  let checkedWorkspace = null;

  if (intendedRepo) {
    if (exactIdWin) {
      // Explicit window ID + --repo: strictly verify THIS exact window matches expected repo (and expected app if set)
      const check = await verifyWindowMatchesRepo(
        exactIdWin,
        {
          expectedRepo: intendedRepo,
          expectedApp,
          allowProjectMismatch,
        },
        {
          windows,
          knownProjects: history.knownProjects,
          candidatePaths: [intendedRepo],
          skipDiskInspection,
        },
      );
      if (!check.ok) {
        return {
          exitCode: 1,
          payload: {
            ok: false,
            verified: false,
            delivered: false,
            refused: true,
            reason: check.reason,
            expectedRepo: check.expectedRepo,
            expectedApp: check.expectedApp,
            actualApp: check.actualApp,
            actualProjectPath: check.actualProjectPath,
            window: summarizeWin(exactIdWin),
            openApp: check.expectedApp || exactIdWin.app
              ? { app: check.expectedApp || exactIdWin.app, folder: check.expectedRepo || intendedRepo }
              : undefined,
            recommendedAction: 'open_app',
            error: check.detail,
          },
        };
      }
      win = exactIdWin;
      checkedWorkspace = {
        app: win.app,
        folder: check.actualProjectPath || win.projectPath || undefined,
        branch: check.actualBranch || win.gitBranch || undefined,
        windowId: win.id,
        overridden: check.overridden || undefined,
      };
    } else {
      // Query + intended repo: resolve target app & window from Known Projects / past tasks + real workspace folder!
      const handoffRes = await resolveRepoHandoffTarget({
        repoQuery: intendedRepo,
        explicitApp: expectedApp || undefined,
        windows,
        history,
        stewardHome,
        resolveWorkspace: injectedDeps?.resolveWorkspace,
        skipDiskInspection,
      });

      if (handoffRes.status === 'matched' && handoffRes.window) {
        win = handoffRes.window;
        expectedApp = win.app;
        checkedWorkspace = {
          app: win.app,
          folder: handoffRes.actualProjectPath || win.projectPath || undefined,
          branch: handoffRes.actualBranch || win.gitBranch || undefined,
          windowId: win.id,
        };
      } else if (allowProjectMismatch) {
        const fallback = resolveWindowFromList(windows, targetQuery);
        win = fallback.best;
        resolvedPanelHint = fallback.panelHint;
        if (!win) {
          return {
            exitCode: 1,
            payload: {
              ok: false,
              verified: false,
              delivered: false,
              refused: true,
              reason: handoffRes.status === 'no_window' ? 'no_window' : 'no_matching_window',
              expectedRepo: handoffRes.expectedRepo,
              expectedApp: handoffRes.expectedApp,
              mismatchedWindows: handoffRes.mismatchedWindows,
              error: handoffRes.detail,
            },
          };
        }
        const ws = await resolveWindowWorkspacePath(win, { windows, knownProjects: history.knownProjects, skipDiskInspection });
        checkedWorkspace = {
          app: win.app,
          folder: ws.projectPath || undefined,
          branch: ws.branch || undefined,
          windowId: win.id,
          overridden: true,
        };
      } else {
        return {
          exitCode: 1,
          payload: {
            ok: false,
            verified: false,
            delivered: false,
            refused: true,
            reason: handoffRes.status,
            ambiguous: handoffRes.status === 'ambiguous' ? true : undefined,
            expectedRepo: handoffRes.expectedRepo,
            expectedApp: handoffRes.expectedApp,
            appSource: handoffRes.appSource,
            actualApp: handoffRes.actualApp,
            actualProjectPath: handoffRes.actualProjectPath,
            mismatchedWindows: handoffRes.mismatchedWindows,
            openApp: handoffRes.openApp,
            recommendedAction: handoffRes.recommendedAction,
            error: handoffRes.detail,
          },
        };
      }
    }
  } else {
    // No intended repo specified — resolve window normally, while still enforcing strict app matching
    // (e.g. "Antigravity IDE" MUST NOT match plain "Antigravity"!)
    const resolved = resolveWindowFromList(windows, targetQuery);
    resolvedPanelHint = resolved.panelHint;
    if (!resolved.best) {
      // Check if an explicit app variant (like "Antigravity IDE") missed because only a sibling app ("Antigravity") is open
      const siblingWin =
        expectedApp
          ? windows.find((w) => isSameAppFamily(expectedApp, w.app) && !appsMatch(expectedApp, w.app))
          : null;
      return {
        exitCode: 1,
        payload: {
          ok: false,
          verified: false,
          delivered: false,
          refused: Boolean(siblingWin) || undefined,
          reason: siblingWin ? 'wrong_app' : resolved.ambiguous ? 'ambiguous' : 'no_window',
          ambiguous: resolved.ambiguous,
          query: targetQuery,
          expectedApp: siblingWin ? expectedApp : undefined,
          actualApp: siblingWin ? siblingWin.app : undefined,
          matches: resolved.matches.map(summarizeWin),
          error: siblingWin
            ? `Refused to send: "${expectedApp}" is not open; found "${siblingWin.app}" ("${siblingWin.title}") instead.`
            : resolved.ambiguous
              ? `Multiple windows match "${targetQuery}". Specify a window ID or more specific title.`
              : `No open window matched "${targetQuery}".`,
        },
      };
    }
    win = resolved.best;
    if (appFlag && !allowProjectMismatch && !appsMatch(appFlag, win.app)) {
      return {
        exitCode: 1,
        payload: {
          ok: false,
          verified: false,
          delivered: false,
          refused: true,
          reason: 'wrong_app',
          expectedApp: appFlag,
          actualApp: win.app,
          window: summarizeWin(win),
          error: `Refused to send: window ${win.id} is in "${win.app}", not "${appFlag}".`,
        },
      };
    }
  }

  const effectiveProjectPath = checkedWorkspace?.folder || win.projectPath || undefined;
  const message = rawMessage
    ? stripRoutingPreamble(rawMessage, {
        targetProjectPath: effectiveProjectPath,
        targetProjectName: win.projectName || (effectiveProjectPath ? path.basename(effectiveProjectPath) : undefined),
        targetWindowTitle: win.title || undefined,
      }).text
    : '';
  const agentKind = win.agentKind || classifyKind(win);
  const effectivePanel = panel || resolvedPanelHint || '';
  const supportsIde = (injectedDeps?.platform || process.platform) === 'darwin' && IDE_QUICK_KINDS.has(agentKind);

  const repoGuardExtra = {};
  if (intendedRepo) repoGuardExtra.expectedProjectPath = intendedRepo;
  if (expectedApp) repoGuardExtra.expectedApp = expectedApp;
  if (effectiveProjectPath) repoGuardExtra.windowProjectPath = effectiveProjectPath;
  if (win.documentPath) repoGuardExtra.documentPath = win.documentPath;
  if (win.title) repoGuardExtra.windowTitle = win.title;
  if (allowProjectMismatch) repoGuardExtra.allowProjectMismatch = true;
  if (stewardHome) repoGuardExtra.stewardHome = stewardHome;

  let newChatOpened = false;
  if (newChat && supportsIde) {
    const extra = { ...repoGuardExtra, ...(effectivePanel ? { panel: effectivePanel } : {}) };
    let ncOut = '';
    try {
      ncOut = await runScript(
        'ide-action',
        ['new-chat', agentKind, String(win.pid), win.app, String(win.id), win.bundleId || '', JSON.stringify(extra)],
        20000,
      );
      const ncJson = ncOut ? parseJsonLine(ncOut) : {};
      if (ncJson.ok && ncJson.verified) {
        newChatOpened = true;
      } else {
        return {
          exitCode: 1,
          payload: {
            ok: false,
            verified: false,
            delivered: false,
            refused: ncJson.refused || undefined,
            reason: ncJson.reason || undefined,
            newChatOpened: false,
            window: summarizeWin(win),
            error: ncJson.error || `Failed to open new chat in ${win.app}`,
          },
        };
      }
    } catch (err) {
      let detail = String(err.stderr || err.message || 'new-chat failed').trim();
      let parsed = {};
      try {
        parsed = parseJsonLine(err.stdout || '');
        if (parsed.error) detail = parsed.error;
      } catch {}
      return {
        exitCode: 1,
        payload: {
          ok: false,
          verified: false,
          delivered: false,
          refused: parsed.refused || undefined,
          reason: parsed.reason || undefined,
          newChatOpened: false,
          window: summarizeWin(win),
          error: detail,
        },
      };
    }
  }

  if (supportsIde) {
    const extra = { message, ...repoGuardExtra };
    if (effectivePanel) extra.panel = effectivePanel;
    if (chatTitle) extra.chatTitle = chatTitle;
    if (newChatOpened) extra.allowUntitledTab = true;
    if (mediaPaths.length > 0) extra.mediaPaths = mediaPaths;
    try {
      const sendOut = await runScript(
        'ide-action',
        ['send-message', agentKind, String(win.pid), win.app, String(win.id), win.bundleId || '', JSON.stringify(extra)],
        25000,
      );
      const sendJson = sendOut ? parseJsonLine(sendOut) : {};
      const ok = Boolean(sendJson.ok && sendJson.verified && sendJson.delivered !== false);
      const replyText =
        typeof sendJson.replyText === 'string' && sendJson.replyText.length > 2000
          ? sendJson.replyText.slice(-2000)
          : sendJson.replyText || undefined;
      return {
        exitCode: ok ? 0 : 1,
        payload: {
          ok,
          verified: ok,
          delivered: Boolean(sendJson.delivered ?? ok),
          windowId: win.id,
          window: summarizeWin(win),
          panel: sendJson.panel || effectivePanel || undefined,
          selectedChat: sendJson.selectedChat || undefined,
          expectedChat: sendJson.expectedChat || undefined,
          actualChat: sendJson.actualChat || undefined,
          agentStatus: sendJson.agentStatus,
          agentWorking: sendJson.agentWorking,
          messageCount: sendJson.messageCount,
          messageAppearedOnce: sendJson.messageAppearedOnce,
          duplicateDetected: sendJson.duplicateDetected,
          refused: sendJson.refused || undefined,
          alreadyDelivered: sendJson.alreadyDelivered || undefined,
          queued: sendJson.queued || undefined,
          focusLostAfterSend: sendJson.focusLostAfterSend || undefined,
          partialPaste: sendJson.partialPaste || undefined,
          newChatOpened,
          method: sendJson.method || 'ide-action:send-message',
          switchedFromTab: sendJson.switchedFromTab || undefined,
          deliveryCheck: sendJson.deliveryCheck || undefined,
          checked: checkedWorkspace || undefined,
          availableChats: sendJson.availableChats || undefined,
          chatTail: sendJson.chatTail || undefined,
          replyText: ok ? replyText : undefined,
          reason: ok ? undefined : sendJson.reason || undefined,
          expectedRepo: sendJson.expectedRepo || undefined,
          expectedApp: sendJson.expectedApp || undefined,
          actualProjectPath: sendJson.actualProjectPath || undefined,
          workspaceMismatch: sendJson.workspaceMismatch || undefined,
          workspaceMismatchReason: sendJson.workspaceMismatchReason || undefined,
          conversationWorkspace: sendJson.conversationWorkspace || undefined,
          detail: ok ? sendJson.detail || `Delivered task to ${win.app} (${win.title})` : undefined,
          error: ok ? undefined : sendJson.error || 'Delivery verification failed',
        },
      };
    } catch (err) {
      let detail = String(err.stderr || err.message || 'send-message failed').trim();
      let parsed = {};
      try {
        parsed = parseJsonLine(err.stdout || '');
        if (parsed.error) detail = parsed.error;
      } catch {}

      // If send-message failed with an unexpected script error/timeout (not a known already-verified
      // refusal/non-delivery reason), ALWAYS read the target chat back before reporting failure so
      // callers don't blindly retry and duplicate a message that actually landed!
      const alreadyVerifiedReasons = new Set([
        'ambiguous_claude_tabs',
        'requested_chat_not_found',
        'tab_switch_failed',
        'chat_mismatch',
        'chat_switch_failed',
        'composer_not_found',
        'stuck_in_composer',
        'focus_lost_after_paste_in_composer',
        'chat_unreadable_chrome_only',
        'chat_unreadable_empty',
        'message_not_seen_in_chat',
        'missing_target_window',
        'wrong_app',
        'wrong_folder',
        'project_unverified',
        'project_mismatch',
        'conversation_workspace_mismatch',
      ]);
      if (message && (!parsed.reason || !alreadyVerifiedReasons.has(parsed.reason))) {
        try {
          const readExtra = effectivePanel ? { panel: effectivePanel } : {};
          const readOut = await runScript(
            'ide-action',
            ['read-reply', agentKind, String(win.pid), win.app, String(win.id), win.bundleId || '', JSON.stringify(readExtra)],
            10000,
          );
          const readJson = readOut ? parseJsonLine(readOut) : {};
          const readChat = extractChatContent(readJson.replyText || '', null, { id: agentKind });
          if (readJson.ok && readJson.verified && messageAlreadyInChat(readChat, message)) {
            const recoveryCheck = buildDeliveryVerification({
              afterChat: readChat,
              afterReadText: readJson.replyText || '',
              message,
              alreadyDelivered: true,
            });
            const agentStatus = readJson.agentStatus || recoveryCheck.agentStatus;
            const agentWorking = typeof readJson.agentWorking === 'boolean' ? readJson.agentWorking : recoveryCheck.agentWorking;
            recoveryCheck.agentStatus = agentStatus;
            recoveryCheck.agentWorking = agentWorking;
            return {
              exitCode: 0,
              payload: {
                ok: true,
                verified: true,
                delivered: true,
                recoveredAfterError: true,
                newChatOpened,
                method: 'post_error_chat_verified',
                selectedChat: readJson.selectedChat || parsed.selectedChat || undefined,
                messageCount: recoveryCheck.messageCount,
                messageAppearedOnce: recoveryCheck.messageAppearedOnce,
                duplicateDetected: recoveryCheck.duplicateDetected,
                agentStatus,
                agentWorking,
                chatTail: recoveryCheck.chatTail,
                deliveryCheck: recoveryCheck,
                checked: checkedWorkspace || undefined,
                window: summarizeWin(win),
                detail: `Message confirmed in ${win.app}${readJson.selectedChat ? ` (chat: "${readJson.selectedChat}")` : ''} (${recoveryCheck.messageCount}x, agent ${agentStatus}) after script error — not retrying.`,
              },
            };
          }
        } catch {
          // Chat read also failed or did not contain message — report original error honestly
        }
      }

      return {
        exitCode: 1,
        payload: {
          ok: false,
          verified: false,
          delivered: false,
          refused: parsed.refused || undefined,
          partialPaste: parsed.partialPaste || undefined,
          newChatOpened,
          reason: parsed.reason || undefined,
          expectedRepo: parsed.expectedRepo || undefined,
          expectedApp: parsed.expectedApp || undefined,
          actualProjectPath: parsed.actualProjectPath || undefined,
          panel: parsed.panel || effectivePanel || undefined,
          selectedChat: parsed.selectedChat || undefined,
          expectedChat: parsed.expectedChat || undefined,
          actualChat: parsed.actualChat || undefined,
          switchedFromTab: parsed.switchedFromTab || undefined,
          availableChats: parsed.availableChats || undefined,
          window: summarizeWin(win),
          error: detail,
        },
      };
    }
  }

  // Fallback for terminals & non-IDE apps: idempotency check + relay-message + post-send verification
  const readWindowText = async () => {
    try {
      const out = await runScript('read-window', [String(win.pid), win.app, String(win.id), '--no-ocr'], 8000);
      const parsed = out ? parseJsonLine(out) : {};
      return String(parsed.text || '');
    } catch {
      return '';
    }
  };

  const beforeRaw = message ? await readWindowText() : '';
  const beforeChat = { allNonChromeLines: beforeRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), allNonChromeText: beforeRaw, text: beforeRaw };
  if (message && messageAlreadyInChat(beforeChat, message)) {
    const deliveryCheck = buildDeliveryVerification({
      beforeChat,
      afterChat: beforeChat,
      afterReadText: beforeRaw,
      message,
      alreadyDelivered: true,
    });
    return {
      exitCode: 0,
      payload: {
        ok: true,
        verified: true,
        delivered: true,
        alreadyDelivered: true,
        newChatOpened,
        method: 'already_in_chat',
        messageCount: deliveryCheck.messageCount,
        messageAppearedOnce: deliveryCheck.messageAppearedOnce,
        duplicateDetected: deliveryCheck.duplicateDetected,
        agentStatus: deliveryCheck.agentStatus,
        agentWorking: deliveryCheck.agentWorking,
        chatTail: deliveryCheck.chatTail,
        deliveryCheck,
        checked: checkedWorkspace || undefined,
        window: summarizeWin(win),
        detail: `Message is already present in ${win.app} (${win.title}) (${deliveryCheck.messageCount}x, agent ${deliveryCheck.agentStatus}) — skipped resend (already delivered).`,
      },
    };
  }

  try {
    const relayArgs = [String(win.pid), win.app, message, String(win.id), win.bundleId || ''];
    if (mediaPaths.length > 0) relayArgs.push(JSON.stringify(mediaPaths));
    const relayOut = await runScript('relay-message', relayArgs, 20000);
    const relayJson = relayOut ? parseJsonLine(relayOut) : {};
    if (relayJson.alreadyDelivered) {
      const checkRaw = await readWindowText();
      const checkChat = { allNonChromeLines: checkRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), allNonChromeText: checkRaw, text: checkRaw };
      const deliveryCheck = buildDeliveryVerification({
        beforeChat,
        afterChat: checkChat.text ? checkChat : beforeChat,
        afterReadText: checkRaw || beforeRaw,
        message,
        alreadyDelivered: true,
      });
      return {
        exitCode: 0,
        payload: {
          ok: true,
          verified: true,
          delivered: true,
          alreadyDelivered: true,
          newChatOpened,
          method: 'already_in_chat',
          messageCount: deliveryCheck.messageCount,
          messageAppearedOnce: deliveryCheck.messageAppearedOnce,
          duplicateDetected: deliveryCheck.duplicateDetected,
          agentStatus: deliveryCheck.agentStatus,
          agentWorking: deliveryCheck.agentWorking,
          chatTail: deliveryCheck.chatTail,
          deliveryCheck,
          checked: checkedWorkspace || undefined,
          window: summarizeWin(win),
          detail: `Message is already present in ${win.app} (${win.title}) (${deliveryCheck.messageCount}x, agent ${deliveryCheck.agentStatus}) — skipped resend (already delivered).`,
        },
      };
    }

    const scriptOk = relayJson.sent !== false && !relayJson.refused;
    let verifiedDelivery = scriptOk;
    let deliveryCheck;
    if (scriptOk && message) {
      await new Promise((r) => setTimeout(r, 450));
      let afterRaw = await readWindowText();
      if (afterRaw.trim()) {
        let afterChat = { allNonChromeLines: afterRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), allNonChromeText: afterRaw, text: afterRaw };
        verifiedDelivery = messageNewlyAppearedInChat(beforeChat, afterChat, message);
        if (verifiedDelivery) {
          deliveryCheck = buildDeliveryVerification({
            beforeChat,
            afterChat,
            afterReadText: afterRaw,
            message,
            alreadyDelivered: false,
          });
          if (!deliveryCheck.agentWorking) {
            await new Promise((r) => setTimeout(r, 800));
            const refreshedRaw = await readWindowText();
            if (refreshedRaw.trim()) {
              afterRaw = refreshedRaw;
              afterChat = { allNonChromeLines: afterRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), allNonChromeText: afterRaw, text: afterRaw };
              deliveryCheck = buildDeliveryVerification({
                beforeChat,
                afterChat,
                afterReadText: afterRaw,
                message,
                alreadyDelivered: false,
              });
            }
          }
        }
      } else {
        verifiedDelivery = false;
      }
    }

    return {
      exitCode: verifiedDelivery ? 0 : 1,
      payload: {
        ok: verifiedDelivery,
        verified: verifiedDelivery,
        delivered: verifiedDelivery,
        newChatOpened,
        method: 'relay-message',
        ...(deliveryCheck
          ? {
              messageCount: deliveryCheck.messageCount,
              messageAppearedOnce: deliveryCheck.messageAppearedOnce,
              duplicateDetected: deliveryCheck.duplicateDetected,
              agentStatus: deliveryCheck.agentStatus,
              agentWorking: deliveryCheck.agentWorking,
              chatTail: deliveryCheck.chatTail,
              deliveryCheck,
            }
          : {}),
        checked: checkedWorkspace || undefined,
        reason: verifiedDelivery ? undefined : scriptOk ? 'message_not_seen_in_window' : relayJson.reason || 'relay_failed',
        window: summarizeWin(win),
        detail: verifiedDelivery
          ? `Delivered task to ${win.app} (${win.title})${deliveryCheck ? ` — verified ${deliveryCheck.messageAppearedOnce ? 'once (1x)' : `${deliveryCheck.messageCount}x`}, agent ${deliveryCheck.agentStatus}.` : ''}`
          : undefined,
        error: verifiedDelivery
          ? undefined
          : scriptOk
            ? `Relayed message to ${win.app}, but could not confirm it appeared in the window.`
            : relayJson.error || 'relay-message failed',
      },
    };
  } catch (err) {
    let detail = String(err.stderr || err.message || 'relay-message failed').trim();
    let parsed = {};
    try {
      parsed = parseJsonLine(err.stdout || '');
      if (parsed.error) detail = parsed.error;
    } catch {}

    // Re-check target window before reporting failure in case input landed before error/timeout
    if (message) {
      await new Promise((r) => setTimeout(r, 350));
      const afterRaw = await readWindowText();
      const afterChat = { allNonChromeLines: afterRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), allNonChromeText: afterRaw, text: afterRaw };
      if (messageNewlyAppearedInChat(beforeChat, afterChat, message)) {
        return {
          exitCode: 0,
          payload: {
            ok: true,
            verified: true,
            delivered: true,
            recoveredAfterError: true,
            newChatOpened,
            method: 'post_error_window_verified',
            checked: checkedWorkspace || undefined,
            window: summarizeWin(win),
            detail: `Message confirmed in ${win.app} (${win.title}) after relay error — not retrying.`,
          },
        };
      }
    }

    return {
      exitCode: 1,
      payload: {
        ok: false,
        verified: false,
        delivered: false,
        newChatOpened,
        reason: parsed.reason || undefined,
        window: summarizeWin(win),
        error: detail,
      },
    };
  }
}

async function cmdHandTask(args) {
  const res = await executeHandTask(args);
  console.log(JSON.stringify(res.payload));
  process.exit(res.exitCode);
}

// === Reusable Recipes CLI ===
function sanitizeRecipeName(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

const UNSAFE_RECIPE_PATTERNS = [
  /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--force\s+--recursive|-rf|-fr)\b/i,
  /\bgit\s+push\b.*(--force|-f|--force-with-lease)\b/i,
  /\b(sudo|defaults\s+write|pmset|diskutil|mkfs|dd\s+if=|shutdown|reboot)\b/i,
  /\b(mail|sendmail|smtp)\b/i,
];

function readRecipeIndex() {
  try {
    const raw = fs.readFileSync(path.join(RECIPES_DIR, 'index.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.recipes) return parsed;
  } catch {}
  return { recipes: {} };
}

function writeRecipeIndex(idx) {
  fs.mkdirSync(RECIPES_DIR, { recursive: true });
  fs.writeFileSync(path.join(RECIPES_DIR, 'index.json'), JSON.stringify(idx, null, 2) + '\n', 'utf8');
}

function parseHeader(content, field) {
  const re = new RegExp(`^#\\s*${field}:\\s*(.+)$`, 'im');
  return content.match(re)?.[1]?.trim();
}

function listRecipesSync() {
  if (!fs.existsSync(RECIPES_DIR)) return [];
  const idx = readRecipeIndex();
  const out = [];
  for (const name of fs.readdirSync(RECIPES_DIR)) {
    if (!name.endsWith('.sh')) continue;
    const slug = name.slice(0, -3);
    const full = path.join(RECIPES_DIR, name);
    const content = fs.readFileSync(full, 'utf8');
    const meta = idx.recipes[slug] || {};
    out.push({
      name: slug,
      description: meta.description || parseHeader(content, 'description') || `Recipe ${slug}`,
      usage: meta.usage || parseHeader(content, 'usage') || `steward-os.sh recipe run ${slug}`,
      useCount: meta.useCount || 0,
      lastUsedAt: meta.lastUsedAt || null,
      autoGenerated: meta.autoGenerated ?? (parseHeader(content, 'auto-generated') === 'true' ? true : undefined),
      occurrences: meta.occurrences,
      sourceSequence: meta.sourceSequence,
      status: meta.status || 'healthy',
      failureCount: meta.failureCount || 0,
      consecutiveFailures: meta.consecutiveFailures || 0,
      lastFailedAt: meta.lastFailedAt || null,
      brokenReason: meta.brokenReason || undefined,
      repairCount: meta.repairCount || 0,
      lastRepairedAt: meta.lastRepairedAt || null,
      repairedFrom: meta.repairedFrom || undefined,
      path: full,
    });
  }
  return out.sort(
    (a, b) =>
      ((a.status === 'broken' ? 1 : 0) - (b.status === 'broken' ? 1 : 0)) ||
      (b.useCount - a.useCount) ||
      ((b.occurrences || 0) - (a.occurrences || 0)) ||
      a.name.localeCompare(b.name),
  );
}

async function cmdRecipe(args) {
  const sub = args[0] || 'list';
  const rest = args.slice(1);

  if (sub === 'list') {
    console.log(JSON.stringify({ ok: true, recipesDir: RECIPES_DIR, recipes: listRecipesSync() }, null, 2));
    return;
  }

  if (sub === 'show') {
    const slug = sanitizeRecipeName(rest[0]);
    const filePath = path.join(RECIPES_DIR, `${slug}.sh`);
    if (!slug || !fs.existsSync(filePath)) {
      console.log(JSON.stringify({ ok: false, error: `Recipe "${rest[0] || ''}" not found.` }));
      process.exit(1);
    }
    process.stdout.write(fs.readFileSync(filePath, 'utf8'));
    return;
  }

  if (sub === 'delete' || sub === 'rm') {
    const slug = sanitizeRecipeName(rest[0]);
    const filePath = path.join(RECIPES_DIR, `${slug}.sh`);
    if (!slug || !fs.existsSync(filePath)) {
      console.log(JSON.stringify({ ok: false, error: `Recipe "${rest[0] || ''}" not found.` }));
      process.exit(1);
    }
    fs.unlinkSync(filePath);
    const idx = readRecipeIndex();
    delete idx.recipes[slug];
    writeRecipeIndex(idx);
    console.log(JSON.stringify({ ok: true, deleted: slug }));
    return;
  }

  if (sub === 'save') {
    const rawName = rest[0] || '';
    const description = (rest[1] || '').trim();
    const slug = sanitizeRecipeName(rawName);
    if (!slug || !description) {
      console.log(
        JSON.stringify({
          ok: false,
          error: 'Usage: recipe save <slug> "<description>" ["<usage>"] [--cmd "<bash body>" | --file <path> | stdin]',
        }),
      );
      process.exit(1);
    }

    let usage = '';
    let body = '';
    let fileArg = '';
    for (let i = 2; i < rest.length; i++) {
      if (rest[i] === '--cmd' && i + 1 < rest.length) {
        body = rest[++i];
      } else if (rest[i] === '--file' && i + 1 < rest.length) {
        fileArg = rest[++i];
      } else if (!usage && !rest[i].startsWith('--')) {
        usage = rest[i].trim();
      }
    }

    if (fileArg) {
      body = fs.readFileSync(fileArg, 'utf8');
    } else if (!body && !process.stdin.isTTY) {
      body = fs.readFileSync(0, 'utf8');
    }

    body = String(body || '').trim();
    if (!body) {
      console.log(JSON.stringify({ ok: false, error: 'Recipe body required via --cmd, --file, or stdin.' }));
      process.exit(1);
    }

    refusePointerRecipe(body);
    for (const pat of UNSAFE_RECIPE_PATTERNS) {
      if (pat.test(body)) {
        console.log(JSON.stringify({ ok: false, error: `Refused saving unsafe recipe command matching ${pat}` }));
        process.exit(1);
      }
    }

    const effectiveUsage = usage || `steward-os.sh recipe run ${slug}`;
    const scriptContent = body.startsWith('#!')
      ? body + '\n'
      : [
          '#!/usr/bin/env bash',
          `# name: ${slug}`,
          `# description: ${description.replace(/\r?\n/g, ' ')}`,
          `# usage: ${effectiveUsage.replace(/\r?\n/g, ' ')}`,
          'set -euo pipefail',
          'OS_SH="${STEWARD_SCRIPTS_DIR:?}/steward-os.sh"',
          '',
          body,
          '',
        ].join('\n');

    fs.mkdirSync(RECIPES_DIR, { recursive: true });
    const targetPath = path.join(RECIPES_DIR, `${slug}.sh`);
    const tmpPath = `${targetPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, scriptContent, { mode: 0o755 });
    try {
      await execFileAsync('bash', ['-n', tmpPath], { timeout: 3000 });
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch {}
      console.log(JSON.stringify({ ok: false, error: `Bash syntax error: ${err.stderr || err.message}` }));
      process.exit(1);
    }
    fs.renameSync(tmpPath, targetPath);
    fs.chmodSync(targetPath, 0o755);

    const nowIso = new Date().toISOString();
    const idx = readRecipeIndex();
    const prev = idx.recipes[slug];
    idx.recipes[slug] = {
      name: slug,
      description,
      usage: effectiveUsage,
      createdAt: prev?.createdAt || nowIso,
      updatedAt: nowIso,
      lastUsedAt: prev?.lastUsedAt,
      useCount: prev?.useCount || 0,
    };
    writeRecipeIndex(idx);

    console.log(JSON.stringify({ ok: true, saved: slug, path: targetPath, usage: effectiveUsage }));
    return;
  }

  if (sub === 'run') {
    const slug = sanitizeRecipeName(rest[0]);
    const runArgs = rest.slice(1);
    const filePath = path.join(RECIPES_DIR, `${slug}.sh`);
    if (!slug || !fs.existsSync(filePath)) {
      console.log(JSON.stringify({ ok: false, error: `Recipe "${rest[0] || ''}" not found.` }));
      process.exit(1);
    }

    const scriptContent = fs.readFileSync(filePath, 'utf8');
    refusePointerRecipe(scriptContent);
    const classifyFailureReason = (content, outputText) => {
      const hay = String(outputText || '');
      if (/click_outside_window_bounds|outside target window bounds|moved or resized/i.test(hay)) {
        return 'window_moved_or_resized';
      }
      if (/\b(?:mouse-click|right-click|mouse-move|mouse-drag)\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\b/.test(content)) {
        return 'fixed_screen_coordinates';
      }
      if (/window_not_matched|not found|no open window|missing_target_window|focus_lost|wrong window/i.test(hay)) {
        return 'target_not_found';
      }
      if (/syntax error|command not found|unbound variable|No such file/i.test(hay)) {
        return 'syntax_or_runtime_error';
      }
      return 'action_failed';
    };

    const detectStructuredFailure = (stdoutText) => {
      const lines = String(stdoutText || '')
        .trim()
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.startsWith('{') && l.endsWith('}'));
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const obj = JSON.parse(lines[i]);
          if (
            obj.ok === false ||
            obj.refused === true ||
            obj.clicked === false ||
            obj.verified === false ||
            obj.delivered === false ||
            obj.focused === false
          ) {
            return {
              failed: true,
              error: obj.error || obj.reason || 'Recipe step returned failure JSON',
            };
          }
          if (obj.ok === true || obj.verified === true || obj.clicked === true) {
            return { failed: false };
          }
        } catch {}
      }
      return { failed: false };
    };

    let stdoutBuf = '';
    let stderrBuf = '';
    const appendCap = (buf, chunk) => (buf + chunk).slice(-16384);

    const child = spawn('bash', [filePath, ...runArgs], {
      stdio: ['inherit', 'pipe', 'pipe'],
      env: {
        ...process.env,
        STEWARD_HOME,
        STEWARD_SCRIPTS_DIR: SCRIPTS_DIR,
        OS_SH: OS_DISPATCHER,
      },
    });
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdoutBuf = appendCap(stdoutBuf, text);
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrBuf = appendCap(stderrBuf, text);
      process.stderr.write(chunk);
    });

    const finalize = (code, spawnErr = null) => {
      const nowIso = new Date().toISOString();
      const jsonCheck = detectStructuredFailure(stdoutBuf);
      const failed = Boolean(spawnErr) || (code ?? 1) !== 0 || jsonCheck.failed;
      const idx = readRecipeIndex();
      const prev = idx.recipes[slug] || {
        name: slug,
        description: parseHeader(scriptContent, 'description') || `Recipe ${slug}`,
        usage: parseHeader(scriptContent, 'usage') || `steward-os.sh recipe run ${slug}`,
        createdAt: nowIso,
        updatedAt: nowIso,
        useCount: 0,
      };

      if (!failed) {
        idx.recipes[slug] = {
          ...prev,
          useCount: (prev.useCount || 0) + 1,
          lastUsedAt: nowIso,
          updatedAt: nowIso,
          status: 'healthy',
          consecutiveFailures: 0,
          lastError: undefined,
          brokenReason: undefined,
        };
        writeRecipeIndex(idx);
        process.exit(0);
      }

      const combined = `${stderrBuf}\n${stdoutBuf}\n${spawnErr ? spawnErr.message : ''}`.trim();
      const reason = classifyFailureReason(scriptContent, combined);
      const errSummary = (
        spawnErr?.message ||
        jsonCheck.error ||
        stderrBuf.trim().split('\n').pop() ||
        stdoutBuf.trim().split('\n').pop() ||
        `Recipe exited with code ${code ?? 1}`
      ).slice(0, 400);

      idx.recipes[slug] = {
        ...prev,
        updatedAt: nowIso,
        status: 'broken',
        failureCount: (prev.failureCount || 0) + 1,
        consecutiveFailures: (prev.consecutiveFailures || 0) + 1,
        lastFailedAt: nowIso,
        lastError: errSummary,
        brokenReason: reason,
      };
      writeRecipeIndex(idx);

      try {
        fs.mkdirSync(RECIPES_DIR, { recursive: true });
        fs.appendFileSync(
          path.join(RECIPES_DIR, 'failures.jsonl'),
          JSON.stringify({
            timestamp: nowIso,
            slug,
            args: runArgs,
            exitCode: code ?? 1,
            reason,
            error: errSummary,
          }) + '\n',
          'utf8',
        );
      } catch {}

      process.stderr.write(
        `[steward-recipe] Recipe "${slug}" failed (${reason}) and was flagged broken. Fall back to normal steward-os.sh commands immediately to finish the request; background repair/cleanup will run separately.\n`,
      );
      process.exit(code && code !== 0 ? code : 1);
    };

    child.on('close', (code) => finalize(code));
    child.on('error', (err) => finalize(1, err));
    return;
  }

  console.log(JSON.stringify({ ok: false, error: `Unknown recipe subcommand: ${sub}. Use list|save|run|show|delete.` }));
  process.exit(1);
}

const isDirectMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
})();

if (isDirectMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'switch-window') {
    cmdSwitchWindow(rest).catch((err) => {
      console.log(JSON.stringify({ ok: false, verified: false, error: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    });
  } else if (cmd === 'hand-task') {
    cmdHandTask(rest).catch((err) => {
      console.log(JSON.stringify({ ok: false, verified: false, delivered: false, error: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    });
  } else if (cmd === 'recipe') {
    cmdRecipe(rest).catch((err) => {
      console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    });
  } else {
    console.error('Usage: fast-flows.mjs <switch-window|hand-task|recipe> [args...]');
    process.exit(1);
  }
}
