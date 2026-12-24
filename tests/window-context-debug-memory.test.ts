import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyAgentApp } from '../packages/shared/src/index.js';
import { requestsMemorySave, isFastOperatorTurn } from '../packages/host/src/fast-operator-context.js';
import {
  AuditAndJournalStore,
  createStewardHost,
  DebugTraceLogger,
  initializeStewardHome,
  readGitBranchFast,
  readRootEntriesFast,
  resolveStewardPaths,
  StreamJsonTraceCollector,
  WindowContextEnricher,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Multi-Desktop Window Context, Debug Trace Logging, and Smart Memory', () => {
  it('distinguishes an explicit memory save from a lookup, a refusal or quoted instructions', () => {
    expect(requestsMemorySave('Please store it then. I will ask you to read your memory later.')).toBe(true);
    expect(requestsMemorySave('Remember this bug.')).toBe(true);
    expect(requestsMemorySave('Did you store them in your memory?')).toBe(false);
    expect(requestsMemorySave('Do not store this in your memory.')).toBe(false);
    expect(requestsMemorySave('Read "Please remember this" aloud.')).toBe(false);
    expect(isFastOperatorTurn({ prompt: 'Read your memory', channel: 'general', hasPendingIntent: false, referencedTaskIds: [] })).toBe(false);
  });

  it('persists complete notes once and propagates storage failures', async () => {
    const paths = resolveStewardPaths(await makeTempDir('steward-notes-'));
    const store = new AuditAndJournalStore(paths);
    await store.appendContextMemory('Check the composer.\nKeep drafts.');
    await store.appendContextMemory('Check the composer. Keep drafts.');
    expect((await fs.readFile(paths.contextMemoryPath, 'utf8')).split('Check the composer. Keep drafts.')).toHaveLength(2);
    const broken = new AuditAndJournalStore({ ...paths, contextMemoryPath: paths.memoryDir });
    await expect(broken.appendContextMemory('A new note')).rejects.toThrow();
  });

  it('classifies Conductor, Code, and Antigravity as agent apps and enriches windows with git branch & root entries', async () => {
    expect(classifyAgentApp('Conductor', 'Conductor').isAgentApp).toBe(true);
    expect(classifyAgentApp('Conductor', 'Conductor').agentKind).toBe('conductor');
    expect(classifyAgentApp('Code', 'index.ts — apply-frontend').agentKind).toBe('vscode');

    // Create a realistic fake project repo with a git branch and frontend/backend folders
    const rootDir = await makeTempDir('steward-proj-');
    const repoDir = path.join(rootDir, 'apply-frontend');
    await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'components'), { recursive: true });
    await fs.writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/job-templates\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'package.json'), '{"name":"apply-frontend"}\n', 'utf8');

    expect(await readGitBranchFast(repoDir)).toBe('feat/job-templates');
    const entries = await readRootEntriesFast(repoDir);
    expect(entries).toContain('components/');
    expect(entries).toContain('src/');
    expect(entries).toContain('package.json');

    const enricher = new WindowContextEnricher(() => [rootDir]);
    const enriched = await enricher.enrichWindows([
      {
        id: 'mac-901',
        app: 'Code',
        pid: 0,
        title: 'JobTemplate.tsx — apply-frontend',
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
        focused: false,
        onCurrentSpace: false,
        minimized: false,
        isAgentApp: true,
        agentKind: 'vscode',
        status: 'idle',
        oneLineStatus: 'Idle',
        lastChangedAt: new Date().toISOString(),
        readerSource: 'none',
        needsAttention: false,
      },
    ]);

    expect(enriched[0].projectPath).toBe(path.resolve(repoDir));
    expect(enriched[0].projectName).toBe('apply-frontend');
    expect(enriched[0].gitBranch).toBe('feat/job-templates');
    expect(enriched[0].rootEntries).toContain('src/');
    expect(enriched[0].onCurrentSpace).toBe(false);
  });

  it('auto-upserts observed projects into projects.md and recalls relevant past work from journal memory', async () => {
    const homeDir = await makeTempDir('steward-mem-');
    const paths = resolveStewardPaths(homeDir);
    await initializeStewardHome(paths);
    const store = new AuditAndJournalStore(paths);

    await store.upsertProjectMemory({
      name: 'apply-frontend',
      projectPath: '/Users/test/coding/apply-frontend',
      tool: 'Code',
      branch: 'feat/job-templates',
      rootEntries: ['src/', 'package.json'],
    });
    // Repeat identical upsert should be deduplicated
    await store.upsertProjectMemory({
      name: 'apply-frontend',
      projectPath: '/Users/test/coding/apply-frontend',
      tool: 'Code',
      branch: 'feat/job-templates',
      rootEntries: ['src/', 'package.json'],
    });

    const projMd = await fs.readFile(paths.projectsMemoryPath, 'utf8');
    const matches = projMd.match(/\/Users\/test\/coding\/apply-frontend/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(projMd).toContain('branch=feat/job-templates');

    await store.logJournal({
      request: 'switch apply-frontend to job-template branch and run thermo review',
      channel: 'general',
      intent: 'general_agent_request',
      steps: ['Bash:git checkout feat/job-templates'],
      skillsUsed: ['thermo-nuclear-review'],
      outcome: 'ok',
      summary: 'Switched apply-frontend to feat/job-templates and ran review.',
      durationMs: 4200,
    });

    const recalled = await store.searchRelevantPastWork('check apply-frontend job template branch');
    expect(recalled.length).toBeGreaterThan(0);
    expect(recalled[0]).toContain('apply-frontend');
    expect(recalled[0]).toContain('feat/job-templates');
  });

  it('captures incremental tool events on timeout/failure into logs/traces.jsonl and exposes /api/debug/traces', async () => {
    const collector = new StreamJsonTraceCollector();
    collector.push(
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git status' } }] },
      }) + '\n',
    );
    collector.push(
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', content: 'On branch feat/job-templates', is_error: false }] },
      }) + '\n',
    );
    collector.flush();
    expect(collector.events).toHaveLength(2);
    expect(collector.events[0].inputSummary).toBe('git status');

    const homeDir = await makeTempDir('steward-trace-');
    const mockBin = path.join(homeDir, 'mock-claude-hang.sh');
    await fs.writeFile(
      mockBin,
      [
        '#!/bin/sh',
        'echo \'{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"git -C /tmp/apply-frontend branch"}}]}}\'',
        'echo "simulated stderr warning" >&2',
        'sleep 15',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.config.claude.inputFormat = 'text';
    host.config.claude.timeoutMs = 5000;
    host.control.resume('test');

    const runner = (host.inventory as unknown as { runner: { runOsScript: (action: string) => Promise<string> } }).runner;
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string) => {
      if (action === 'list-windows') {
        return JSON.stringify([
          {
            id: 'mac-500',
            app: 'Conductor',
            pid: 0,
            title: 'Conductor',
            x: 0,
            y: 0,
            width: 1200,
            height: 800,
            focused: false,
            onCurrentSpace: false,
            minimized: false,
          },
        ]);
      }
      return '{}';
    });

    await host.inventory.refresh(false);
    const res = await host.agent.handleRequest('check conductor branches', { liveViewActive: true });
    expect(res.markdown).toMatch(/paused/i);
    expect(res.markdown).not.toContain('traces.jsonl');
    expect(res.markdown).not.toMatch(/\d+ms/);
    expect(res.suggestedActions?.map((a) => a.kind)).toEqual(['continue_run', 'retry_run']);

    const traces = await host.debugLog.readRecent(5);
    expect(traces.length).toBeGreaterThanOrEqual(1);
    expect(traces[0].outcome).toBe('timeout');
    expect(traces[0].timedOut).toBe(true);
    expect(traces[0].stderr).toContain('simulated stderr warning');
    expect(traces[0].toolEvents.some((e) => e.inputSummary?.includes('git -C /tmp/apply-frontend branch'))).toBe(true);
    expect(traces[0].windowsSnapshot.some((w) => w.app === 'Conductor' && w.onCurrentSpace === false)).toBe(true);

    // Verify /api/debug/traces endpoint returns the captured trace cleanly
    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '5555' });
    const token = pairRes.body.token as string;
    const apiTraces = await request(host.app).get('/api/debug/traces').set('Authorization', `Bearer ${token}`);
    expect(apiTraces.status).toBe(200);
    expect(apiTraces.body.traces[0].timedOut).toBe(true);
    expect(DebugTraceLogger).toBeDefined();
  });
});
