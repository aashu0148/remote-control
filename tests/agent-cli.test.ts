import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCodexArgs,
  CodexStreamTranslator,
  parseExplicitAgentSwitchRequest,
  pickAgentCli,
  unwrapShell,
} from '../packages/host/src/agent-cli.js';
import { ClaudeStreamTracker } from '../packages/host/src/agent.js';
import { StreamJsonTraceCollector } from '../packages/host/src/debug-log.js';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/index.js';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

afterEach(async () => {
  while (runtimes.length > 0) await runtimes.pop()!.close().catch(() => undefined);
  while (tempDirs.length > 0) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

const has = (...names: string[]) => (name: string) => (names.includes(name) ? `/bin/${name}` : null);

// Recorded from a real `codex exec --json` run (codex-cli 0.145.0).
const CODEX_RUN = [
  '{"type":"thread.started","thread_id":"01a282ba-2b61-79d0-8b5e-2599612b0c13"}',
  '{"type":"turn.started"}',
  '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"Running it now."}}',
  '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"/bin/bash -lc \'echo hi\'","aggregated_output":"","exit_code":null,"status":"in_progress"}}',
  '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"/bin/bash -lc \'echo hi\'","aggregated_output":"hi\\n","exit_code":0,"status":"completed"}}',
  '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"done"}}',
  '{"type":"turn.completed","usage":{"input_tokens":33393,"cached_input_tokens":28035,"output_tokens":81}}',
].join('\n') + '\n';

const CODEX_FAILED = [
  '{"type":"thread.started","thread_id":"t-2"}',
  '{"type":"turn.started"}',
  '{"type":"error","message":"{\\"type\\":\\"error\\",\\"status\\":400,\\"error\\":{\\"message\\":\\"The \'x\' model is not supported.\\"}}"}',
  '{"type":"turn.failed","error":{"message":"{\\"type\\":\\"error\\",\\"status\\":400,\\"error\\":{\\"message\\":\\"The \'x\' model is not supported.\\"}}"}}',
].join('\n') + '\n';

describe('pickAgentCli', () => {
  it('prefers claude, falls back to codex, honours STEWARD_AGENT', () => {
    expect(pickAgentCli('claude', {}, has('claude', 'codex'))).toEqual({ kind: 'claude', binary: 'claude' });
    expect(pickAgentCli('claude', {}, has('codex'))).toEqual({ kind: 'codex', binary: 'codex' });
    expect(pickAgentCli('claude', {}, has())).toEqual({ kind: 'claude', binary: 'claude' });
    expect(pickAgentCli('claude', { STEWARD_AGENT: 'codex' }, has('claude'))).toEqual({ kind: 'codex', binary: 'codex' });
    expect(pickAgentCli('/no/such/claude', {}, has('codex')).kind).toBe('codex');
  });
});

describe('buildCodexArgs', () => {
  const base = { systemPrompt: 'Be "brief"', cwd: '/repo', addDirs: ['/a', '/b'], guardCommand: 'node "/g.mjs"' };

  it('acting + skipPermissions bypasses the sandbox and keeps the guard hook', () => {
    const args = buildCodexArgs({ ...base, isActing: true, skipPermissions: true });
    expect(args.slice(0, 5)).toEqual(['exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '-c']);
    expect(args).toContain('developer_instructions="Be \\"brief\\""');
    expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).toContain('hooks.PreToolUse=[{matcher="Bash|Write|Edit|MultiEdit|NotebookEdit",hooks=[{type="command",command="node \\"/g.mjs\\""}]}]');
    expect(args).not.toContain('--add-dir');
    expect(args).not.toContain('--model');
    expect(args.slice(-3)).toEqual(['--cd', '/repo', '-']);
  });

  it('paused mode is read-only; acting without skip writes to the workspace plus extra dirs', () => {
    const paused = buildCodexArgs({ ...base, isActing: false, skipPermissions: true });
    expect(paused.join(' ')).toContain('--sandbox read-only');
    expect(paused).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    const acting = buildCodexArgs({ ...base, isActing: true, skipPermissions: false });
    expect(acting.join(' ')).toContain('--sandbox workspace-write --cd /repo --add-dir /a --add-dir /b -');
  });

  it('resume uses the thread id and a config sandbox', () => {
    const args = buildCodexArgs({ ...base, isActing: false, skipPermissions: true, resumeSessionId: 'thread-9' });
    expect(args.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(args.slice(-4)).toEqual(['-c', 'sandbox_mode="read-only"', 'thread-9', '-']);
    expect(args).not.toContain('--cd');
  });
});

describe('CodexStreamTranslator', () => {
  it('feeds the Claude stream tracker: final text, session id and a Bash step', () => {
    const translator = new CodexStreamTranslator();
    const tracker = new ClaudeStreamTracker();
    const collector = new StreamJsonTraceCollector();
    // Split mid-line to prove partial chunks are buffered.
    for (const chunk of [CODEX_RUN.slice(0, 50), CODEX_RUN.slice(50)]) {
      const out = translator.push(chunk);
      tracker.push(out);
      collector.push(out);
    }
    tracker.push(translator.flush());
    collector.flush();

    const result = tracker.getResult();
    expect(result.text).toBe('done');
    expect(result.sessionId).toBe('01a282ba-2b61-79d0-8b5e-2599612b0c13');
    const tool = result.trace.find((t) => t.kind === 'tool');
    expect(tool?.toolName).toBe('Bash');
    expect(tool?.toolUseId).toBe('item_1');
    expect(tool?.status).toBe('done');
    expect(collector.events.some((e) => e.kind === 'tool_result' && !e.isError)).toBe(true);
    expect(translator.getError()).toBe('');
  });

  it('turns a failed turn into an error result with the readable message', () => {
    const translator = new CodexStreamTranslator();
    const lines = translator.push(CODEX_FAILED).trim().split('\n').map((l) => JSON.parse(l));
    const result = lines.find((l) => l.type === 'result');
    expect(result).toMatchObject({ is_error: true, result: "The 'x' model is not supported.", session_id: 't-2' });
    expect(translator.getError()).toBe("The 'x' model is not supported.");
  });

  it('unwraps bash -lc commands', () => {
    expect(unwrapShell("/bin/bash -lc 'echo it'\\''s'")).toBe("echo it's");
    expect(unwrapShell('ls -la')).toBe('ls -la');
  });
});

describe('invokeClaudeCli on Codex', () => {
  it('runs a turn through codex exec when the Claude binary is missing', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-codex-'));
    tempDirs.push(homeDir);
    const binDir = path.join(homeDir, 'bin');
    await fs.mkdir(binDir);
    const argsLog = path.join(homeDir, 'codex-args.json');
    // Fake `codex`: records argv + stdin, replays a recorded Codex run.
    await fs.writeFile(
      path.join(binDir, 'codex'),
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ args: process.argv.slice(2), stdin: fs.readFileSync(0, "utf8") }));`,
        `process.stdout.write(${JSON.stringify(CODEX_RUN)});`,
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = path.join(homeDir, 'no-claude-here');
    host.config.claude.env = { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` };
    host.control.pause('test');

    const res = await host.agent.invokeClaudeCli('hello codex', 'be terse');
    expect(res.text).toBe('done');
    expect(host.agent.getStickyAgentKind()).toBe('codex');
    expect(res.sessionId).toBe('01a282ba-2b61-79d0-8b5e-2599612b0c13');
    expect(res.trace.some((t) => t.kind === 'tool' && t.toolName === 'Bash')).toBe(true);

    const call = JSON.parse(await fs.readFile(argsLog, 'utf8')) as { args: string[]; stdin: string };
    expect(call.stdin).toBe('hello codex');
    expect(call.args[0]).toBe('exec');
    expect(call.args.join(' ')).toContain('--sandbox read-only');
    expect(call.args).toContain('developer_instructions="be terse"');
    expect(call.args).not.toContain('--print');
  });

  it('keeps an explicit Codex selection when its binary is missing on relaunch', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-codex-selection-'));
    tempDirs.push(homeDir);
    const claude = path.join(homeDir, 'claude');
    const codex = path.join(homeDir, 'codex');
    await fs.writeFile(claude, '#!/bin/sh\ntouch "$STEWARD_HOME/claude-called"\nexit 1\n', { mode: 0o755 });
    await fs.writeFile(codex, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(CODEX_RUN)});`, { mode: 0o755 });
    const options = { homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true };
    const host = await createStewardHost(options);
    runtimes.push(host);
    await request(host.app)
      .patch('/internal/config')
      .set('x-steward-internal-token', host.internalToken)
      .send({ claude: { binary: claude, env: { STEWARD_CODEX_BIN: codex } } })
      .expect(200);
    expect((await host.agent.handleRequest('/codex', { channel: 'general' })).markdown).toContain('Switched to **Codex**');
    await host.close();
    runtimes.pop();

    await fs.unlink(codex);
    const restarted = await createStewardHost(options);
    runtimes.push(restarted);
    await expect(restarted.agent.invokeClaudeCli('hello', 'be terse')).rejects.toThrow(/codex|ENOENT/i);
    expect(restarted.agent.getStickyAgentKind()).toBe('codex');
    expect(await fs.readdir(homeDir)).not.toContain('claude-called');
  });

  it('fails over between Claude and Codex in both directions and reports both when neither works', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-codex-failover-'));
    tempDirs.push(homeDir);
    const binDir = path.join(homeDir, 'bin');
    await fs.mkdir(binDir);
    const claudeHitsPath = path.join(homeDir, 'claude-hits.log');
    const codexCallsPath = path.join(homeDir, 'codex-calls.jsonl');

    // Fake `claude` installed on PATH that emits the exact org-disabled stream-json response on stdout and exits 1
    await fs.writeFile(
      path.join(binDir, 'claude'),
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        `fs.appendFileSync(${JSON.stringify(claudeHitsPath)}, "hit\\n");`,
        'process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access" }] } }) + "\\n");',
        'process.exit(1);',
      ].join('\n'),
      { mode: 0o755 },
    );

    // Fake `codex` installed on PATH
    await fs.writeFile(
      path.join(binDir, 'codex'),
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        `fs.appendFileSync(${JSON.stringify(codexCallsPath)}, JSON.stringify({ args, stdin: fs.readFileSync(0, "utf8") }) + "\\n");`,
        `process.stdout.write(${JSON.stringify(CODEX_RUN)});`,
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = path.join(binDir, 'claude');
    host.config.claude.env = { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` };
    host.control.resume('test');

    // Turn 1: hits disabled Claude once, fails over immediately to Codex, and succeeds!
    const turn1 = await host.agent.handleRequest('Can you see what is going on in the Mac?', {
      channel: 'general',
      liveViewActive: false,
    });
    expect(turn1.markdown).toBe('done');

    // Turn 2: skips broken Claude completely (0 extra hits) and resumes the Codex thread!
    const turn2 = await host.agent.handleRequest('Now check the open Chrome tabs', {
      channel: 'general',
      liveViewActive: false,
    });
    expect(turn2.markdown).toBe('done');

    const claudeHits = (await fs.readFile(claudeHitsPath, 'utf8')).trim().split('\n');
    expect(claudeHits).toHaveLength(1);

    const codexCalls = (await fs.readFile(codexCallsPath, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { args: string[]; stdin: string });
    expect(codexCalls).toHaveLength(2);
    expect(codexCalls[0].args[0]).toBe('exec');
    expect(codexCalls[0].args[1]).not.toBe('resume');
    expect(codexCalls[1].args.slice(0, 2)).toEqual(['exec', 'resume']);
    expect(codexCalls[1].args).toContain('01a282ba-2b61-79d0-8b5e-2599612b0c13');

    // The settings form submits Claude options even when the active CLI hasn't changed.
    await request(host.app)
      .patch('/internal/config')
      .set('x-steward-internal-token', host.internalToken)
      .send({ claude: { model: 'sonnet', provider: 'anthropic', binary: host.config.claude.binary } })
      .expect(200);
    expect(host.agent.getStickyAgentKind()).toBe('codex');

    await host.close();
    runtimes.pop();

    const host2 = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host2);
    host2.control.resume('test');
    expect(host2.agent.getStickyAgentKind()).toBe('codex');

    const turn3AfterRestart = await host2.agent.handleRequest('Still on Codex after restart?', {
      channel: 'general',
      liveViewActive: false,
    });
    expect(turn3AfterRestart.markdown).toBe('done');
    expect((await fs.readFile(claudeHitsPath, 'utf8')).trim().split('\n')).toHaveLength(1);

    // User deliberately asks "switch to claude" while Claude is STILL org-disabled -> tries Claude once and bounces back to Codex!
    const bounceRes = await host2.agent.handleRequest('switch to claude', {
      channel: 'general',
      liveViewActive: false,
    });
    expect(bounceRes.markdown).toContain('Tried switching to **Claude**');
    expect(bounceRes.markdown).toContain('switched back to **Codex**');
    expect(host2.agent.getStickyAgentKind()).toBe('codex');
    expect((await fs.readFile(claudeHitsPath, 'utf8')).trim().split('\n')).toHaveLength(2);

    // Codex runs out of quota while Claude is still down: name both failures and keep the selection.
    // Then Claude recovers and must take over on its own.
    await fs.writeFile(
      path.join(binDir, 'codex'),
      [
        '#!/usr/bin/env node',
        `process.stdout.write(${JSON.stringify(
          [
            '{"type":"thread.started","thread_id":"t-dead"}',
            '{"type":"turn.started"}',
            '{"type":"turn.failed","error":{"message":"You’ve hit your usage limit. Try again later."}}',
          ].join('\n') + '\n',
        )});`,
        'process.exit(1);',
      ].join('\n'),
      { mode: 0o755 },
    );

    const bothDown = host2.agent.invokeClaudeCli('What is running now?', 'be terse');
    await expect(bothDown).rejects.toThrow(/Codex: You’ve hit your usage limit[\s\S]*Claude: .*disabled Claude/);
    expect(host2.agent.getStickyAgentKind()).toBe('codex');

    const claudeCallPath = path.join(homeDir, 'claude-call.json');
    await fs.writeFile(
      path.join(binDir, 'claude'),
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        // The host keeps stdin open for steering, so answer after the first chunk instead of waiting for EOF.
        'process.stdin.once("data", (stdin) => {',
        `fs.writeFileSync(${JSON.stringify(claudeCallPath)}, JSON.stringify({ args: process.argv.slice(2), stdin: String(stdin) }));`,
        `fs.appendFileSync(${JSON.stringify(claudeHitsPath)}, "hit-ok\\n");`,
        'process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_claude_recovered", model: "sonnet" }) + "\\n");',
        'process.stdout.write(JSON.stringify({ type: "assistant", session_id: "sess_claude_recovered", message: { content: [{ type: "text", text: "claude recovered" }] } }) + "\\n");',
        'process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess_claude_recovered", result: "claude recovered" }) + "\\n");',
        'process.exit(0); });',
      ].join('\n'),
      { mode: 0o755 },
    );
    const recovered = await host2.agent.handleRequest('What is running now?', {
      channel: 'general',
      liveViewActive: false,
    });
    expect(recovered.markdown).toBe('claude recovered');
    expect(host2.agent.getStickyAgentKind()).toBe('claude');

    // Claude cannot resume the Codex thread, so it gets the request in full plus the earlier turns.
    const call = JSON.parse(await fs.readFile(claudeCallPath, 'utf8')) as { args: string[]; stdin: string };
    expect(call.args).not.toContain('--resume');
    expect(call.stdin).toContain('What is running now?');
    expect(call.args.join('\n')).toContain('Still on Codex after restart?');
  });

  it('parses deliberate user CLI switch requests without hijacking desktop window commands', () => {
    expect(parseExplicitAgentSwitchRequest('switch to claude')).toEqual({ target: 'claude', remainder: '' });
    expect(parseExplicitAgentSwitchRequest('try Claude again')).toEqual({ target: 'claude', remainder: '' });
    expect(parseExplicitAgentSwitchRequest('/codex check open tabs')).toEqual({
      target: 'codex',
      remainder: 'check open tabs',
    });
    expect(parseExplicitAgentSwitchRequest('switch to claude and summarize my windows')).toEqual({
      target: 'claude',
      remainder: 'summarize my windows',
    });
    expect(parseExplicitAgentSwitchRequest('switch to Claude window')).toBeNull();
    expect(parseExplicitAgentSwitchRequest('use Codex on ~/coding/remote-control')).toBeNull();
  });
});
