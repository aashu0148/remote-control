import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  AdaptiveBitrateController,
  AnnexBToAvccConverter,
  createStewardHost,
  encodeStv1Packet,
  STV1_FLAG_CONFIG,
  STV1_FLAG_KEYFRAME,
  STV1_HEADER_BYTES,
  STV1_MAGIC,
  Stv1FrameReader,
  type CaptureBackend,
  type CaptureBackendConfig,
  type StewardHostRuntime,
  type Stv1Packet,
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

describe('Low-Latency Adaptive Screen Streaming (STV1 + ABR + /ws/stream)', () => {
  it('encodes and reassembles fragmented STV1 binary packets cleanly', () => {
    const p1 = encodeStv1Packet({
      flags: STV1_FLAG_CONFIG,
      tier: 1,
      width: 960,
      height: 540,
      fps: 15,
      seq: 1,
      tsMs: 100,
      payload: Buffer.from([1, 0x4d, 0x00, 0x1f, 0xff, 0xe1, 0, 4, 0x67, 0x4d, 0x00, 0x1f, 1, 0, 2, 0x68, 0xee]),
    });
    const p2 = encodeStv1Packet({
      flags: STV1_FLAG_KEYFRAME,
      tier: 2,
      width: 1080,
      height: 608,
      fps: 18,
      seq: 2,
      tsMs: 160,
      payload: Buffer.from([0, 0, 0, 4, 0x65, 0x88, 0x84, 0x21]),
    });

    const combined = Buffer.concat([Buffer.from('junk'), p1, p2]);
    const reader = new Stv1FrameReader();

    // Feed in tiny arbitrary fragments (7 bytes at a time)
    const decoded: Stv1Packet[] = [];
    for (let i = 0; i < combined.length; i += 7) {
      decoded.push(...reader.push(combined.subarray(i, Math.min(combined.length, i + 7))));
    }

    expect(decoded).toHaveLength(2);
    expect(decoded[0].flags).toBe(STV1_FLAG_CONFIG);
    expect(decoded[0].width).toBe(960);
    expect(decoded[0].seq).toBe(1);
    expect(decoded[1].flags).toBe(STV1_FLAG_KEYFRAME);
    expect(decoded[1].width).toBe(1080);
    expect(decoded[1].tier).toBe(2);
    expect(decoded[1].seq).toBe(2);
    expect(decoded[1].payload.equals(Buffer.from([0, 0, 0, 4, 0x65, 0x88, 0x84, 0x21]))).toBe(true);
  });

  it('converts H.264 Annex-B byte streams (ffmpeg libx264) into AVCC + ISO avcC records', () => {
    const start4 = Buffer.from([0, 0, 0, 1]);
    const sps = Buffer.from([0x67, 0x4d, 0x40, 0x1f, 0x96, 0x54]);
    const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
    const idr = Buffer.from([0x65, 0x88, 0x84, 0x01, 0x02]);
    const pSlice = Buffer.from([0x41, 0x9a, 0x22, 0x33]);

    const stream = Buffer.concat([start4, sps, start4, pps, start4, idr, start4, pSlice]);
    const conv = new AnnexBToAvccConverter();
    const units = [...conv.push(stream), ...conv.flush()];

    expect(units).toHaveLength(2);
    expect(units[0].isKeyframe).toBe(true);
    expect(units[0].avcC).toBeDefined();
    // Verify avcC profile/compat/level match SPS[1..3]
    expect(units[0].avcC![0]).toBe(1);
    expect(units[0].avcC![1]).toBe(0x4d);
    expect(units[0].avcC![2]).toBe(0x40);
    expect(units[0].avcC![3]).toBe(0x1f);
    // Verify AVCC 4-byte length prefix
    expect(units[0].avccPayload.readUInt32BE(0)).toBe(idr.length);
    expect(units[1].isKeyframe).toBe(false);
    expect(units[1].avcC).toBeUndefined();
    expect(units[1].avccPayload.readUInt32BE(0)).toBe(pSlice.length);
  });

  it('adapts bitrate & resolution with Google Meet AIMD congestion control and zoom awareness', () => {
    const abr = new AdaptiveBitrateController('auto');
    // Fast-start at Tier 1 (low ~360kbps) for instant first frame
    expect(abr.getCurrentTier().id).toBe('low');

    // Clean network for 5+ intervals ramps up to Tier 2 (balanced)
    let now = 10_000;
    let upgraded = false;
    for (let i = 0; i < 8; i++) {
      now += 1000;
      if (
        abr.evaluate({
          nowMs: now,
          rttMs: 35,
          bufferedBytes: 1024,
          inFlightFrames: 1,
          droppedFramesDelta: 0,
          decodeQueueSize: 0,
          framesDeliveredRecently: true,
        })
      ) {
        upgraded = true;
      }
    }
    expect(upgraded).toBe(true);
    expect(abr.getCurrentTier().id).toBe('balanced');
    expect(abr.getHealth()).toBe('good');

    // Zooming in boosts effective maxDim so small text becomes sharp
    abr.updateViewport(390, 740, 2, 1.0);
    const dimZoom1 = abr.getEffectiveTarget().maxDim;
    abr.updateViewport(390, 740, 2, 2.2);
    const dimZoom2 = abr.getEffectiveTarget().maxDim;
    expect(dimZoom2).toBeGreaterThanOrEqual(dimZoom1);

    // Sudden cellular congestion (RTT delay gradient spike + dropped frames) downgrades immediately!
    now += 2000;
    const downgraded1 = abr.evaluate({
      nowMs: now,
      rttMs: 420,
      bufferedBytes: abr.getMaxBufferedBytes() + 5000,
      inFlightFrames: 7,
      droppedFramesDelta: 3,
      decodeQueueSize: 0,
      framesDeliveredRecently: true,
    });
    expect(downgraded1).toBe(true);
    expect(abr.getCurrentTier().id).toBe('low');
    expect(abr.getHealth()).toBe('poor');

    // Continued severe congestion drops further to Tier 0 (Ultra Saver 240kbps H.264 / 180kbps HEVC)
    now += 2000;
    const downgraded2 = abr.evaluate({
      nowMs: now,
      rttMs: 520,
      bufferedBytes: abr.getMaxBufferedBytes() + 9000,
      inFlightFrames: 12,
      droppedFramesDelta: 2,
      decodeQueueSize: 4,
      framesDeliveredRecently: true,
    });
    expect(downgraded2).toBe(true);
    expect(abr.getCurrentTier().id).toBe('ultra_low');
    expect(abr.getEffectiveTarget().bitrate).toBe(240_000);

    // HEVC applies 25% bitrate savings at equivalent screen-text sharpness
    abr.setCodec('hevc');
    expect(abr.getEffectiveTarget().bitrate).toBe(180_000);

    // Data Saver preference snaps to Tier 1 and caps at Tier 1 even when network recovers
    abr.setPreference('saver');
    expect(abr.getCurrentTier().id).toBe('low');
    expect(abr.getMaxAllowedTier()).toBe(1);
  });

  it('honors explicit manual quality modes (saver / balanced / crisp) without viewport clamping or silent ABR downgrades', () => {
    // Even on a small iPhone SE viewport (375x667 dpr=2) at 1x zoom or dpr=1 emulator, manual presets deliver full tier specs
    const abr = new AdaptiveBitrateController('auto', 'hevc');
    abr.updateViewport(375, 667, 2, 1.0);

    expect(abr.setPreference('saver')).toBe(true);
    const saver = abr.getEffectiveTarget();
    expect(saver.tier.id).toBe('low');
    expect(saver.maxDim).toBe(854);
    expect(saver.fps).toBe(12);
    expect(saver.bitrate).toBe(375_000);

    expect(abr.setPreference('balanced')).toBe(true);
    const balanced = abr.getEffectiveTarget();
    expect(balanced.tier.id).toBe('balanced');
    expect(balanced.maxDim).toBe(1440);
    expect(balanced.fps).toBe(18);
    expect(balanced.bitrate).toBe(1_350_000);

    expect(abr.setPreference('crisp')).toBe(true);
    const crisp = abr.getEffectiveTarget();
    expect(crisp.tier.id).toBe('crisp');
    expect(crisp.maxDim).toBe(1920);
    expect(crisp.fps).toBe(24);
    expect(crisp.bitrate).toBe(3_375_000);

    // Strictly increasing resolution and bitrate across every manual tier
    expect(balanced.maxDim).toBeGreaterThan(saver.maxDim);
    expect(crisp.maxDim).toBeGreaterThan(balanced.maxDim);
    expect(balanced.bitrate).toBeGreaterThan(saver.bitrate);
    expect(crisp.bitrate).toBeGreaterThan(balanced.bitrate);

    // Manual 'crisp' must NEVER be silently downgraded by transient congestion spikes (health still updates)
    const downgraded = abr.evaluate({
      nowMs: 50_000,
      rttMs: 450,
      bufferedBytes: abr.getMaxBufferedBytes() + 50_000,
      inFlightFrames: 18,
      droppedFramesDelta: 4,
      decodeQueueSize: 3,
      framesDeliveredRecently: true,
    });
    expect(downgraded).toBe(false);
    expect(abr.getCurrentTier().id).toBe('crisp');
    expect(abr.getEffectiveTarget().maxDim).toBe(1920);
    expect(abr.getHealth()).toBe('poor');

    // Direct constructor initialization with 'crisp' starts immediately at Crisp HD (not Balanced)
    const directCrisp = new AdaptiveBitrateController('crisp', 'h264');
    expect(directCrisp.getCurrentTier().id).toBe('crisp');
    expect(directCrisp.getEffectiveTarget().maxDim).toBe(1920);
    expect(directCrisp.getEffectiveTarget().bitrate).toBe(4_500_000);

    // High-FPS Crisp HD (24 fps) allows normal in-flight frames (e.g. 8) without false congestion
    const autoHighFps = new AdaptiveBitrateController('auto', 'hevc');
    autoHighFps.setPreference('crisp');
    autoHighFps.setPreference('auto'); // stays at tier 3 in auto
    const falseCongestion = autoHighFps.evaluate({
      nowMs: 60_000,
      rttMs: 25,
      bufferedBytes: 32_000,
      inFlightFrames: 8,
      droppedFramesDelta: 0,
      decodeQueueSize: 0,
      framesDeliveredRecently: true,
    });
    expect(falseCongestion).toBe(false);
    expect(autoHighFps.getHealth()).toBe('good');
  });

  it('streams authenticated H.264 packets over /ws/stream, handles target/quality/pause/PLI, and severs on Quit (C3)', async () => {
    const homeDir = await makeTempDir('steward-stream-e2e-');

    let emitPacket!: (pkt: Stv1Packet) => void;
    const backendEvents: Array<{ type: string; arg?: unknown }> = [];

    const mockFactory = (initialCfg: CaptureBackendConfig): CaptureBackend => {
      backendEvents.push({ type: 'start', arg: initialCfg });
      return {
        kind: 'custom',
        onPacket: (cb) => {
          emitPacket = cb;
        },
        onStatus: () => undefined,
        onError: () => undefined,
        reconfigure: (patch) => backendEvents.push({ type: 'reconfigure', arg: patch }),
        requestKeyframe: () => backendEvents.push({ type: 'keyframe' }),
        setTarget: (windowId) => backendEvents.push({ type: 'target', arg: windowId }),
        setPaused: (paused) => backendEvents.push({ type: 'paused', arg: paused }),
        stop: () => backendEvents.push({ type: 'stop' }),
      };
    };

    const host = await createStewardHost({
      homeDir,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
      streamBackendFactory: mockFactory,
    });
    runtimes.push(host);
    const { port } = await host.listen();

    // Unauthenticated /ws/stream connection must be rejected
    await expect(
      new Promise<void>((resolve, reject) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${port}/ws/stream`);
        badWs.on('open', () => reject(new Error('Should not open without auth')));
        badWs.on('unexpected-response', (_req, res) => {
          expect(res.statusCode).toBe(401);
          resolve();
        });
        badWs.on('error', () => resolve());
      }),
    ).resolves.toBeUndefined();

    // Pair device to obtain session token
    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '1234' });
    expect(pairRes.status).toBe(200);
    const token = pairRes.body.token as string;

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/stream?token=${encodeURIComponent(token)}`);
    const receivedJson: Array<Record<string, unknown>> = [];
    const receivedBin: Buffer[] = [];

    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'hello',
            codecs: ['h264', 'jpeg'],
            windowId: 'mac-42',
            viewportW: 390,
            viewportH: 844,
            dpr: 3,
            zoom: 1,
            quality: 'auto',
          }),
        );
      });
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          receivedBin.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        } else {
          const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
          receivedJson.push(parsed);
          if (parsed.type === 'ready') resolve();
        }
      });
      ws.on('error', reject);
    });

    expect(host.screenStream.getActiveViewerCount()).toBe(1);
    expect(receivedJson[0].format).toBe('h264');
    expect(backendEvents[0]).toMatchObject({ type: 'start', arg: { format: 'h264', windowId: 'mac-42' } });

    // Emit avcC config + IDR keyframe from mock backend and verify client receives exact STV1 binary frames
    const cfgPayload = Buffer.from([1, 0x4d, 0, 0x1f, 0xff, 0xe1, 0, 4, 0x67, 0x4d, 0, 0x1f, 1, 0, 2, 0x68, 0xee]);
    const keyPayload = Buffer.from([0, 0, 0, 3, 0x65, 0x88, 0x84]);
    const cfgRaw = encodeStv1Packet({
      flags: STV1_FLAG_CONFIG,
      tier: 1,
      width: 854,
      height: 480,
      fps: 12,
      seq: 1,
      tsMs: 10,
      payload: cfgPayload,
    });
    const keyRaw = encodeStv1Packet({
      flags: STV1_FLAG_KEYFRAME,
      tier: 1,
      width: 854,
      height: 480,
      fps: 12,
      seq: 2,
      tsMs: 10,
      payload: keyPayload,
    });
    emitPacket({
      flags: STV1_FLAG_CONFIG,
      tier: 1,
      width: 854,
      height: 480,
      fps: 12,
      seq: 1,
      tsMs: 10,
      payload: cfgPayload,
      raw: cfgRaw,
    });
    emitPacket({
      flags: STV1_FLAG_KEYFRAME,
      tier: 1,
      width: 854,
      height: 480,
      fps: 12,
      seq: 2,
      tsMs: 10,
      payload: keyPayload,
      raw: keyRaw,
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(receivedBin.length).toBe(2);
    expect(receivedBin[0].readUInt32BE(0)).toBe(STV1_MAGIC);
    expect(receivedBin[0].readUInt8(4)).toBe(STV1_FLAG_CONFIG);
    expect(receivedBin[1].readUInt8(4)).toBe(STV1_FLAG_KEYFRAME);
    expect(receivedBin[1].subarray(STV1_HEADER_BYTES).equals(keyPayload)).toBe(true);

    // Control messages: switch target, switch quality through saver -> balanced -> crisp, pause, resume, PLI
    ws.send(JSON.stringify({ type: 'target', windowId: null }));
    ws.send(JSON.stringify({ type: 'quality', quality: 'saver' }));
    ws.send(JSON.stringify({ type: 'quality', quality: 'balanced' }));
    ws.send(JSON.stringify({ type: 'quality', quality: 'crisp' }));
    ws.send(JSON.stringify({ type: 'pause' }));
    ws.send(JSON.stringify({ type: 'resume' }));
    ws.send(JSON.stringify({ type: 'pli' }));
    await new Promise((r) => setTimeout(r, 100));

    expect(backendEvents.some((e) => e.type === 'target' && e.arg === undefined)).toBe(true);
    expect(backendEvents.some((e) => e.type === 'paused' && e.arg === true)).toBe(true);
    expect(backendEvents.some((e) => e.type === 'paused' && e.arg === false)).toBe(true);
    expect(backendEvents.some((e) => e.type === 'keyframe')).toBe(true);

    // Verify quality switches propagate distinct, increasing reconfigure params to the capture backend
    const reconfigs = backendEvents
      .filter((e) => e.type === 'reconfigure')
      .map((e) => e.arg as Partial<CaptureBackendConfig>);
    expect(reconfigs.some((r) => r.tier === 1 && r.maxDim === 854 && r.bitrate === 500_000)).toBe(true);
    expect(reconfigs.some((r) => r.tier === 2 && r.maxDim === 1440 && r.bitrate === 1_800_000)).toBe(true);
    expect(reconfigs.some((r) => r.tier === 3 && r.maxDim === 1920 && r.bitrate === 4_500_000)).toBe(true);

    // Verify immediate stats replies reflect each selected quality tier and targetBitrateKbps
    const statsMsgs = receivedJson.filter((m) => m.type === 'stats');
    expect(statsMsgs.some((m) => m.tier === 'low' && m.maxDim === 854 && m.targetBitrateKbps === 500)).toBe(true);
    expect(statsMsgs.some((m) => m.tier === 'balanced' && m.maxDim === 1440 && m.targetBitrateKbps === 1800)).toBe(true);
    expect(statsMsgs.some((m) => m.tier === 'crisp' && m.maxDim === 1920 && m.targetBitrateKbps === 4500)).toBe(true);

    // C3: Closing host immediately closes active stream sockets & stops native capture backend
    const closedPromise = new Promise<void>((resolve) => ws.once('close', () => resolve()));
    await host.close();
    await closedPromise;
    expect(host.screenStream.getActiveViewerCount()).toBe(0);
    expect(backendEvents.some((e) => e.type === 'stop')).toBe(true);
  });
});
