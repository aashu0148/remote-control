import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  classifyLatency,
  createInactiveTunnelLatency,
  formatLatencyCompact as formatSharedCompact,
  formatLatencySplit,
  isDisplayableTunnelLatency,
  type TunnelLatency,
} from '@steward/shared';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/index.js';
import {
  isTunnelUpgradeRequest,
  TunnelLatencyMonitor,
  type TunnelLatencySocket,
} from '../packages/host/src/tunnel-latency.js';
import {
  formatLatencyCompact as formatPwaCompact,
  getDisplayableTunnelLatency,
  getLatencyBottleneckLabel,
  getLatencyToneClass,
} from '../packages/pwa/src/latency.js';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop()!;
    await rt.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function createFakeSocket(): TunnelLatencySocket & {
  sent: Array<Record<string, unknown>>;
  terminated: boolean;
  readyState: number;
} {
  return {
    OPEN: 1,
    readyState: 1,
    sent: [],
    terminated: false,
    send(data: string) {
      this.sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    terminate() {
      this.terminated = true;
      this.readyState = 3;
    },
  };
}

describe('Latency classification, split, and UI formatting', () => {
  it('keeps fast pings neutral with no bottleneck or warning color', () => {
    const c = classifyLatency(46, 3);
    expect(c).toEqual({
      rttMs: 46,
      networkMs: 43,
      hostMs: 3,
      status: 'good',
      bottleneck: 'none',
    });
    expect(formatSharedCompact(c)).toBe('46ms');
    expect(formatPwaCompact(c)).toBe('46ms');
    expect(formatLatencySplit(c)).toBe('Net 43ms · Host 3ms');
    expect(getLatencyBottleneckLabel(c)).toBeNull();
    expect(getLatencyToneClass(c.status)).toContain('text-slate-400');
    expect(getLatencyToneClass(c.status)).not.toContain('emerald');
    expect(getLatencyToneClass(c.status)).not.toContain('amber');
    expect(getLatencyToneClass(c.status)).not.toContain('rose');
  });

  it('identifies slow network/tunnel when RTT is high and host is fast', () => {
    const elevated = classifyLatency(310, 4);
    expect(elevated.status).toBe('elevated');
    expect(elevated.bottleneck).toBe('network');
    expect(elevated.networkMs + elevated.hostMs).toBe(elevated.rttMs);
    expect(formatPwaCompact(elevated)).toBe('310ms · net');
    expect(getLatencyBottleneckLabel(elevated)).toBe('Tunnel slow');
    expect(getLatencyToneClass(elevated.status)).toContain('amber');

    const slow = classifyLatency(680, 5);
    expect(slow.status).toBe('slow');
    expect(slow.bottleneck).toBe('network');
    expect(formatPwaCompact(slow)).toBe('680ms · net');
    expect(getLatencyToneClass(slow.status)).toContain('rose');
  });

  it('identifies slow Mac host when host lag dominates the round trip', () => {
    const hostElevated = classifyLatency(140, 105);
    expect(hostElevated.status).toBe('elevated');
    expect(hostElevated.bottleneck).toBe('host');
    expect(hostElevated.networkMs).toBe(35);
    expect(formatPwaCompact(hostElevated)).toBe('140ms · host');
    expect(getLatencyBottleneckLabel(hostElevated)).toBe('Mac slow');

    const hostSlow = classifyLatency(260, 225);
    expect(hostSlow.status).toBe('slow');
    expect(hostSlow.bottleneck).toBe('host');
    expect(hostSlow.networkMs).toBe(35);
    expect(formatPwaCompact(hostSlow)).toBe('260ms · host');
  });

  it('identifies when both network and host are slow and clamps hostMs <= rttMs', () => {
    const both = classifyLatency(580, 210);
    expect(both.status).toBe('slow');
    expect(both.bottleneck).toBe('both');
    expect(both.networkMs).toBe(370);
    expect(formatPwaCompact(both)).toBe('580ms · net+host');
    expect(getLatencyBottleneckLabel(both)).toBe('Tunnel & Mac slow');

    const clamped = classifyLatency(20, 75);
    expect(clamped.hostMs).toBe(20);
    expect(clamped.networkMs).toBe(0);
    expect(clamped.networkMs + clamped.hostMs).toBe(clamped.rttMs);
  });

  it('hides indicator when disconnected, inactive, or unsampled', () => {
    const inactive = createInactiveTunnelLatency();
    expect(isDisplayableTunnelLatency(inactive)).toBe(false);
    expect(getDisplayableTunnelLatency(inactive, true)).toBeNull();

    const unsampled: TunnelLatency = {
      active: true,
      tunnelClients: 1,
      rttMs: null,
      networkMs: null,
      hostMs: null,
      status: null,
      bottleneck: null,
      measuredAt: null,
    };
    expect(isDisplayableTunnelLatency(unsampled)).toBe(false);
    expect(getDisplayableTunnelLatency(unsampled, true)).toBeNull();

    const activeSample: TunnelLatency = {
      active: true,
      tunnelClients: 1,
      rttMs: 42,
      networkMs: 40,
      hostMs: 2,
      status: 'good',
      bottleneck: 'none',
      measuredAt: new Date().toISOString(),
    };
    expect(isDisplayableTunnelLatency(activeSample)).toBe(true);
    expect(getDisplayableTunnelLatency(activeSample, true)).not.toBeNull();
    expect(getDisplayableTunnelLatency(activeSample, false)).toBeNull();
  });
});

describe('isTunnelUpgradeRequest detection', () => {
  it('rejects direct localhost and direct LAN connections', () => {
    expect(
      isTunnelUpgradeRequest({
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:8443' },
        allowCloudflareTunnel: true,
        tunnelActive: true,
      }),
    ).toBe(false);

    expect(
      isTunnelUpgradeRequest({
        remoteAddress: '192.168.1.44',
        headers: { host: '192.168.1.10:8443' },
        allowCloudflareTunnel: false,
        tunnelActive: false,
      }),
    ).toBe(false);
  });

  it('detects Cloudflare Tunnel via headers, quick tunnel host, custom domain, or forwarded loopback', () => {
    expect(
      isTunnelUpgradeRequest({
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:8443', 'cf-ray': '8f1234abcd-BOM' },
      }),
    ).toBe(true);

    expect(
      isTunnelUpgradeRequest({
        remoteAddress: '127.0.0.1',
        headers: { host: 'happy-otter.trycloudflare.com' },
      }),
    ).toBe(true);

    expect(
      isTunnelUpgradeRequest({
        remoteAddress: '127.0.0.1',
        headers: { host: 'steward.example.com' },
        cloudflareHostname: 'https://steward.example.com',
      }),
    ).toBe(true);

    expect(
      isTunnelUpgradeRequest({
        remoteAddress: '::ffff:127.0.0.1',
        headers: { host: '127.0.0.1:8443', 'x-forwarded-for': '203.0.113.9' },
        allowCloudflareTunnel: true,
      }),
    ).toBe(true);
  });
});

describe('TunnelLatencyMonitor unit behavior', () => {
  it('measures real RTT split, ignores backgrounded pongs, and hides when last tunnel client leaves', () => {
    let mono = 1000;
    let wall = 1_700_000_000_000;
    let hostLag = 3;

    const monitor = new TunnelLatencyMonitor({
      initialPingDelayMs: 0,
      pingIntervalMs: 10_000,
      nowMs: () => mono,
      wallNowMs: () => wall,
      sampleHostLagMs: () => hostLag,
    });

    // Direct local socket is ignored
    const localWs = createFakeSocket();
    expect(monitor.attachClient(localWs, false)).toBe(false);
    expect(localWs.sent).toHaveLength(0);
    expect(monitor.getSummary().active).toBe(false);

    // Tunnel socket attaches and immediately gets a ping
    const phoneWs = createFakeSocket();
    expect(monitor.attachClient(phoneWs, true)).toBe(true);
    expect(phoneWs.sent).toHaveLength(1);
    expect(phoneWs.sent[0]?.type).toBe('ping');
    const firstId = (phoneWs.sent[0]?.payload as { id: string }).id;

    // Wrong ID is ignored
    mono += 50;
    monitor.handleClientMessage(phoneWs, JSON.stringify({ type: 'pong', id: 'wrong_id' }));
    expect(monitor.getSummary().rttMs).toBeNull();

    // Matching pong completes the round trip (50ms total, 3ms host -> 47ms net)
    monitor.handleClientMessage(phoneWs, JSON.stringify({ type: 'pong', id: firstId }));
    const summary1 = monitor.getSummary();
    expect(summary1.active).toBe(true);
    expect(summary1.tunnelClients).toBe(1);
    expect(summary1.rttMs).toBe(50);
    expect(summary1.hostMs).toBe(3);
    expect(summary1.networkMs).toBe(47);
    expect(summary1.status).toBe('good');
    expect(summary1.bottleneck).toBe('none');
    expect(phoneWs.sent[1]?.type).toBe('latency');

    // Backgrounded pong does not overwrite the good reading with a huge wakeup spike
    mono += 5000;
    monitor.pingAll();
    const bgId = (phoneWs.sent[2]?.payload as { id: string }).id;
    mono += 18_000;
    monitor.handleClientMessage(phoneWs, JSON.stringify({ type: 'pong', id: bgId, hidden: true }));
    expect(monitor.getSummary().rttMs).toBe(50);

    // Host stall during next ping is attributed to host
    mono += 5000;
    hostLag = 220;
    monitor.pingAll();
    const stallId = (phoneWs.sent[3]?.payload as { id: string }).id;
    mono += 260;
    wall += 28_260;
    monitor.handleClientMessage(phoneWs, JSON.stringify({ type: 'pong', id: stallId }));
    const summary2 = monitor.getSummary();
    expect(summary2.rttMs).toBe(260);
    expect(summary2.hostMs).toBe(220);
    expect(summary2.networkMs).toBe(40);
    expect(summary2.status).toBe('slow');
    expect(summary2.bottleneck).toBe('host');

    // Disconnecting hides the indicator immediately
    monitor.detachClient(phoneWs);
    const afterClose = monitor.getSummary();
    expect(afterClose.active).toBe(false);
    expect(afterClose.tunnelClients).toBe(0);
    expect(afterClose.rttMs).toBeNull();

    monitor.dispose();
  });

  it('reaps unresponsive tunnel clients after missed pings', () => {
    let mono = 1000;
    const monitor = new TunnelLatencyMonitor({
      initialPingDelayMs: 0,
      pingIntervalMs: 10_000,
      maxMissedPings: 2,
      nowMs: () => mono,
    });
    const ws = createFakeSocket();
    monitor.attachClient(ws, true);
    expect(monitor.getActiveTunnelClientCount()).toBe(1);

    // Miss #1: still connected
    mono += 10_000;
    monitor.pingAll();
    expect(ws.terminated).toBe(false);
    expect(monitor.getActiveTunnelClientCount()).toBe(1);

    // Miss #2: terminated and hidden
    mono += 10_000;
    monitor.pingAll();
    expect(ws.terminated).toBe(true);
    expect(monitor.getActiveTunnelClientCount()).toBe(0);
    expect(monitor.getSummary().active).toBe(false);

    monitor.dispose();
  });
});

describe('Host E2E tunnel ping over existing /ws/events connection', () => {
  it('shows latency only while a phone is connected via tunnel, splits host vs network, and hides on disconnect', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-ping-e2e-'));
    tempDirs.push(homeDir);
    await fs.writeFile(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        host: '127.0.0.1',
        port: 0,
        startupState: 'paused',
        remoteAccess: {
          mode: 'cloudflare_quick',
          allowCloudflareTunnel: true,
          cloudflareHostname: '',
          cloudflareTunnelId: '',
        },
      }),
      'utf8',
    );

    let simulatedHostLag = 2;
    const runtime = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
      tunnelLatencyOptions: {
        initialPingDelayMs: 25,
        pingIntervalMs: 2500,
        minPingRequestGapMs: 50,
        sampleHostLagMs: () => simulatedHostLag,
      },
    });
    runtimes.push(runtime);
    const { port } = await runtime.listen();

    // Pair and obtain session token
    const pairRes = await request(runtime.app)
      .post('/api/auth/pair')
      .send({ code: runtime.auth.getPairingCode(), passcode: '123456' })
      .expect(200);
    const token = pairRes.body.token as string;

    // 1. Nobody connected -> /internal/dashboard & /internal/status report inactive
    const dashEmpty = await request(runtime.app)
      .get('/internal/dashboard')
      .set('x-steward-internal-token', runtime.internalToken)
      .expect(200);
    expect(dashEmpty.body.tunnelLatency.active).toBe(false);
    expect(dashEmpty.body.tunnelLatency.tunnelClients).toBe(0);
    expect(dashEmpty.body.tunnelLatency.rttMs).toBeNull();

    // 2. Direct local WebSocket (not via tunnel) does NOT activate tunnel ping
    const localWs = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=${encodeURIComponent(token)}`);
    const localSnap = await new Promise<Record<string, unknown>>((resolve, reject) => {
      localWs.once('message', (data) => resolve(JSON.parse(data.toString('utf8'))));
      localWs.once('error', reject);
    });
    expect(localSnap.type).toBe('snapshot');
    expect((localSnap.payload as { viaTunnel?: boolean }).viaTunnel).toBe(false);

    await new Promise((r) => setTimeout(r, 80));
    const dashLocalOnly = await request(runtime.app)
      .get('/internal/dashboard')
      .set('x-steward-internal-token', runtime.internalToken)
      .expect(200);
    expect(dashLocalOnly.body.tunnelLatency.active).toBe(false);
    expect(dashLocalOnly.body.tunnelLatency.tunnelClients).toBe(0);

    // 3. Phone connects via Cloudflare Tunnel headers -> receives ping over /ws/events & measures RTT
    const tunnelWs = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=${encodeURIComponent(token)}`, {
      headers: {
        'cf-ray': '9a1234567890-SIN',
        'cf-connecting-ip': '198.51.100.42',
        'x-forwarded-for': '198.51.100.42',
      },
    });

    const received: Array<{ type: string; payload: unknown }> = [];
    const waitForEvent = (type: string, minIndex = 0) =>
      new Promise<{ type: string; payload: unknown; index: number }>((resolve, reject) => {
        const check = () => {
          for (let i = minIndex; i < received.length; i++) {
            if (received[i]?.type === type) {
              return { ...received[i]!, index: i };
            }
          }
          return null;
        };
        const found = check();
        if (found) return resolve(found);
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for WS event "${type}"`)), 4000);
        const onMsg = () => {
          const hit = check();
          if (hit) {
            clearTimeout(timer);
            tunnelWs.off('message', onMsg);
            resolve(hit);
          }
        };
        tunnelWs.on('message', onMsg);
      });

    tunnelWs.on('message', (data) => {
      received.push(JSON.parse(data.toString('utf8')) as { type: string; payload: unknown });
    });

    const snapEv = await waitForEvent('snapshot');
    expect((snapEv.payload as { viaTunnel?: boolean }).viaTunnel).toBe(true);

    const pingEv1 = await waitForEvent('ping');
    const pingId1 = (pingEv1.payload as { id: string }).id;
    // Simulate ~45ms round trip on the network
    await new Promise((r) => setTimeout(r, 45));
    tunnelWs.send(JSON.stringify({ type: 'pong', id: pingId1 }));

    const latEv1 = await waitForEvent('latency');
    const lat1 = latEv1.payload as TunnelLatency;
    expect(lat1.active).toBe(true);
    expect(lat1.tunnelClients).toBe(1);
    expect(lat1.rttMs).not.toBeNull();
    expect(lat1.rttMs!).toBeGreaterThanOrEqual(35);
    expect(lat1.hostMs).toBe(2);
    expect(lat1.networkMs! + lat1.hostMs!).toBe(lat1.rttMs);
    expect(lat1.status).toBe('good');

    // Desktop /internal/dashboard & /internal/status both expose the live tunnel ping
    const dashActive = await request(runtime.app)
      .get('/internal/dashboard')
      .set('x-steward-internal-token', runtime.internalToken)
      .expect(200);
    expect(dashActive.body.tunnelLatency.active).toBe(true);
    expect(dashActive.body.tunnelLatency.rttMs).toBe(lat1.rttMs);
    expect(dashActive.body.tunnelLatency.networkMs).toBe(lat1.networkMs);
    expect(dashActive.body.tunnelLatency.hostMs).toBe(lat1.hostMs);

    const statusActive = await request(runtime.app)
      .get('/internal/status')
      .set('x-steward-internal-token', runtime.internalToken)
      .expect(200);
    expect(statusActive.body.tunnelLatency.active).toBe(true);
    expect(statusActive.body.tunnelLatency.rttMs).toBe(lat1.rttMs);

    // 4. Simulate slow Mac host via ping_request -> bottleneck flips to 'host'
    simulatedHostLag = 210;
    await new Promise((r) => setTimeout(r, 60));
    const beforePing2 = received.length;
    tunnelWs.send(JSON.stringify({ type: 'ping_request' }));
    const pingEv2 = await waitForEvent('ping', beforePing2);
    const pingId2 = (pingEv2.payload as { id: string }).id;
    await new Promise((r) => setTimeout(r, 240));
    tunnelWs.send(JSON.stringify({ type: 'pong', id: pingId2 }));

    const latEv2 = await waitForEvent('latency', pingEv2.index + 1);
    const lat2 = latEv2.payload as TunnelLatency;
    expect(lat2.status).toBe('slow');
    expect(lat2.bottleneck).toBe('host');
    expect(lat2.hostMs).toBe(210);
    expect(lat2.networkMs! + lat2.hostMs!).toBe(lat2.rttMs);

    // 5. Disconnect tunnel phone -> desktop hides indicator immediately (even while localWs stays open!)
    await new Promise<void>((resolve) => {
      tunnelWs.once('close', () => resolve());
      tunnelWs.close();
    });
    await new Promise((r) => setTimeout(r, 40));

    const dashDisconnected = await request(runtime.app)
      .get('/internal/dashboard')
      .set('x-steward-internal-token', runtime.internalToken)
      .expect(200);
    expect(dashDisconnected.body.tunnelLatency.active).toBe(false);
    expect(dashDisconnected.body.tunnelLatency.tunnelClients).toBe(0);
    expect(dashDisconnected.body.tunnelLatency.rttMs).toBeNull();

    localWs.close();
  });

  it('captures real Node event-loop stalls in hostMs without mocked samplers', async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-ping-real-eld-'));
    tempDirs.push(homeDir);
    await fs.writeFile(
      path.join(homeDir, 'config.json'),
      JSON.stringify({
        host: '127.0.0.1',
        port: 0,
        startupState: 'paused',
        remoteAccess: {
          mode: 'cloudflare_quick',
          allowCloudflareTunnel: true,
          cloudflareHostname: '',
          cloudflareTunnelId: '',
        },
      }),
      'utf8',
    );

    const runtime = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
      tunnelLatencyOptions: {
        initialPingDelayMs: 25,
        pingIntervalMs: 5000,
      },
    });
    runtimes.push(runtime);
    const { port } = await runtime.listen();

    const pairRes = await request(runtime.app)
      .post('/api/auth/pair')
      .send({ code: runtime.auth.getPairingCode(), passcode: '123456' })
      .expect(200);
    const token = pairRes.body.token as string;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events?token=${encodeURIComponent(token)}`, {
      headers: {
        'cf-ray': '9b0000111123-SJC',
        'cf-connecting-ip': '203.0.113.78',
        'x-forwarded-for': '203.0.113.78',
      },
    });
    const latPromise = new Promise<TunnelLatency>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for real ELD latency')), 4000);
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type: string; payload: unknown };
        if (msg.type === 'ping') {
          const id = (msg.payload as { id: string }).id;
          // Delay 15ms so ELD timer arms, then send pong and stall the Node event loop for 120ms
          setTimeout(() => {
            ws.send(JSON.stringify({ type: 'pong', id }));
            const end = performance.now() + 120;
            while (performance.now() < end) {
              // intentional busy-wait to simulate a real host stall during ping flight
            }
          }, 15);
        } else if (msg.type === 'latency') {
          clearTimeout(timer);
          resolve(msg.payload as TunnelLatency);
        }
      });
    });

    const lat = await latPromise;
    expect(lat.active).toBe(true);
    expect(lat.rttMs!).toBeGreaterThanOrEqual(100);
    expect(lat.hostMs!).toBeGreaterThanOrEqual(80);
    expect(lat.bottleneck).toBe('host');
    expect(lat.networkMs! + lat.hostMs!).toBe(lat.rttMs);

    ws.close();
  });
});
