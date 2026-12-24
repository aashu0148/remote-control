import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const native = path.resolve('native/macos');
const helper = path.join(native, 'bin/steward-helper');
const run = promisify(execFile);

it('contains no native global pointer dispatch, including optional fallback paths', async () => {
  for (const file of ['StewardHelper.swift', 'StewardHelperLive.swift', 'StewardHelperSocket.swift']) {
    const source = await readFile(path.join(native, file), 'utf8');
    expect(source).not.toMatch(/CGEvent\((mouseEventSource|scrollWheelEvent)|CGWarpMouseCursorPosition|CGDisplayMoveCursorToPoint|CGEventCreateMouseEvent/);
  }
});

describe.skipIf(process.platform !== 'darwin' || !existsSync(helper))('Mac pointer-free helper', () => {
  let home: string;
  beforeEach(async () => { home = await mkdtemp('/tmp/steward-pointer-'); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });

  async function refusal(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    const env = { ...process.env, STEWARD_HOME: home, STEWARD_HELPER_NO_SOCKET: '1', STEWARD_INTERNAL_TOKEN: undefined, ...overrides };
    try {
      await run(helper, args, { env, timeout: 4000 });
      throw new Error('Expected refusal');
    } catch (err) {
      const failure = err as { code: number; stdout: string };
      expect(failure.code).toBe(4);
      return JSON.parse(failure.stdout);
    }
  }

  it('skips raw moves, drags, wheel and forced clicks before requesting permission or focus', async () => {
    const target = ['--pid', String(process.pid), '--window', 'mac-999999999'];
    for (const args of [
      ['safe-move', '10', '20', ...target],
      ['safe-drag', '10', '20', '50', '50', ...target],
      ['safe-scroll', '-200', ...target],
      ['safe-scroll', '200', '30', '50', ...target],
      ['safe-click', '10', '20', 'double', ...target],
      ['safe-click-element', String(process.pid), 'mac-999999999', '{"label":"Apply","forceMouseClick":true}'],
      ['safe-click-element', String(process.pid), 'mac-999999999', '{"label":"Apply","doubleClick":true}'],
    ]) {
      expect(await refusal(args)).toMatchObject({
        ok: false, clicked: false, skipped: true, reason: 'requires_system_pointer',
      });
    }
  });

  it('sends sanitized feedback and respects host refusal before dispatch', async () => {
    const received: unknown[] = [];
    const server = http.createServer(async (req, res) => {
      let content = '';
      for await (const chunk of req) content += chunk;
      if (req.url === '/internal/cursor' && req.headers['x-steward-internal-token'] === 'test') {
        received.push(JSON.parse(content));
      }
      res.writeHead(409).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const env = {
      STEWARD_LOCAL_URL: 'http://127.0.0.1:' + (server.address() as net.AddressInfo).port,
      STEWARD_INTERNAL_TOKEN: 'test',
    };
    try {
      await refusal(['safe-click-element', String(process.pid), 'mac-999999999', '{"label":"private","forceMouseClick":true}'], env);
      const result = await refusal(['focus', String(process.pid), 'mac-999999999'], env);
      expect(result.reason).toBe('control_unavailable');
      expect(received).toMatchObject([
        { phase: 'skipped', kind: 'click', reason: 'requires_system_pointer' },
        { phase: 'start', kind: 'focus', method: 'window_focus' },
      ]);
      expect(JSON.stringify(received)).not.toContain('private');
    } finally {
      server.close();
    }
  });

  it('version-gates older daemon commands and never replays an action after a lost reply', async () => {
    const socket = path.join(home, 'mock.sock');
    const calls: string[] = [];
    const server = net.createServer(client => {
      client.once('data', data => {
        calls.push(JSON.parse(data.toString()).args[0]);
        client.end();
      });
    });
    server.listen(socket);
    await once(server, 'listening');
    try {
      const result = await refusal(['move', '20', '30', '--pid', String(process.pid), '--window', 'mac-999999999'],
        { STEWARD_HELPER_NO_SOCKET: '0', STEWARD_HELPER_SOCK: socket });
      expect(calls).toEqual(['safe-move']);
      expect(result.reason).toBe('unverified');
    } finally {
      server.close();
    }
  });

  it('fails closed with live pause enabled and a file token when the host cannot be reached', async () => {
    await writeFile(path.join(home, '.internal-token'), 'local-test');
    const result = await refusal(['focus', String(process.pid), 'mac-999999999'], {
      STEWARD_LOCAL_URL: 'http://127.0.0.1:0', STEWARD_ENFORCE_LIVE_PAUSE: '1',
    });
    expect(result.reason).toBe('control_unavailable');
  });

  it('stops before keyboard input if the host cancels during preflight', async () => {
    const phases: string[] = [];
    const server = http.createServer(async (req, res) => {
      let content = '';
      for await (const chunk of req) content += chunk;
      const { phase } = JSON.parse(content);
      phases.push(phase);
      res.writeHead(phase === 'start' ? 200 : 409).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const args = ['hotkey', 'return', '--pid', String(process.pid), '--window', 'mac-999999999'];
      const env = {
        STEWARD_LOCAL_URL: 'http://127.0.0.1:' + (server.address() as net.AddressInfo).port,
        STEWARD_INTERNAL_TOKEN: 'test',
      };
      const result = await run(helper, args, { env: { ...process.env, ...env, STEWARD_HOME: home, STEWARD_HELPER_NO_SOCKET: '1' } })
        .catch((err: { code: number; stdout: string }) => err);
      if ('code' in result && result.code === 2) return; // No AX permission in headless CI
      expect(JSON.parse(result.stdout)).toMatchObject({ reason: 'control_unavailable' });
      expect(phases).toEqual(['start', 'heartbeat', 'failed']);
    } finally {
      server.close();
    }
  });
});
