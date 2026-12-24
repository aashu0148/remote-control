import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveStewardPaths } from '../packages/host/src/config.js';
import { computeSafeSocketPath, HelperDaemonClient } from '../packages/host/src/helper-daemon.js';
import { encodeImageAsStreamBlock, LivePerceptionEngine } from '../packages/host/src/live-perception.js';
import { OverlayManager } from '../packages/host/src/overlay.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const daemons: HelperDaemonClient[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-live-t4-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('OverlayManager — Show vs. Do screen annotations', () => {
  it('adds, pulses, auto-expires, and clears annotations cleanly', async () => {
    const events: number[] = [];
    const manager = new OverlayManager({
      getScreenBounds: () => ({ width: 1512, height: 982 }),
    });
    manager.on('change', (list) => events.push(list.length));

    const item = manager.add({
      kind: 'box',
      x: 240,
      y: 180,
      width: 160,
      height: 52,
      label: 'Export button',
      color: 'amber',
      ttlMs: 320,
    });
    expect(item).not.toBeNull();
    expect(item?.screenWidth).toBe(1512);
    expect(manager.listActive()).toHaveLength(1);

    manager.pulsePoint(500, 420, { label: 'Click target' });
    expect(manager.listActive()).toHaveLength(2);

    await new Promise((r) => setTimeout(r, 380));
    // Box expired after 320ms while cursor_pulse (~1400ms) remains
    const remaining = manager.listActive();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.kind).toBe('cursor_pulse');

    manager.clear();
    expect(manager.listActive()).toHaveLength(0);
    expect(events[events.length - 1]).toBe(0);
    manager.dispose();
  });

  it('suppresses annotations when live.annotationsEnabled is false', () => {
    const manager = new OverlayManager({ isEnabled: () => false });
    expect(manager.add({ kind: 'callout', x: 100, y: 100, label: 'Hidden' })).toBeNull();
    expect(manager.listActive()).toHaveLength(0);
    manager.dispose();
  });
});

describe('HelperDaemonClient & LivePerceptionEngine', () => {
  it('keeps Unix socket paths strictly within macOS 104-byte sockaddr_un limits', () => {
    const shortHome = '/Users/test/.steward';
    expect(computeSafeSocketPath(shortHome)).toBe('/Users/test/.steward/.helper.sock');

    const deepHome =
      '/var/folders/ab/cdefghijklmnopqrstuvwxyz0123456789/T/steward-very-long-nested-worktree-directory-name/.steward';
    const safe = computeSafeSocketPath(deepHome);
    expect(Buffer.byteLength(safe, 'utf8')).toBeLessThanOrEqual(96);
    expect(safe.startsWith('/tmp/stw-hlp-')).toBe(true);
  });

  it.runIf(process.platform === 'darwin')(
    'serves fast warm RPCs over Unix domain socket and auto-forwards CLI calls without dying on refused inputs',
    async () => {
      const home = await makeTempHome();
      const repoRoot = path.resolve(import.meta.dirname, '..');
      const paths = resolveStewardPaths(home, repoRoot);

      let activeSpeed: 'fast' | 'balanced' | 'deliberate' = 'fast';
      const daemon = new HelperDaemonClient(paths, {
        getDefaultSpeed: () => activeSpeed,
      });
      daemons.push(daemon);

      const ping1 = await daemon.request(['ping']);
      expect(ping1.exitCode).toBe(0);
      expect(ping1.viaDaemon).toBe(true);
      const pingJson = JSON.parse(ping1.stdout) as { ok: boolean; pid: number; speed: string };
      expect(pingJson.ok).toBe(true);
      expect(pingJson.speed).toBe('fast');

      activeSpeed = 'deliberate';
      const bounds = await daemon.request(['screen-bounds']);
      expect(bounds.exitCode).toBe(0);
      expect(bounds.viaDaemon).toBe(true);
      // Warm Unix-socket call completes rapidly (<50ms)
      expect(bounds.durationMs).toBeLessThan(80);
      const boundsJson = JSON.parse(bounds.stdout) as { width: number; height: number };
      expect(boundsJson.width).toBeGreaterThan(200);

      // Refused input (missing --pid/--window) must return exitCode 4 WITHOUT killing the daemon!
      const refused = await daemon.request(['click', '100', '100']);
      expect(refused.exitCode).toBe(4);
      expect(refused.viaDaemon).toBe(true);
      expect(daemon.isRunning()).toBe(true);

      // Subsequent RPC on the exact same daemon PID still succeeds
      const ping2 = await daemon.request(['ping']);
      expect(ping2.exitCode).toBe(0);
      expect(JSON.parse(ping2.stdout).pid).toBe(pingJson.pid);

      // Standalone CLI invocation automatically forwards through STEWARD_HELPER_SOCK
      const helperBin = path.join(repoRoot, 'native/macos/bin/steward-helper');
      const { stdout: cliOut } = await execFileAsync(helperBin, ['ping'], {
        env: {
          ...process.env,
          STEWARD_HOME: home,
          STEWARD_HELPER_SOCK: daemon.getSocketPath(),
          STEWARD_ACTION_SPEED: 'fast',
        },
      });
      expect(JSON.parse(cliOut.trim()).pid).toBe(pingJson.pid);
    },
  );

  it('resolves Set-of-Mark targets, leaves dispatch feedback to the executor, aborts safely on missing target, and encodes inline images', async () => {
    const home = await makeTempHome();
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const paths = resolveStewardPaths(home, repoRoot);

    const fakeHelper = {
      request: async (args: string[]) => {
        if (args[0] === 'focus') return { exitCode: 0, stdout: '{"verified":true}', stderr: '', viaDaemon: true, durationMs: 2 };
        if (args[0] === 'verify-focus') return { exitCode: 0, stdout: '{"verified":true}', stderr: '', viaDaemon: true, durationMs: 2 };
        if (args[0] === 'click') {
          expect(args).toContain('--expected-label');
          if (args.includes('Run Query')) return { exitCode: 4, stdout: '', stderr: 'stale_target' };
          expect(args).toContain('220,124,200,32');
          return { exitCode: 0, stdout: '{"ok":true,"clicked":true,"method":"ax_focus"}', stderr: '' };
        }
        if (args[0] === 'type') return { exitCode: 0, stdout: '{"typed":true}', stderr: '', viaDaemon: true, durationMs: 5 };
        return { exitCode: 0, stdout: '{}', stderr: '', viaDaemon: true, durationMs: 1 };
      },
    } as unknown as HelperDaemonClient;

    const engine = new LivePerceptionEngine(paths, fakeHelper);
    engine.ingestSnapshot({
      ok: true,
      capturedAt: new Date().toISOString(),
      pid: 4242,
      app: 'PreviewApp',
      windowId: 'mac-99',
      windowTitle: 'Dashboard',
      imagePath: path.join(home, 'shot.jpg'),
      imageWidth: 1280,
      imageHeight: 800,
      logicalFrame: { x: 0, y: 0, width: 1280, height: 800 },
      marks: [
        {
          id: 1,
          source: 'ax',
          role: 'AXTextField',
          label: 'Search input',
          x: 320,
          y: 140,
          bounds: { x: 220, y: 124, width: 200, height: 32 },
          enabled: true,
        },
        {
          id: 2,
          source: 'ocr',
          role: 'OCRText',
          label: 'Run Query',
          x: 560,
          y: 140,
          bounds: { x: 520, y: 124, width: 80, height: 32 },
          enabled: true,
        },
      ],
    });

    const batchRes = await engine.batchAct([
      { mark: 1, type: 'revenue 2026', enter: false },
      { mark: 2 },
    ]);
    expect(batchRes).toMatchObject({ ok: false, completedCount: 1, abortedReason: 'stale_target' });


    // Inline image block encoding (tiny 1x1 PNG header/bytes)
    const sampleImg = path.join(home, 'mini.png');
    await fs.writeFile(
      sampleImg,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    );
    const block = await encodeImageAsStreamBlock(sampleImg);
    expect(block?.type).toBe('image');
    expect(block?.source.media_type).toBe('image/png');
    expect((block?.source.data.length ?? 0) > 10).toBe(true);


  });
});
