import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { summarizeTraceSpeed, type RequestTraceRecord } from '../packages/host/src/debug-log.js';
import { catalog as cases, groups } from './cases.js';
import type { Result } from './runner.js';

export function summarize(results: Result[]) {
  const speed = summarizeTraceSpeed(results.map(r => ({
    durationMs: r.durationMs, outcome: r.status === 'pass' ? 'ok' : 'error', toolEvents: [],
  })));
  return {
    count: speed.count,
    passed: speed.okCount,
    blocked: results.filter(r => r.status === 'blocked').length,
    medianMs: speed.medianDurationMs,
    p90Ms: speed.p90DurationMs,
  };
}

export function report(results: Result[]) {
  const categories = groups.flatMap(group => {
    const subset = results.filter(r => r.group === group);
    return subset.length ? [{ group, ...summarize(subset) }] : [];
  });
  return { mode: 'steward-chat-fixture', models: [...new Set(results.map(r => r.model).filter(Boolean))], total: summarize(results), categories, results };
}

export function formatResult(r: Result) {
  return [
    r.status.toUpperCase().padEnd(7) + ' ' + r.id + '  ' + r.durationMs + 'ms'
      + '  first tool ' + (r.firstToolMs === null ? '—' : r.firstToolMs + 'ms')
      + '  ' + r.tools + ' tools  ' + (r.model ?? 'no model recorded'),
    ...r.issues.map(issue => '  ' + issue),
    ...(r.events.length ? ['  ' + r.events.join(' → ')] : []),
  ].join('\n');
}

// Retain measurements only. A trace can contain private prompts, tool arguments and screenshots.
type Measurement = Pick<RequestTraceRecord, 'durationMs' | 'outcome' | 'toolEvents'>;

export async function hostTimings(file: string) {
  const byPrompt = new Map<string, Measurement[]>();
  const prompts = new Set(cases.map(c => c.prompt));
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  let invalid = 0;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let t;
    try { t = JSON.parse(line); } catch { invalid++; continue; }
    if (!prompts.has(t?.request)) continue;
    if (!Number.isFinite(t.durationMs) || t.durationMs < 0
      || !['ok', 'error', 'blocked', 'timeout'].includes(t.outcome) || !Array.isArray(t.toolEvents)) {
      invalid++;
      continue;
    }
    const entries = byPrompt.get(t.request) ?? [];
    const toolEvents = t.toolEvents.filter((e: unknown) =>
      e && typeof e === 'object' && 'kind' in e && e.kind === 'tool_use'
    ).map(() => ({ kind: 'tool_use', timestamp: '' }));
    entries.push({ durationMs: t.durationMs, outcome: t.outcome, toolEvents });
    byPrompt.set(t.request, entries);
  }
  const timings = [...byPrompt].map(([prompt, entries]) => ({
    // Identical prompts can't distinguish a closed window from a cached read.
    cases: cases.filter(c => c.prompt === prompt).map(c => c.id),
    ...summarizeTraceSpeed(entries),
  }));
  return { mode: 'host-timings-only', invalid, timings };
}
