import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createStewardHost,
  detectScreenshotIntent,
  extractAttachScreenshotTag,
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

describe('On-demand / Necessary-Only Chat Screenshots & Mobile Bandwidth Compression', () => {
  it('classifies screenshot intent accurately and honors explicit opt-outs', () => {
    expect(detectScreenshotIntent('check what agents are running')).toBe('none');
    expect(detectScreenshotIntent('git status in steward')).toBe('none');
    expect(detectScreenshotIntent('open Antigravity')).toBe('none');
    expect(detectScreenshotIntent('fix the login test and keep memory low')).toBe('none');

    expect(detectScreenshotIntent("fix the build and don't send a screenshot")).toBe('none');
    expect(detectScreenshotIntent('open Chrome without screenshots')).toBe('none');
    expect(detectScreenshotIntent('no before and after screenshots please')).toBe('none');

    expect(detectScreenshotIntent('open Chrome and send me a screenshot')).toBe('single');
    expect(detectScreenshotIntent('show me the screen')).toBe('single');
    expect(detectScreenshotIntent('let me see my desktop')).toBe('single');
    expect(detectScreenshotIntent('run tests and attach a screenshot')).toBe('single');

    expect(detectScreenshotIntent('click deploy and show before and after')).toBe('before_after');
    expect(detectScreenshotIntent('resize the window with before/after screenshots')).toBe('before_after');
  });

  it('extracts and strips [ATTACH_SCREENSHOT] directives cleanly', () => {
    const plain = extractAttachScreenshotTag('Everything looks clean.');
    expect(plain).toEqual({ cleanMarkdown: 'Everything looks clean.', requested: false, windowId: undefined });

    const full = extractAttachScreenshotTag('Clicked the modal button.\n\n[ATTACH_SCREENSHOT]');
    expect(full).toEqual({ cleanMarkdown: 'Clicked the modal button.', requested: true, windowId: undefined });

    const win = extractAttachScreenshotTag('Here is the dialog state.\n[ATTACH_SCREENSHOT:mac-42]');
    expect(win).toEqual({ cleanMarkdown: 'Here is the dialog state.', requested: true, windowId: 'mac-42' });
  });

  it('avoids before/after screenshots on routine chat turns, attaches only when asked or necessary, and passes mobile compression args', async () => {
    const homeDir = await makeTempDir('steward-shots-');
    const mockBin = path.join(homeDir, 'mock-claude.cjs');
    await fs.writeFile(
      mockBin,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const prompt = fs.readFileSync(0, "utf8").trim();',
        'if (prompt.includes("TRIGGER_AGENT_TAG")) {',
        '  console.log(JSON.stringify({ type: "result", result: "Visual layout updated.\\n\\n[ATTACH_SCREENSHOT:mac-101]" }));',
        '} else if (prompt.includes("TRIGGER_BLIND_CLICK")) {',
        '  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "./scripts/steward-os.sh mouse-click 400 300" } }] } }));',
        '  console.log(JSON.stringify({ type: "result", result: "Clicked coordinates (400, 300)." }));',
        '} else {',
        '  console.log(JSON.stringify({ type: "result", result: "Handled: " + prompt }));',
        '}',
      ].join('\n'),
      { mode: 0o755 },
    );

    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);
    host.config.claude.binary = mockBin;
    host.control.resume('test');

    const runner = (host.inventory as unknown as { runner: { runOsScript: (action: string, args?: string[]) => Promise<string> } }).runner;
    const shotCalls: string[][] = [];
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'screenshot') {
        shotCalls.push(args);
        const outPath = args[0];
        await fs.writeFile(outPath, Buffer.from('RIFF....WEBP', 'utf8'));
        return outPath;
      }
      if (action === 'open-app') return JSON.stringify({ ok: true, opened: true, pid: 321, windowId: 'mac-303' });
      if (action === 'list-windows') return JSON.stringify([{
        app: 'Calculator', title: 'Calculator', id: 'mac-303', pid: 321, x: 0, y: 0, width: 380, height: 520,
      }]);
      return '{}';
    });

    // 1. Routine general chat turn -> 0 screenshots
    const routine = await host.agent.handleRequest('check what branches exist in this repo');
    expect(routine.screenshots).toBeUndefined();
    expect(routine.screenshotUrl).toBeUndefined();
    expect(shotCalls.length).toBe(0);

    // 2. Routine open-app fast-path -> 0 screenshots
    const opened = await host.agent.handleRequest('open Calculator');
    expect(opened.screenshots).toBeUndefined();
    expect(opened.screenshotUrl).toBeUndefined();
    expect(shotCalls.length).toBe(0);

    // 3. Explicit single screenshot alongside action -> 1 compressed WebP screenshot, no before/after pair
    const single = await host.agent.handleRequest('check the dashboard and send me a screenshot');
    expect(single.screenshots).toBeUndefined();
    expect(single.screenshotUrl).toMatch(/^\/api\/screenshots\/shot_.*\.webp$/);
    expect(shotCalls.length).toBe(1);
    expect(shotCalls[0][2]).toBe('1600');
    expect(shotCalls[0][3]).toBe('80');

    // 4. Explicit before/after request -> captures before and after pair
    shotCalls.length = 0;
    const pair = await host.agent.handleRequest('resize the window and show before and after');
    expect(pair.screenshots?.beforeUrl).toMatch(/^\/api\/screenshots\/shot_.*\.webp$/);
    expect(pair.screenshots?.afterUrl).toMatch(/^\/api\/screenshots\/shot_.*\.webp$/);
    expect(pair.screenshotUrl).toBeUndefined();
    expect(shotCalls.length).toBe(2);

    // 5. Agent decides visual confirmation is necessary via [ATTACH_SCREENSHOT:<windowId>]
    shotCalls.length = 0;
    const agentTagged = await host.agent.handleRequest('verify the layout TRIGGER_AGENT_TAG');
    expect(agentTagged.markdown).toBe('Visual layout updated.');
    expect(agentTagged.screenshots).toBeUndefined();
    expect(agentTagged.screenshotUrl).toMatch(/^\/api\/screenshots\/shot_.*\.webp$/);
    expect(shotCalls.length).toBe(1);
    expect(shotCalls[0][1]).toBe('mac-101');

    // 6. Blind raw mouse-click without text read-back -> attaches single visual confirmation screenshot
    shotCalls.length = 0;
    const blindClick = await host.agent.handleRequest('click the icon TRIGGER_BLIND_CLICK');
    expect(blindClick.screenshots).toBeUndefined();
    expect(blindClick.screenshotUrl).toMatch(/^\/api\/screenshots\/shot_.*\.webp$/);
    expect(shotCalls.length).toBe(1);
  });

  it('honors script fallback format extension (e.g. .webp -> .jpg when cwebp is absent)', async () => {
    const homeDir = await makeTempDir('steward-shot-fallback-');
    const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
    runtimes.push(host);

    const runner = (host.inventory as unknown as { runner: { runOsScript: (action: string, args?: string[]) => Promise<string> } }).runner;
    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      if (action === 'screenshot') {
        const fallbackJpg = args[0].replace(/\.webp$/, '.jpg');
        await fs.writeFile(fallbackJpg, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return fallbackJpg;
      }
      return '{}';
    });

    const shot = await host.relay.takeScreenshot('mac-7');
    expect(shot.filename).toMatch(/\.jpg$/);
    expect(shot.url).toMatch(/^\/api\/screenshots\/shot_.*\.jpg$/);
  });
});
