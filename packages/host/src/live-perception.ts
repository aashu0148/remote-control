import fs from 'node:fs/promises';
import path from 'node:path';
import {
  PerceptionSnapshotSchema,
  type BatchActionResult,
  type BatchActionStep,
  type BatchActionStepOutcome,
  type BatchReading,
  type PerceptionMark,
  type PerceptionSnapshot,
  type UiActionDelta,
} from '@steward/shared';
import type { StewardPaths } from './config.js';
import type { HelperDaemonClient } from './helper-daemon.js';
import { randomUUID } from 'node:crypto';
import type { CursorChannel } from './cursor.js';

export interface AnthropicImageContentBlock {
  type: 'image';
  source: {
    type: 'base64';
    media_type: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
    data: string;
  };
}

const MIME_BY_EXT: Record<string, AnthropicImageContentBlock['source']['media_type']> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const BIDI_MARKS_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function normalizeAxSpec(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string' && raw.trim()) {
    return { label: raw.trim() };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

function stepNeedsForegroundFocus(step: BatchActionStep): boolean {
  // A point or element must stand on its own. Never steal focus to make it work.
  if (step.mark !== undefined || step.click || step.ax || step.clickElement || step.sequence || step.menu) return false;
  return Boolean(step.focus || step.type || step.enter || step.hotkey);
}

function parseLastJsonLine<T>(raw: string): T {
  const lines = raw
    .trim()
    .split('\n')
    .filter((l) => l.trim().startsWith('{') || l.trim().startsWith('['));
  const target = lines.pop() ?? raw.trim();
  return JSON.parse(target) as T;
}

/**
 * Provides fast Set-of-Mark (`[1..N]`) visual + Accessibility/OCR perception,
 * mark-based coordinate clicks, multi-step `batchAct` execution with focus guards,
 * and zero-Read-turn inline multimodal image blocks for Claude `stream-json`.
 */
export class LivePerceptionEngine {
  private readonly paths: StewardPaths;
  private readonly helper: HelperDaemonClient;
  private lastSnapshot: PerceptionSnapshot | null = null;
  private readonly marksById = new Map<number, PerceptionMark>();

  constructor(paths: StewardPaths, helper: HelperDaemonClient, private readonly cursor?: CursorChannel) {
    this.paths = paths;
    this.helper = helper;
  }

  public getLastSnapshot(): PerceptionSnapshot | null {
    return this.lastSnapshot;
  }

  public getMark(markId: number): PerceptionMark | undefined {
    return this.marksById.get(markId);
  }

  public ingestSnapshot(snapshot: PerceptionSnapshot): void {
    this.lastSnapshot = snapshot;
    this.marksById.clear();
    for (const m of snapshot.marks) {
      this.marksById.set(m.id, m);
    }
  }

  public async loadPersistedSnapshotIfNeeded(): Promise<PerceptionSnapshot | null> {
    if (this.lastSnapshot) return this.lastSnapshot;
    try {
      const raw = await fs.readFile(path.join(this.paths.homeDir, 'live-marks.json'), 'utf8');
      const parsed = PerceptionSnapshotSchema.parse(JSON.parse(raw));
      this.ingestSnapshot(parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  public async captureFastFrame(options: { windowId?: string; maxDim?: number } = {}): Promise<{
    ok: boolean;
    imagePath: string;
    width: number;
    height: number;
    error?: string;
  }> {
    await fs.mkdir(this.paths.screenshotsDir, { recursive: true });
    const outPath = path.join(this.paths.screenshotsDir, `live_frame_${Date.now()}.jpg`);
    const maxDim = Math.max(320, Math.min(2560, options.maxDim ?? 1280));
    const rpc = await this.helper.request(
      ['capture-frame', outPath, options.windowId ?? '', String(maxDim)],
      { timeoutMs: 4000 },
    );
    if (!rpc.stdout) {
      return { ok: false, imagePath: outPath, width: 0, height: 0, error: rpc.stderr || 'capture_failed' };
    }
    try {
      const parsed = parseLastJsonLine<{
        ok: boolean;
        imagePath: string;
        width: number;
        height: number;
        error?: string;
      }>(rpc.stdout);
      return parsed;
    } catch {
      return { ok: false, imagePath: outPath, width: 0, height: 0, error: rpc.stderr || 'invalid_capture_json' };
    }
  }

  public async perceive(options: { pid?: number; windowId?: string } = {}): Promise<PerceptionSnapshot> {
    await fs.mkdir(this.paths.screenshotsDir, { recursive: true });
    const outPath = path.join(this.paths.screenshotsDir, `perceive_${Date.now()}.jpg`);
    const pidStr = options.pid && options.pid > 0 ? String(options.pid) : '';
    const winStr = options.windowId ?? '';

    const rpc = await this.helper.request(['perceive', pidStr, winStr, outPath], { timeoutMs: 10_000 });
    const rawObj = parseLastJsonLine<Record<string, unknown>>(rpc.stdout);
    const snapshot = PerceptionSnapshotSchema.parse(rawObj);
    this.ingestSnapshot(snapshot);

    await fs.mkdir(this.paths.homeDir, { recursive: true });
    await fs.writeFile(path.join(this.paths.homeDir, 'live-marks.json'), JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
    return snapshot;
  }

  private async clickAxElement(
    pid: number,
    windowId: string,
    specInput: unknown,
    verifyDelta: boolean,
  ): Promise<{ ok: boolean; label: string; method?: string; x?: number; y?: number; delta?: UiActionDelta; abortedReason?: string }> {
    const spec = normalizeAxSpec(specInput);
    if (!spec) return { ok: false, label: '', abortedReason: 'Invalid AX click spec' };

    const runClick = async (s: Record<string, unknown>) => {
      const rpc = await this.helper.request(['click-element', String(pid), windowId, JSON.stringify(s)], {
        timeoutMs: 6000,
        verifyDelta,
      });
      if (!rpc.stdout) {
        return { ok: false, clicked: false, error: rpc.stderr || 'click_element_failed' } as Record<string, unknown>;
      }
      try {
        const data = parseLastJsonLine<Record<string, unknown>>(rpc.stdout);
        return rpc.exitCode ? { ...data, ok: false, clicked: false } : data;
      } catch {
        return { ok: false, clicked: false, error: rpc.stderr || rpc.stdout } as Record<string, unknown>;
      }
    };

    const res = await runClick(spec);
    const delta = res.delta as UiActionDelta | undefined;
    if (res.ok && res.clicked && verifyDelta && delta?.uiChanged === false) {
      return {
        ok: false, label: String(res.label ?? spec.label ?? 'element'), delta,
        abortedReason: 'Click dispatched but no UI change observed. Verify the result before continuing. Do not replay this step.',
      };
    }

    const fallbackLabel = String(
      spec.label ?? spec.title ?? spec.titleContains ?? spec.description ?? spec.identifier ?? 'element',
    );
    if (!res.ok || !res.clicked) {
      return {
        ok: false,
        label: fallbackLabel,
        abortedReason: String(res.skipped ? res.reason : res.error ?? res.reason ?? 'click_element_not_matched'),
      };
    }
    return {
      ok: true,
      label: String(res.label || fallbackLabel),
      method: typeof res.method === 'string' ? res.method : 'ax_press',
      x: typeof res.x === 'number' ? res.x : undefined,
      y: typeof res.y === 'number' ? res.y : undefined,
      delta: (res.delta as UiActionDelta | undefined) ?? undefined,
    };
  }

  public async executeStep(
    step: BatchActionStep,
    index = 0,
    context?: {
      basePid?: number;
      baseWin?: string;
      focusState?: { focused: boolean };
      readings?: BatchReading[];
    },
  ): Promise<BatchActionStepOutcome> {
    const snap = await this.loadPersistedSnapshotIfNeeded();
    const pid = step.pid ?? context?.basePid ?? snap?.pid;
    const windowId = step.windowId ?? context?.baseWin ?? snap?.windowId;
    const focusState = context?.focusState ?? { focused: false };

    const refuse = (kind: 'click' | 'drag' | 'move' | 'scroll', reason: string) => {
      this.cursor?.publish({ actionId: randomUUID(), kind, method: 'preflight', reason,
        phase: reason === 'requires_system_pointer' ? 'skipped' : 'failed' });
      return { stepIndex: index, ok: false, action: kind, abortedReason: reason };
    };
    const unsupported = (['drag', 'move', 'hover', 'scroll'] as const).find(key => Object.hasOwn(step, key));
    if (unsupported) return refuse(unsupported === 'hover' ? 'move' : unsupported, 'requires_system_pointer');
    if (step.click && step.mark === undefined && (!Number.isFinite(step.click.x) || !Number.isFinite(step.click.y))) {
      return refuse('click', 'invalid_target');
    }

    let clickX = step.click?.x;
    let clickY = step.click?.y;
    const expected: string[] = [];
    let markLabel = '';

    if (step.mark !== undefined) {
      const mark = this.marksById.get(step.mark);
      if (!mark) return refuse('click', 'stale_target');
      const age = Date.now() - Date.parse(snap?.capturedAt ?? '');
      if (!snap?.ok || snap.pid !== pid || snap.windowId !== windowId ||
          !Number.isFinite(age) || age < 0 || age > 30000 || !mark.enabled || !mark.label) {
        return refuse('click', 'stale_target');
      }
      // OCR text alone cannot authorize activation. The live AX hit must match too.
      expected.push('--expected-label', mark.label);
      if (mark.source === 'ax') {
        const { x, y, width, height } = mark.bounds;
        expected.push('--expected-role', mark.role, '--expected-frame', [x, y, width, height].join(','));
      }
      clickX = mark.x;
      clickY = mark.y;
      markLabel = mark.label;
    }

    if (!pid || !windowId) {
      return {
        stepIndex: index,
        ok: false,
        action: 'resolve_target',
        abortedReason: 'Target pid and windowId are required (run perceive first or specify pid/windowId)',
      };
    }

    // Focus only when needed. Later foreground actions must observe the same
    // window rather than stealing focus back after a user interruption.
    if (stepNeedsForegroundFocus(step)) {
      const op = focusState.focused ? 'verify-focus' : 'focus';
      try {
        const rpc = await this.helper.request([op, String(pid), windowId], { timeoutMs: focusState.focused ? 3000 : 6000 });
        const status = parseLastJsonLine<{
          verified?: boolean; onCurrentSpace?: boolean; frontmostPid?: number; targetWindowId?: string;
        }>(rpc.stdout);
        if (rpc.exitCode !== 0 || status.verified !== true || status.onCurrentSpace === false ||
            (status.frontmostPid != null && status.frontmostPid !== pid) ||
            (status.targetWindowId != null && status.targetWindowId !== windowId)) {
          throw new Error('Window is not frontmost');
        }
        focusState.focused = true;
      } catch {
        return { stepIndex: index, ok: false, action: 'focus-guard', abortedReason: `Could not verify focus before step ${index + 1}` };
      }
    }

    const actions: string[] = [];
    let detail: string | undefined;
    let lastDelta: UiActionDelta | undefined;
    let readText: string | undefined;
    let elementsOut: Record<string, unknown>[] | undefined;

    if (Array.isArray(step.sequence) && step.sequence.length > 0) {
      const labels: string[] = [];
      for (let idx = 0; idx < step.sequence.length; idx++) {
        const verify = idx === step.sequence.length - 1;
        const r = await this.clickAxElement(pid, windowId, step.sequence[idx], verify);
        if (!r.ok) {
          return {
            stepIndex: index,
            ok: false,
            action: `sequence[${idx}]:${r.label}`,
            detail: labels.length > 0 ? `completed before failure: ${labels.join(' -> ')}` : undefined,
            delta: r.delta,
            abortedReason: r.abortedReason,
          };
        }
        labels.push(r.label);
        lastDelta = r.delta ?? lastDelta;
      }
      actions.push(`sequence(${labels.join(' -> ')})`);
      detail = `${step.sequence.length} AX clicks`;
    }

    const singleAx = step.clickElement ?? step.ax;
    if (singleAx !== undefined) {
      const r = await this.clickAxElement(pid, windowId, singleAx, true);
      if (!r.ok) {
        return {
          stepIndex: index,
          ok: false,
          action: `click-element:${r.label}`,
          delta: r.delta,
          abortedReason: r.abortedReason,
        };
      }
      actions.push(`click-element:${r.label}`);
      if (r.x !== undefined && r.y !== undefined) {
        detail = `${r.method ?? 'ax_press'} (${Math.round(r.x)}, ${Math.round(r.y)})`;
      }
      lastDelta = r.delta ?? lastDelta;
    }

    if (step.menu) {
      const res = await this.helper.request(['menu-click', String(pid), step.menu], { timeoutMs: 6000 });
      if (res.exitCode !== 0) {
        return {
          stepIndex: index,
          ok: false,
          action: `menu:${step.menu}`,
          abortedReason: res.stderr || res.stdout || 'menu_click_failed',
        };
      }
      actions.push(`menu:${step.menu}`);
      detail = res.stdout;
    }

    if (clickX !== undefined && clickY !== undefined) {
      const cmd = step.click?.right ? 'right-click' : 'click';
      const args = [cmd, String(Math.round(clickX)), String(Math.round(clickY))];
      if (!step.click?.right && step.click?.double) {
        args.push('double');
      }
      args.push('--pid', String(pid), '--window', windowId);
      args.push(...expected);
      const clickRes = await this.helper.request(args, { timeoutMs: 6000 });
      const receipt = clickRes.exitCode === 0 && clickRes.stdout
        ? parseLastJsonLine<{ ok?: boolean; clicked?: boolean; method?: string }>(clickRes.stdout) : null;
      if (!receipt?.ok || !receipt.clicked || (step.type && receipt.method !== 'ax_focus')) {
        return {
          stepIndex: index,
          ok: false,
          action: step.mark !== undefined ? `act-mark:${step.mark}` : cmd,
          abortedReason: clickRes.exitCode === 0 ? 'unverified' : clickRes.stdout || clickRes.stderr || 'click_failed',
        };
      }
      focusState.focused = true;
      actions.push(step.mark !== undefined ? `act-mark:${step.mark}${markLabel ? ` (${markLabel})` : ''}` : cmd);
      detail = `(${Math.round(clickX)}, ${Math.round(clickY)})`;
    }

    if (typeof step.type === 'string' && step.type.length > 0) {
      const typeArgs = ['type', step.type, '--pid', String(pid), '--window', windowId];
      if (step.enter) typeArgs.push('--enter');
      const typeRes = await this.helper.request(typeArgs, { timeoutMs: 8000 });
      if (typeRes.exitCode !== 0) {
        return {
          stepIndex: index,
          ok: false,
          action: 'type',
          abortedReason: typeRes.stderr || typeRes.stdout || 'type_failed',
        };
      }
      actions.push('type');
    } else if (step.enter && clickX !== undefined) {
      const enterRes = await this.helper.request(['hotkey', 'return', '--pid', String(pid), '--window', windowId], {
        timeoutMs: 4000,
      });
      if (enterRes.exitCode !== 0) {
        return {
          stepIndex: index,
          ok: false,
          action: 'enter',
          abortedReason: enterRes.stderr || 'enter_failed',
        };
      }
      actions.push('enter');
    }

    if (step.hotkey) {
      const hkRes = await this.helper.request(['hotkey', step.hotkey, '--pid', String(pid), '--window', windowId], {
        timeoutMs: 5000,
      });
      if (hkRes.exitCode !== 0) {
        return {
          stepIndex: index,
          ok: false,
          action: `hotkey:${step.hotkey}`,
          abortedReason: hkRes.stderr || hkRes.stdout || 'hotkey_failed',
        };
      }
      actions.push(`hotkey:${step.hotkey}`);
    }

    const waitMs = step.waitMs;
    if (typeof waitMs === 'number' && waitMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(5000, waitMs)));
    }

    if (step.read) {
      const readOpts = typeof step.read === 'object' ? step.read : {};
      const maxChars = readOpts.maxChars ?? 4000;
      const rdRes = await this.helper.request(['read-ax', String(pid), windowId], { timeoutMs: 5000 });
      if (rdRes.exitCode !== 0 || !rdRes.stdout) {
        return {
          stepIndex: index,
          ok: false,
          action: 'read',
          abortedReason: rdRes.stderr || 'read_ax_failed',
        };
      }
      const parsed = parseLastJsonLine<{ text?: string; focusedTitle?: string; matchedWindow?: boolean; error?: string; trusted?: boolean; windowId?: string; pid?: number }>(
        rdRes.stdout,
      );
      if (parsed.error || parsed.matchedWindow !== true || parsed.trusted !== true ||
          parsed.windowId !== windowId || parsed.pid !== pid || !parsed.text?.trim()) {
        return {
          stepIndex: index,
          ok: false,
          action: 'read',
          abortedReason: parsed.error || 'No verified text for the requested window',
        };
      }
      const clean = String(parsed.text ?? '').replace(BIDI_MARKS_RE, '').trim();
      readText = clean.length > maxChars ? clean.slice(-maxChars) : clean;
      actions.push(readOpts.label ? `read:${readOpts.label}` : 'read');
      context?.readings?.push({
        stepIndex: index,
        ...(readOpts.label ? { label: readOpts.label } : {}),
        text: readText,
        ...(parsed.focusedTitle ? { windowTitle: parsed.focusedTitle } : {}),
      });
    }

    if (step.inspect) {
      const inspOpts = typeof step.inspect === 'object' ? step.inspect : {};
      const inspArgs = ['inspect-ui', String(pid), windowId];
      if (inspOpts.all) inspArgs.push('--all');
      const inspRes = await this.helper.request(inspArgs, { timeoutMs: 6000 });
      const parsed = parseLastJsonLine<{
        elements?: Record<string, unknown>[]; matchedWindow?: boolean; trusted?: boolean; windowId?: string; pid?: number;
      }>(inspRes.stdout || '{}');
      if (inspRes.exitCode !== 0 || !parsed.matchedWindow || !parsed.trusted ||
          parsed.pid !== pid || parsed.windowId !== windowId || !Array.isArray(parsed.elements)) {
        return { stepIndex: index, ok: false, action: 'inspect', abortedReason: 'Could not verify inspected window' };
      }
      elementsOut = parsed.elements.slice(0, inspOpts.maxElements ?? 80);
      actions.push('inspect');
    }

    return {
      stepIndex: index,
      ok: true,
      action: actions.join('+') || 'step',
      ...(detail ? { detail } : {}),
      ...(readText !== undefined ? { text: readText } : {}),
      ...(elementsOut !== undefined ? { elements: elementsOut } : {}),
      ...(lastDelta ? { delta: lastDelta } : {}),
    };
  }

  public async batchAct(steps: BatchActionStep[]): Promise<BatchActionResult> {
    const started = Date.now();
    const snap = await this.loadPersistedSnapshotIfNeeded();
    const basePid = steps.find((s) => s.pid)?.pid ?? snap?.pid;
    const baseWin = steps.find((s) => s.windowId)?.windowId ?? snap?.windowId;

    const focusState = { focused: false };
    const outcomes: BatchActionStepOutcome[] = [];
    const readings: BatchReading[] = [];
    let abortedEarly = false;
    let abortedReason: string | undefined;

    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      const out = await this.executeStep(st, i, {
        basePid,
        baseWin,
        focusState,
        readings,
      }).catch((err): BatchActionStepOutcome => ({
        stepIndex: i, ok: false, action: 'step', abortedReason: err.message || 'Helper failed',
      }));
      outcomes.push(out);
      if (!out.ok) {
        abortedEarly = true;
        abortedReason = out.abortedReason ?? `Step ${i + 1} failed`;
        break;
      }
    }

    const completedCount = outcomes.filter((o) => o.ok).length;
    return {
      ok: !abortedEarly && completedCount === steps.length,
      completedCount,
      totalSteps: steps.length,
      abortedEarly,
      abortedReason,
      outcomes,
      ...(readings.length > 0 ? { readings } : {}),
      durationMs: Date.now() - started,
    };
  }
}

/**
 * Encodes a local image file in Node memory into an inline Anthropic `stream-json`
 * multimodal content block so the model sees images on Turn 0 without calling `Read`.
 * Never prints or logs base64 bytes.
 */
export async function encodeImageAsStreamBlock(
  filePath: string,
  maxBytes = 1_600_000,
): Promise<AnthropicImageContentBlock | null> {
  const ext = path.extname(filePath).toLowerCase();
  const mediaType = MIME_BY_EXT[ext];
  if (!mediaType) return null;

  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
      return null;
    }
    const buf = await fs.readFile(filePath);
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: mediaType,
        data: buf.toString('base64'),
      },
    };
  } catch {
    return null;
  }
}
