import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/server.js';

const runtimes: StewardHostRuntime[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop()!;
    await rt.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Claude CLI idle timeout, hard safety cap, and Continue/Retry recovery', () => {
  it('resets the idle timer on stdout/tool progress so active runs outlive timeoutMs', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-idle-reset-'));
    tempDirs.push(homeDir);

    const mockBin = path.join(homeDir, 'mock-claude-active.sh');
    await fs.writeFile(
      mockBin,
      [
        '#!/bin/sh',
        'echo \'{"type":"system","subtype":"init","session_id":"sess_active_1","model":"claude-opus-4-6"}\'',
        'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do',
        '  sleep 0.3',
        '  echo "{\\"type\\":\\"assistant\\",\\"session_id\\":\\"sess_active_1\\",\\"message\\":{\\"content\\":[{\\"type\\":\\"tool_use\\",\\"id\\":\\"tu_$i\\",\\"name\\":\\"Read\\",\\"input\\":{\\"file_path\\":\\"/tmp/file_$i.ts\\"}}]}}"',
        '  echo "{\\"type\\":\\"user\\",\\"session_id\\":\\"sess_active_1\\",\\"message\\":{\\"content\\":[{\\"type\\":\\"tool_result\\",\\"tool_use_id\\":\\"tu_$i\\",\\"content\\":\\"ok\\"}]}}"',
        'done',
        'echo \'{"type":"assistant","session_id":"sess_active_1","message":{"content":[{"type":"text","text":"All 6 files checked successfully."}]}}\'',
        'echo \'{"type":"result","session_id":"sess_active_1","is_error":false,"result":"All 6 files checked successfully."}\'',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.config.claude.inputFormat = 'text';
    host.config.claude.timeoutMs = 3500; // >11x above each 0.3s step gap & above spawn jitter, yet below ~4.8s runtime
    host.config.claude.maxRunMs = 25_000;
    host.control.resume('test');

    const res = await host.agent.handleRequest('inspect all 6 files', { liveViewActive: true });
    expect(res.markdown).toBe('All 6 files checked successfully.');
    expect(res.steps.length).toBeGreaterThanOrEqual(6);
    expect(res.durationMs ?? 0).toBeGreaterThanOrEqual(3500);
  }, 30_000);

  it('enforces the hard maxRunMs safety cap with a plain-language summary and Continue/Retry actions', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-max-run-'));
    tempDirs.push(homeDir);

    const mockBin = path.join(homeDir, 'mock-claude-endless.sh');
    await fs.writeFile(
      mockBin,
      [
        '#!/bin/sh',
        'echo \'{"type":"system","subtype":"init","session_id":"sess_cap_1","model":"claude-opus-4-6"}\'',
        'i=0',
        'while true; do',
        '  i=$((i+1))',
        '  echo "{\\"type\\":\\"assistant\\",\\"session_id\\":\\"sess_cap_1\\",\\"message\\":{\\"content\\":[{\\"type\\":\\"tool_use\\",\\"id\\":\\"tu_$i\\",\\"name\\":\\"Read\\",\\"input\\":{\\"file_path\\":\\"/tmp/part_$i.ts\\"}}]}}"',
        '  echo "{\\"type\\":\\"user\\",\\"session_id\\":\\"sess_cap_1\\",\\"message\\":{\\"content\\":[{\\"type\\":\\"tool_result\\",\\"tool_use_id\\":\\"tu_$i\\",\\"content\\":\\"ok\\"}]}}"',
        '  sleep 0.1',
        'done',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.config.claude.inputFormat = 'text';
    host.config.claude.timeoutMs = 15_000; // idle limit far above maxRunMs so maxRunMs deterministically fires first
    host.config.claude.maxRunMs = 3500; // comfortably above spawn jitter so multiple steps finish before hard cap
    host.control.resume('test');

    const res = await host.agent.handleRequest('run endless audit', { liveViewActive: true });
    expect(res.markdown).toContain('safety limit');
    expect(res.markdown).toContain('Done so far');
    expect(res.markdown).not.toMatch(/\d+ms/);
    expect(res.markdown).not.toContain('Claude CLI timed out');
    expect(res.markdown).not.toContain('traces.jsonl');
    expect(res.suggestedActions?.map((a) => a.kind)).toEqual(['continue_run', 'retry_run']);
  }, 20_000);

  it('summarizes completed side effects on idle timeout and resumes via claude --resume on Continue, or starts fresh on Retry', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-resume-flow-'));
    tempDirs.push(homeDir);
    const argsLogPath = path.join(homeDir, 'invocations.log');
    const promptLogPath = path.join(homeDir, 'prompts.log');

    const mockBin = path.join(homeDir, 'mock-claude-resume.sh');
    await fs.writeFile(
      mockBin,
      [
        '#!/bin/sh',
        `printf -- '%s\\n' "$*" >> "${argsLogPath}"`,
        'STDIN_BODY="$(cat)"',
        `printf -- '---PROMPT---\\n%s\\n' "$STDIN_BODY" >> "${promptLogPath}"`,
        'case "$*" in',
        '  *"--resume sess_keep_42"*)',
        '    echo \'{"type":"system","subtype":"init","session_id":"sess_keep_42","model":"claude-opus-4-6"}\'',
        '    echo \'{"type":"assistant","session_id":"sess_keep_42","message":{"content":[{"type":"text","text":"Picked up where we stopped and finished the remaining check."}]}}\'',
        '    echo \'{"type":"result","session_id":"sess_keep_42","is_error":false,"result":"Picked up where we stopped and finished the remaining check."}\'',
        '    exit 0',
        '    ;;',
        'esac',
        'if [ -f "' + path.join(homeDir, 'allow_retry_success') + '" ]; then',
        '  echo \'{"type":"system","subtype":"init","session_id":"sess_retry_99","model":"claude-opus-4-6"}\'',
        '  echo \'{"type":"assistant","session_id":"sess_retry_99","message":{"content":[{"type":"text","text":"Completed cleanly from scratch."}]}}\'',
        '  echo \'{"type":"result","session_id":"sess_retry_99","is_error":false,"result":"Completed cleanly from scratch."}\'',
        '  exit 0',
        'fi',
        'echo \'{"type":"system","subtype":"init","session_id":"sess_keep_42","model":"claude-opus-4-6"}\'',
        'echo \'{"type":"assistant","session_id":"sess_keep_42","message":{"content":[{"type":"text","text":"Found the bug in agent.ts and notified Antigravity."},{"type":"tool_use","id":"tu_1","name":"Read","input":{"file_path":"/tmp/agent.ts"}}]}}\'',
        'echo \'{"type":"user","session_id":"sess_keep_42","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","content":"ok"}]}}\'',
        'echo \'{"type":"assistant","session_id":"sess_keep_42","message":{"content":[{"type":"tool_use","id":"tu_2","name":"Bash","input":{"command":"steward-os.sh relay-message 123 \\"Antigravity\\" \\"Fix the bug\\""}}]}}\'',
        'echo \'{"type":"user","session_id":"sess_keep_42","message":{"content":[{"type":"tool_result","tool_use_id":"tu_2","content":"delivered"}]}}\'',
        'echo \'{"type":"assistant","session_id":"sess_keep_42","message":{"content":[{"type":"tool_use","id":"tu_3","name":"Bash","input":{"command":"npm test","description":"Run unit tests"}}]}}\'',
        'sleep 15',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.config.claude.inputFormat = 'text';
    host.config.claude.timeoutMs = 3500;
    host.config.claude.maxRunMs = 25_000;
    host.control.resume('test');

    // 1. Initial run stalls on tool #3 after completing Read + relay-message
    const paused = await host.agent.handleRequest('find the bug and ask Antigravity to fix it', {
      liveViewActive: true,
      channel: 'general',
    });
    expect(paused.markdown).toContain('Checked agent.ts');
    expect(paused.markdown).toContain('Sent a message to Antigravity');
    expect(paused.markdown).toContain('Run unit tests');
    expect(paused.markdown).toContain('Found the bug in agent.ts');
    expect(paused.markdown).not.toMatch(/\d+ms/);
    expect(paused.markdown).not.toContain('traces.jsonl');
    expect(paused.markdown).not.toContain('trc_');
    expect(paused.suggestedActions?.map((a) => a.label)).toEqual(['Continue', 'Retry']);

    const cp = host.agent.getInterruptedCheckpoint('general');
    expect(cp?.sessionId).toBe('sess_keep_42');
    expect(cp?.completedSteps).toEqual(['Checked agent.ts', 'Sent a message to Antigravity']);
    expect(cp?.inProgressStep).toBe('Run unit tests');

    // 2. Continue resumes the captured Claude CLI session via --resume
    const resumed = await host.agent.handleRequest('Continue where you stopped', {
      liveViewActive: true,
      channel: 'general',
      recoveryAction: 'continue',
    });
    expect(resumed.markdown).toBe('Picked up where we stopped and finished the remaining check.');
    expect(host.agent.getInterruptedCheckpoint('general')).toBeNull();

    const argsLog = await fs.readFile(argsLogPath, 'utf8');
    expect(argsLog).toContain('--resume sess_keep_42');

    // 3. Trigger another pause and verify Retry runs the original prompt cleanly without --resume
    await host.agent.handleRequest('check build status carefully', { liveViewActive: true, channel: 'general' });
    await fs.writeFile(path.join(homeDir, 'allow_retry_success'), '1', 'utf8');
    const retried = await host.agent.handleRequest('Retry from scratch', {
      liveViewActive: true,
      channel: 'general',
      recoveryAction: 'retry',
    });
    expect(retried.markdown).toBe('Completed cleanly from scratch.');
    const promptsLog = await fs.readFile(promptLogPath, 'utf8');
    const promptChunks = promptsLog.split('---PROMPT---\n').filter(Boolean);
    expect(promptChunks[promptChunks.length - 1].trim()).toBe('check build status carefully');
  }, 30_000);

  it('falls back to saved progress checkpoint when --resume fails', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-resume-fallback-'));
    tempDirs.push(homeDir);
    const promptLogPath = path.join(homeDir, 'fallback-prompts.log');

    const mockBin = path.join(homeDir, 'mock-claude-resume-fail.sh');
    await fs.writeFile(
      mockBin,
      [
        '#!/bin/sh',
        'STDIN_BODY="$(cat)"',
        `printf -- '---PROMPT---\\n%s\\n' "$STDIN_BODY" >> "${promptLogPath}"`,
        'case "$*" in',
        '  *"--resume"*)',
        '    echo "session not found" >&2',
        '    exit 1',
        '    ;;',
        'esac',
        'case "$STDIN_BODY" in',
        '  *"Continuation context"*)',
        '    echo \'{"type":"system","subtype":"init","session_id":"sess_new_2","model":"claude-opus-4-6"}\'',
        '    echo \'{"type":"assistant","session_id":"sess_new_2","message":{"content":[{"type":"text","text":"Continued cleanly using saved progress."}]}}\'',
        '    echo \'{"type":"result","session_id":"sess_new_2","is_error":false,"result":"Continued cleanly using saved progress."}\'',
        '    exit 0',
        '    ;;',
        'esac',
        'echo \'{"type":"system","subtype":"init","session_id":"sess_expired_1","model":"claude-opus-4-6"}\'',
        'echo \'{"type":"assistant","session_id":"sess_expired_1","message":{"content":[{"type":"tool_use","id":"tu_1","name":"Edit","input":{"file_path":"/tmp/fix.ts"}}]}}\'',
        'echo \'{"type":"user","session_id":"sess_expired_1","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","content":"edited"}]}}\'',
        'sleep 15',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.config.claude.inputFormat = 'text';
    host.config.claude.timeoutMs = 3500;
    host.config.claude.maxRunMs = 25_000;
    host.control.resume('test');

    await host.agent.handleRequest('apply fix and verify', { liveViewActive: true, channel: 'general' });
    const continued = await host.agent.handleRequest('continue', { liveViewActive: true, channel: 'general' });
    expect(continued.markdown).toBe('Continued cleanly using saved progress.');

    const promptsLog = await fs.readFile(promptLogPath, 'utf8');
    expect(promptsLog).toContain('apply fix and verify');
    expect(promptsLog).toContain('Edited fix.ts');
    expect(promptsLog).toContain('do NOT repeat actions/messages that already succeeded');
  }, 30_000);
});
