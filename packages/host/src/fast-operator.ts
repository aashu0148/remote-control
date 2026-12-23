import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { wrapUntrustedData, type ChatMessage, type WindowEntry } from '@steward/shared';
import type { ScriptRunner } from './scripts-runner.js';
import { DEEP_CODING_OR_ARCH_PATTERN } from './session-continuity.js';

const TASK_OR_CODE_RELAY_RE =
  /\b(?:#t\d+\b|keep\s+(?:working|iterating|checking)|every\s+\d+\s*(?:min|minute|hour)|hand-task|delegate\s+to|send\s+(?:this\s+)?to\s+(?:antigravity|cursor|conductor|vs\s*code|vscode|claude|codex)|in\s+a\s+new\s+chat\s+ask)\b/i;

const RECENT_CHATS_QUERY_RE =
  /\b(?:last|recent|latest|top|previous)\s+(?:\d+\s+)?(?:chats?|conversations?|threads?|sessions?)\b|\bsummarize\s+(?:the\s+)?(?:last|recent|top)?\s*(?:\d+\s+)?(?:chats?|conversations?)\b/i;

const MUTATING_VERB_RE =
  /\b(?:click|tap|press|type|open|launch|close|quit|switch|focus|scroll|drag|delete|edit|write|create|send|run|execute)\b/i;

export function isFastInteractiveOperatorTurn(params: {
  prompt: string;
  channel: string;
  hasPendingIntent: boolean;
}): boolean {
  if (params.channel.startsWith('task:')) return false;
  if (params.hasPendingIntent) return false;
  const text = params.prompt.trim();
  if (!text || text.length > 900) return false;
  if (DEEP_CODING_OR_ARCH_PATTERN.test(text)) return false;
  if (TASK_OR_CODE_RELAY_RE.test(text)) return false;
  return true;
}

export function buildFastOperatorStaticPrompt(params: {
  scriptsDir: string;
  hostname: string;
  platform: string;
  effectiveActing: boolean;
}): string {
  const osSh = path.join(params.scriptsDir, 'steward-os.sh');
  return [
    `You are Steward, a real-time macOS Computer-Use & Browser Operator on ${params.hostname} (${params.platform}).`,
    `Control mode: ${params.effectiveActing ? 'ACTIVE (full OS + browser actions enabled)' : 'PAUSED (read-only observation only)'}.`,
    ``,
    `## Instant Execution Rules (CRITICAL — ZERO WASTED ROUND-TRIPS)`,
    `1. **Zero-Tool Answer When Pre-Hydrated**: If \`[Pre-Hydrated Live Data]\` in the user message already contains the requested transcripts, tabs, or window text, answer immediately with **0 tool calls**!`,
    `2. **No Preambles, No SKILL.md Reads, No /tmp jq Loops**: Never write "I'll run..." before a tool call, never spend a turn reading \`SKILL.md\`, and never redirect JSON to \`/tmp\` for extra \`jq\`/\`cat\` turns. Pipe directly to \`| head -c 6500\`.`,
    `3. **Execute Entire Multi-Step Workflows in ONE \`batch-act\` Call**:`,
    `   \`"${osSh}" batch-act '<steps-json>' | head -c 6500\``,
    `   A single \`batch-act\` array chains app open/close, cross-Desktop window switches, Chrome tabs, AX button clicks, menus, hotkeys, typing, and display reads in one ~0.2–1.2s run:`,
    `   - Open app & target its window: \`{"openApp":"ChatGPT"}\` or \`{"openApp":{"app":"Calculator","background":true}}\``,
    `   - Quit app (~25ms native): \`{"closeApp":"ChatGPT"}\``,
    `   - Switch Desktop/window (or background-target with \`"focus":false\`): \`{"switchWindow":"VS Code full-stack"}\` or \`{"switchWindow":"mac-214","focus":false,"read":{"label":"notion"}}\``,
    `   - Multi-button AX click sequence + read: \`{"sequence":[{"containsLabels":["Clear"]},"7","Multiply","8","Equals"],"read":{"label":"calc1"}}\` or single \`{"ax":"Submit"}\``,
    `   - Menu / keyboard: \`{"menu":"File > New Tab"}\`, \`{"hotkey":"cmd+t"}\`, \`{"type":"hello","enter":true}\``,
    `   - Chrome tabs (auto-tracks \`tabId\` across steps!): \`{"chrome":{"op":"open","url":"https://chatgpt.com","foreground":true,"read":true,"label":"tab"}}\`, \`{"chrome":{"op":"js","code":"document.title"}}\`, \`{"chrome":{"op":"close"}}\`, \`{"chrome":{"op":"list-tabs"}}\``,
    `4. **Other 1-Call Primitives** (when not batching):`,
    `   - Recent IDE chat summaries (~100ms): \`"${osSh}" ide-action read-chats antigravity <pid> "<App>" <win-id> "" '{"limit":10}' | head -c 6500\``,
    `   - Screen callouts ("Show vs. Do"): \`"${osSh}" annotate <box|circle|callout|pointer|clear> ...\``,
    `   - Cross-repo coding handoff: \`"${osSh}" hand-task "<target>" "<clean task>" --repo "/abs/path"\``,
    `5. Keep replies crisp, direct, and mobile-friendly.`,
  ].join('\n');
}

export function buildFastCompactTurnContext(params: {
  liveWindows: WindowEntry[];
  priorTurns: ChatMessage[];
  preHydratedSection?: string;
}): string {
  const winLines = params.liveWindows
    .map((w) => {
      const space = w.spaceIndex
        ? `Desktop ${w.spaceIndex}${w.onCurrentSpace ? '*' : ''}`
        : w.onCurrentSpace
          ? 'current*'
          : 'other';
      return `- [${w.id}] ${w.app} (pid ${w.pid}, ${space}, focused=${w.focused}) title="${w.title.slice(0, 70)}"${w.projectPath ? ` repo=${w.projectPath}` : ''}`;
    })
    .join('\n');

  const recentLines = params.priorTurns
    .slice(-3)
    .map((m) => `${m.role === 'user' ? 'User' : 'Steward'}: ${m.markdown.replace(/\s+/g, ' ').slice(0, 260)}`)
    .join('\n');

  const sections = [
    `[Open Windows]\n${winLines || '(none)'}`,
    ...(recentLines ? [`[Recent Turns]\n${recentLines}`] : []),
    ...(params.preHydratedSection ? [`[Pre-Hydrated Live Data]\n${params.preHydratedSection}`] : []),
  ];
  return sections.join('\n\n');
}

async function readRecentAntigravityChatsInProcess(limit: number): Promise<string | null> {
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  let entries;
  try {
    entries = await fs.readdir(brainDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const files: Array<{ id: string; file: string; mtimeMs: number; size: number }> = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === 'tempmediaStorage' || ent.name.startsWith('.')) continue;
    const f = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = await fs.stat(f);
      if (st.isFile() && st.size > 20) {
        files.push({ id: ent.name, file: f, mtimeMs: st.mtimeMs, size: st.size });
      }
    } catch {
      // skip
    }
  }
  if (files.length === 0) return null;
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const userReqRe = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g;
  const wsRe = /Active Workspaces:\s*\n-\s*([^\n\r"]+)/;
  const picked = files.slice(0, Math.max(1, Math.min(20, limit)));

  const lines = await Promise.all(
    picked.map(async (item, idx) => {
      const fh = await fs.open(item.file, 'r');
      try {
        const hLen = Math.min(item.size, 16 * 1024);
        const hBuf = Buffer.alloc(hLen);
        await fh.read(hBuf, 0, hLen, 0);
        let tStr = '';
        if (item.size > hLen) {
          const tOff = Math.max(hLen, item.size - 32 * 1024);
          const tLen = item.size - tOff;
          const tBuf = Buffer.alloc(tLen);
          await fh.read(tBuf, 0, tLen, tOff);
          tStr = tBuf.toString('utf8');
        }
        const objs: Array<{ type?: string; content?: string }> = [];
        for (const rawLine of `${hBuf.toString('utf8')}\n${tStr}`.split('\n')) {
          const t = rawLine.trim();
          if (!t.startsWith('{') || !t.endsWith('}')) continue;
          try {
            objs.push(JSON.parse(t));
          } catch {}
        }
        const prompts: string[] = [];
        let ws = '';
        let reply = '';
        for (const o of objs) {
          if (typeof o.content !== 'string') continue;
          if (!ws) {
            const wm = o.content.match(wsRe);
            if (wm?.[1]) ws = path.basename(wm[1].trim());
          }
          userReqRe.lastIndex = 0;
          let m;
          while ((m = userReqRe.exec(o.content)) !== null) {
            if (m[1]?.trim()) prompts.push(m[1].trim());
          }
          if (o.type === 'PLANNER_RESPONSE' && o.content.trim()) {
            reply = o.content.trim();
          }
        }
        const ask = (prompts[0] || item.id).replace(/\s+/g, ' ').slice(0, 150);
        const out = reply.replace(/\s+/g, ' ').slice(0, 260);
        return `${idx + 1}. [${ws || 'workspace'}] Ask: "${ask}" -> Latest outcome: "${out || '(in progress / no reply yet)'}"`;
      } finally {
        await fh.close();
      }
    }),
  );

  return wrapUntrustedData('antigravity-recent-chats', lines.join('\n'));
}

/**
 * Speculatively pre-hydrates fast local data (<250 ms hard timeout) before the LLM turn starts:
 * - Recent Antigravity chat summaries (~30 ms in-process!) -> enables 0-tool-call ~1.5s answers!
 * - Target GUI window AX button identifiers (~12 ms over `.helper.sock`!) -> eliminates exploratory `inspect-ui` turns!
 */
export async function hydratePreTurnLiveData(params: {
  prompt: string;
  liveWindows: WindowEntry[];
  runner: ScriptRunner;
}): Promise<string | undefined> {
  const work = (async (): Promise<string | undefined> => {
    const p = params.prompt.trim();

    if (RECENT_CHATS_QUERY_RE.test(p) && (!MUTATING_VERB_RE.test(p) || /\b(?:read|summarize)\b/i.test(p))) {
      const numMatch = p.match(/\b(\d{1,2})\s+(?:chats?|conversations?|threads?|sessions?)\b/i);
      const limit = numMatch ? Number(numMatch[1]) : 10;
      if (/\bantigravity\b/i.test(p) || params.liveWindows.some((w) => /antigravity/i.test(w.app))) {
        const chats = await readRecentAntigravityChatsInProcess(limit);
        if (chats) return chats;
      }
    }

    // Pre-hydrate compact AX controls for any non-IDE GUI window explicitly named in the prompt
    const lower = p.toLowerCase();
    const namedWin = params.liveWindows.find((w) => {
      const appLower = w.app.toLowerCase();
      if (appLower.length < 3) return false;
      if (/antigravity|code|cursor|conductor|terminal|iterm/i.test(appLower)) return false;
      return lower.includes(appLower);
    });
    if (namedWin) {
      try {
        const raw = await params.runner.runOsScript('inspect-ui', [String(namedWin.pid), namedWin.id, '--all'], 300);
        const parsed = JSON.parse(raw) as {
          elements?: Array<{ role?: string; title?: string; description?: string; identifier?: string; value?: string }>;
        };
        const els = (parsed.elements ?? [])
          .slice(0, 45)
          .map((e) => {
            const lbl = e.title || e.description || e.identifier || (e.value ? `val=${e.value.slice(0, 30)}` : '');
            return lbl ? `${e.role}:${lbl}` : '';
          })
          .filter(Boolean);
        if (els.length > 0) {
          return `Target window [${namedWin.id}] ${namedWin.app} (pid ${namedWin.pid}) AX controls: ${els.join(', ').slice(0, 950)}`;
        }
      } catch {
        // ignore fast-hydration miss
      }
    }

    return undefined;
  })();

  return Promise.race([
    work,
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 280)),
  ]);
}
