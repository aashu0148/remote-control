import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/server.js';
import type { RequestTraceRecord } from '../packages/host/src/debug-log.js';
import type { Scenario } from './cases.js';
import { Fixture, installDesktop } from './fixture.js';
import { asksForDecision, assess, type Result } from './runner.js';

async function configure(home: string) {
  const dev = path.join(homedir(), '.steward-dev');
  const profile = process.env.STEWARD_HOME || (existsSync(path.join(dev, 'config.json')) ? dev : path.join(homedir(), '.steward'));
  const { claude, live } = JSON.parse(await readFile(path.join(profile, 'config.json'), 'utf8'));
  await mkdir(path.join(home, 'chats'), { recursive: true });
  const sticky = path.join(profile, 'chats', 'active-agent.json');
  if (existsSync(sticky)) {
    const { kind } = JSON.parse(await readFile(sticky, 'utf8'));
    await writeFile(path.join(home, 'chats', 'active-agent.json'), JSON.stringify({ kind }));
  }
  await writeFile(path.join(home, 'config.json'), JSON.stringify({
    host: '127.0.0.1', port: 0, startupState: 'active', projectRoots: [home], claude, live,
  }), { mode: 0o600 });
}

export async function runCase(c: Scenario): Promise<Result> {
  const d = new Fixture(c);
  const result: Result = {
    id: c.id, group: c.group, status: 'error', issues: [], tools: 0,
    model: null, firstToolMs: null, durationMs: 0, events: d.events,
  };
  const root = await mkdtemp('/tmp/steward-bench-');
  const homeDir = path.join(root, 'home');
  let host: StewardHostRuntime | undefined;
  let socket: Awaited<ReturnType<typeof installDesktop>> | undefined;
  let start: number | undefined;
  const log = console.log;
  const previousSocket = process.env.STEWARD_EXTERNAL_HELPER_SOCK;
  const previousHelper = process.env.STEWARD_HELPER_BIN;
  console.log = console.error;
  try {
    await configure(homeDir);
    socket = await installDesktop(root, d);
    process.env.STEWARD_EXTERNAL_HELPER_SOCK = path.join(root, 'scripts', 'desktop.sock');
    process.env.STEWARD_HELPER_BIN = '/usr/bin/false';
    host = await createStewardHost({ homeDir, repoRoot: root, host: '127.0.0.1', port: 0,
      disableBackgroundLoops: true, enableWarmDaemons: true });
    await Promise.all([host.inventory.refresh(false), host.agent.awaitWarmActiveAgentDaemon()]);
    const session = await request(host.app).post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '223344' }).expect(200);
    start = Date.now();
    const { body } = await request(host.app).post('/api/chat')
      .set('Authorization', 'Bearer ' + session.body.token)
      .send({ message: c.prompt, channel: 'general', async: false })
      .timeout({ deadline: 90000 }).expect(200);
    result.durationMs = Date.now() - start;
    const audit = await host.store.readAuditLog();
    if (audit.some(a => a.action === 'focus_window_recovery' && a.details?.recovered === (c.fixture !== 'no-focus'))) {
      d.evidence.add('reported');
    }
    const traces = await readFile(host.paths.tracesLogPath, 'utf8').catch(() => '');
    const trace = traces.trim().split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as RequestTraceRecord).findLast(t => t.request === c.prompt);
    if (audit.some(a => a.action === 'claude_cli_request')) {
      result.model = trace?.claudeModel ?? null;
      const tools = trace?.toolEvents.filter(e => e.kind === 'tool_use') ?? [];
      result.tools = tools.length;
      if (tools.length) result.firstToolMs = Date.parse(tools[0].timestamp) - start;
      if (!result.model) result.issues.push('Missing model trace');
    }
    const reply = String(body.markdown ?? '');
    result.reply = reply;
    const asking = !!body.interactivePrompt || !!body.confirmationId || asksForDecision(c, reply);
    if (!reply.trim()) result.issues.push('Empty reply');
    result.issues.push(...assess(d, reply, asking));
    if (result.issues.length && d.unsupported.size) result.issues.push('Fixture unavailable: ' + [...d.unsupported].join(', '));
    result.status = d.blocked ? 'blocked' : result.issues.length ? 'fail' : 'pass';
    if (trace && trace.outcome !== 'ok') {
      result.issues.push('Host ' + trace.outcome);
      result.status = trace.outcome;
    }
  } catch (err) {
    if (start) result.durationMs = Date.now() - start;
    result.issues.push((err as Error).message.slice(0, 300));
    result.status = /timeout/i.test((err as Error).message) ? 'timeout' : 'error';
  } finally {
    try {
      await host?.close();
    } finally {
      console.log = log;
      if (previousSocket === undefined) delete process.env.STEWARD_EXTERNAL_HELPER_SOCK;
      else process.env.STEWARD_EXTERNAL_HELPER_SOCK = previousSocket;
      if (previousHelper === undefined) delete process.env.STEWARD_HELPER_BIN;
      else process.env.STEWARD_HELPER_BIN = previousHelper;
      socket?.close();
      await rm(root, { recursive: true, force: true });
    }
  }
  return result;
}
