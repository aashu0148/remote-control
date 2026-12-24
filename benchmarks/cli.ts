import { parseArgs } from 'node:util';
import { catalog as cases, selectCases } from './cases.js';
import type { Result } from './runner.js';
import { formatResult, hostTimings, report } from './report.js';

const usage = `npm run bench -- --list
npm run bench -- <quick|all|original|extended|stale-field|autonomy|roadblocks|safety|hands-free|focus|case-id> [--json]
npm run bench -- --traces <file.jsonl> [--json]
Only a scenario selection starts Steward chat with the configured agent. Uses model quota and an isolated desktop fixture.`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      list: { type: 'boolean' }, help: { type: 'boolean' },
      json: { type: 'boolean' }, traces: { type: 'string' },
    },
  });
  const modes = positionals.length + Number(!!values.list) + Number(!!values.help) + Number(values.traces !== undefined);
  if (modes > 1) throw new Error('Choose one mode or scenario selection.');
  if (values.help || !modes) {
    console.log(usage);
    return;
  }
  if (values.list) {
    const catalog = cases.map(({ group, id, prompt, quick, priority }) => ({ group, id, prompt, quick: !!quick, priority }));
    console.log(values.json ? JSON.stringify(catalog) : catalog.map(c =>
      [c.quick ? '*' : ' ', c.group.padEnd(11), c.id.padEnd(19), c.priority ? '[HIGH] ' + c.prompt : c.prompt].join(' ')
    ).join('\n') + '\n* included in quick');
    return;
  }
  if (values.traces !== undefined) {
    const data = await hostTimings(values.traces);
    if (values.json) console.log(JSON.stringify(data));
    else {
      console.log('Host timings only · exact prompt matches · ' + data.invalid + ' invalid records');
      for (const t of data.timings) {
        console.log(t.cases.join('/') + '  ' + t.okCount + '/' + t.count + ' host OK  median '
          + t.medianDurationMs + 'ms  p90 ' + t.p90DurationMs + 'ms  mean tool calls ' + t.meanToolCalls);
      }
      if (!data.timings.length) console.log('No matching host traces.');
    }
    if (!data.timings.length) process.exitCode = 1;
    return;
  }
  const selected = selectCases(positionals[0]);
  if (!selected.length) throw new Error('Unknown selection. Use --list for case IDs.');
  const results: Result[] = [];
  const { runCase } = await import('./host.js');
  if (!values.json) console.log('Steward /api/chat · isolated desktop · ' + selected.length + ' cases');
  for (const c of selected) {
    const result = await runCase(c);
    results.push(result);
    if (!values.json) console.log(formatResult(result));
    else console.error(result.id, result.status, result.model ?? 'no model recorded', result.issues.join(', '));
  }
  const data = report(results);
  if (values.json) console.log(JSON.stringify(data));
  else {
    for (const row of [...data.categories, { group: 'total', ...data.total }]) {
      console.log(row.group + '  ' + row.passed + '/' + row.count + ' passed  ' + row.blocked
        + ' blocked  median ' + row.medianMs + 'ms  p90 ' + row.p90Ms + 'ms');
    }
    const failures = results.filter(r => r.status !== 'pass');
    if (failures.length) {
      console.log('\nFailed cases');
      for (const r of failures) console.log('  ' + r.id + ' — ' + r.issues.join(', '));
    }
  }
  if (data.total.passed !== selected.length) process.exitCode = 1;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
