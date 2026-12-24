import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { WebrtcConfigSchema, type WebrtcConfig } from '@steward/shared';
import type { RTCIceCandidateInit } from 'werift';
import type { WebSocket } from 'ws';
import type { StewardPaths } from './config.js';
import { WebrtcStreamPeer, type WebrtcRouteKind } from './webrtc-peer.js';

// === STV1 Binary Wire Protocol (24-byte big-endian header) ===
export const STV1_MAGIC = 0x53545631; // "STV1"
export const STV1_HEADER_BYTES = 24;
export const STV1_FLAG_KEYFRAME = 0x01;
export const STV1_FLAG_CONFIG = 0x02;
export const STV1_FLAG_JPEG = 0x04;
export const STV1_FLAG_HEVC = 0x08;

export interface Stv1Packet {
  flags: number;
  tier: number;
  width: number;
  height: number;
  fps: number;
  seq: number;
  tsMs: number;
  payload: Buffer;
  raw: Buffer;
}

export function encodeStv1Packet(params: {
  flags: number;
  tier: number;
  width: number;
  height: number;
  fps: number;
  seq: number;
  tsMs: number;
  payload: Buffer;
}): Buffer {
  const buf = Buffer.allocUnsafe(STV1_HEADER_BYTES + params.payload.length);
  buf.writeUInt32BE(STV1_MAGIC, 0);
  buf.writeUInt8(params.flags & 0xff, 4);
  buf.writeUInt8(params.tier & 0xff, 5);
  buf.writeUInt16BE(Math.max(0, Math.min(65535, params.width)), 6);
  buf.writeUInt16BE(Math.max(0, Math.min(65535, params.height)), 8);
  buf.writeUInt16BE(Math.max(0, Math.min(65535, params.fps)), 10);
  buf.writeUInt32BE(params.seq >>> 0, 12);
  buf.writeUInt32BE(params.tsMs >>> 0, 16);
  buf.writeUInt32BE(params.payload.length >>> 0, 20);
  params.payload.copy(buf, STV1_HEADER_BYTES);
  return buf;
}

export class Stv1FrameReader {
  private pending: Buffer = Buffer.alloc(0);

  public push(chunk: Buffer): Stv1Packet[] {
    let buf = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk;
    const packets: Stv1Packet[] = [];
    let offset = 0;

    while (buf.length - offset >= STV1_HEADER_BYTES) {
      const magic = buf.readUInt32BE(offset);
      if (magic !== STV1_MAGIC) {
        // Resync to next STV1 magic if stdout had any stray bytes
        const nextIdx = buf.indexOf(Buffer.from([0x53, 0x54, 0x56, 0x31]), offset + 1);
        if (nextIdx === -1) {
          offset = Math.max(offset, buf.length - 3);
          break;
        }
        offset = nextIdx;
        if (buf.length - offset < STV1_HEADER_BYTES) break;
      }

      const payloadLen = buf.readUInt32BE(offset + 20);
      if (payloadLen > 16 * 1024 * 1024) {
        // Corrupt header guard
        offset += 4;
        continue;
      }
      const totalLen = STV1_HEADER_BYTES + payloadLen;
      if (buf.length - offset < totalLen) {
        break;
      }

      const raw = Buffer.from(buf.subarray(offset, offset + totalLen));
      packets.push({
        flags: raw.readUInt8(4),
        tier: raw.readUInt8(5),
        width: raw.readUInt16BE(6),
        height: raw.readUInt16BE(8),
        fps: raw.readUInt16BE(10),
        seq: raw.readUInt32BE(12),
        tsMs: raw.readUInt32BE(16),
        payload: raw.subarray(STV1_HEADER_BYTES),
        raw,
      });
      offset += totalLen;
    }

    this.pending = offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0);
    return packets;
  }
}

// === Annex-B -> AVCC + avcC Converter (for Linux ffmpeg / libx264 fallback) ===

export function buildAvcCRecord(sps: Buffer, pps: Buffer): Buffer | null {
  if (sps.length < 4 || pps.length < 1) return null;
  const out = Buffer.allocUnsafe(11 + sps.length + pps.length);
  let o = 0;
  out[o++] = 1; // configurationVersion
  out[o++] = sps[1]; // AVCProfileIndication
  out[o++] = sps[2]; // profile_compatibility
  out[o++] = sps[3]; // AVCLevelIndication
  out[o++] = 0xff; // 4-byte NALU length prefix
  out[o++] = 0xe1; // 1 SPS
  out.writeUInt16BE(sps.length, o);
  o += 2;
  sps.copy(out, o);
  o += sps.length;
  out[o++] = 1; // 1 PPS
  out.writeUInt16BE(pps.length, o);
  o += 2;
  pps.copy(out, o);
  return out;
}

export interface ConvertedAccessUnit {
  isKeyframe: boolean;
  avcC?: Buffer;
  avccPayload: Buffer;
}

/**
 * Splits an H.264 Annex-B byte stream (from ffmpeg libx264) into WebCodecs-ready
 * AVCC length-prefixed access units plus ISO/IEC 14496-15 avcC codec records.
 */
export class AnnexBToAvccConverter {
  private pending: Buffer = Buffer.alloc(0);
  private sps: Buffer | null = null;
  private pps: Buffer | null = null;
  private currentAuNalus: Buffer[] = [];
  private currentAuHasSlice = false;
  private currentAuIsKeyframe = false;

  public push(chunk: Buffer): ConvertedAccessUnit[] {
    const buf = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk;
    const starts: Array<{ offset: number; len: number }> = [];

    for (let i = 0; i < buf.length - 3; i++) {
      if (buf[i] === 0 && buf[i + 1] === 0) {
        if (buf[i + 2] === 1) {
          starts.push({ offset: i, len: 3 });
          i += 2;
        } else if (i + 3 < buf.length && buf[i + 2] === 0 && buf[i + 3] === 1) {
          starts.push({ offset: i, len: 4 });
          i += 3;
        }
      }
    }

    if (starts.length === 0) {
      this.pending = buf.length > 2 * 1024 * 1024 ? Buffer.alloc(0) : buf;
      return [];
    }

    const units: ConvertedAccessUnit[] = [];
    for (let s = 0; s < starts.length - 1; s++) {
      const naluStart = starts[s].offset + starts[s].len;
      const naluEnd = starts[s + 1].offset;
      if (naluEnd > naluStart) {
        const nalu = buf.subarray(naluStart, naluEnd);
        const emitted = this.consumeNalu(nalu);
        if (emitted) units.push(emitted);
      }
    }

    this.pending = Buffer.from(buf.subarray(starts[starts.length - 1].offset));
    return units;
  }

  public flush(): ConvertedAccessUnit[] {
    const out: ConvertedAccessUnit[] = [];
    if (this.pending.length > 4) {
      let startLen = 0;
      if (this.pending[0] === 0 && this.pending[1] === 0 && this.pending[2] === 1) startLen = 3;
      else if (this.pending[0] === 0 && this.pending[1] === 0 && this.pending[2] === 0 && this.pending[3] === 1) startLen = 4;
      if (startLen > 0) {
        const nalu = this.pending.subarray(startLen);
        this.pending = Buffer.alloc(0);
        const prev = this.consumeNalu(nalu);
        if (prev) out.push(prev);
      }
    }
    const last = this.emitCurrentAu();
    if (last) out.push(last);
    return out;
  }

  private consumeNalu(nalu: Buffer): ConvertedAccessUnit | null {
    if (nalu.length === 0) return null;
    const naluType = nalu[0] & 0x1f;
    let emitted: ConvertedAccessUnit | null = null;

    // A new AUD (9), SPS (7), PPS (8), SEI (6), or new VCL slice (1/5) after an existing slice starts a new access unit
    if (this.currentAuHasSlice && (naluType === 9 || naluType === 7 || naluType === 8 || naluType === 6 || naluType === 5 || naluType === 1)) {
      emitted = this.emitCurrentAu();
    }

    if (naluType === 7) {
      this.sps = Buffer.from(nalu);
    } else if (naluType === 8) {
      this.pps = Buffer.from(nalu);
    } else if (naluType === 5) {
      this.currentAuNalus.push(Buffer.from(nalu));
      this.currentAuHasSlice = true;
      this.currentAuIsKeyframe = true;
    } else if (naluType === 1) {
      this.currentAuNalus.push(Buffer.from(nalu));
      this.currentAuHasSlice = true;
    }
    return emitted;
  }

  private emitCurrentAu(): ConvertedAccessUnit | null {
    if (!this.currentAuHasSlice || this.currentAuNalus.length === 0) {
      this.currentAuNalus = [];
      this.currentAuHasSlice = false;
      this.currentAuIsKeyframe = false;
      return null;
    }
    const parts: Buffer[] = [];
    for (const n of this.currentAuNalus) {
      const lenBuf = Buffer.allocUnsafe(4);
      lenBuf.writeUInt32BE(n.length, 0);
      parts.push(lenBuf, n);
    }
    const isKeyframe = this.currentAuIsKeyframe;
    const avcC = isKeyframe && this.sps && this.pps ? buildAvcCRecord(this.sps, this.pps) ?? undefined : undefined;
    this.currentAuNalus = [];
    this.currentAuHasSlice = false;
    this.currentAuIsKeyframe = false;
    return {
      isKeyframe,
      avcC,
      avccPayload: Buffer.concat(parts),
    };
  }
}

// === Google Meet-Style Adaptive Bitrate & Congestion Control (ABR / GCC) ===

export type QualityPreference = 'auto' | 'saver' | 'balanced' | 'crisp';

export interface StreamTierSpec {
  index: number;
  id: 'ultra_low' | 'low' | 'balanced' | 'crisp';
  label: string;
  maxDim: number;
  fps: number;
  bitrate: number;
  jpegQuality: number;
}

export const STREAM_TIERS: readonly StreamTierSpec[] = [
  { index: 0, id: 'ultra_low', label: 'Ultra Saver', maxDim: 854, fps: 12, bitrate: 450_000, jpegQuality: 0.54 },
  { index: 1, id: 'low', label: 'Data Saver', maxDim: 1024, fps: 15, bitrate: 800_000, jpegQuality: 0.62 },
  { index: 2, id: 'balanced', label: 'Balanced', maxDim: 1440, fps: 20, bitrate: 2_200_000, jpegQuality: 0.76 },
  { index: 3, id: 'crisp', label: 'Crisp HD', maxDim: 1920, fps: 24, bitrate: 4_500_000, jpegQuality: 0.86 },
];

export interface AbrTelemetrySample {
  nowMs: number;
  rttMs?: number;
  bufferedBytes: number;
  inFlightFrames: number;
  droppedFramesDelta: number;
  decodeQueueSize: number;
  framesDeliveredRecently: boolean;
  delivery?: 'webrtc' | 'ws';
  pliDelta?: number;
}

export interface EffectiveStreamTarget {
  tier: StreamTierSpec;
  maxDim: number;
  fps: number;
  bitrate: number;
  jpegQuality: number;
  health: 'good' | 'fair' | 'poor';
}

export class AdaptiveBitrateController {
  private tierIndex: number;
  private preference: QualityPreference = 'auto';
  private codec: 'hevc' | 'h264' | 'jpeg' = 'h264';
  private viewportW = 390;
  private viewportH = 740;
  private dpr = 2;
  private zoom = 1;
  private baselineRttMs: number | null = null;
  private latestRttMs = 40;
  private lastDowngradeAtMs = 0;
  private lastUpgradeAtMs = 0;
  private cleanIntervals = 0;
  private health: 'good' | 'fair' | 'poor' = 'good';

  constructor(initialPreference: QualityPreference = 'auto', codec: 'hevc' | 'h264' | 'jpeg' = 'h264') {
    this.preference = initialPreference;
    this.codec = codec;
    if (initialPreference === 'crisp') {
      this.tierIndex = 3;
    } else if (initialPreference === 'saver') {
      this.tierIndex = 1;
    } else {
      this.tierIndex = 2;
    }
  }

  public setCodec(codec: 'hevc' | 'h264' | 'jpeg'): void {
    this.codec = codec;
  }

  public getPreference(): QualityPreference {
    return this.preference;
  }

  public setPreference(pref: QualityPreference): boolean {
    const prevPref = this.preference;
    const prevTarget = this.getEffectiveTarget();
    this.preference = pref;
    const cap = this.getMaxAllowedTier();
    if (pref === 'saver') {
      this.tierIndex = 1;
    } else if (pref === 'balanced') {
      this.tierIndex = 2;
    } else if (pref === 'crisp') {
      this.tierIndex = 3;
    } else {
      this.tierIndex = Math.min(this.tierIndex, cap);
    }
    this.cleanIntervals = 0;
    const nextTarget = this.getEffectiveTarget();
    return (
      prevPref !== pref ||
      prevTarget.tier.index !== nextTarget.tier.index ||
      prevTarget.maxDim !== nextTarget.maxDim ||
      prevTarget.bitrate !== nextTarget.bitrate ||
      prevTarget.fps !== nextTarget.fps
    );
  }

  public updateViewport(viewportW: number, viewportH: number, dpr: number, zoom: number): boolean {
    const prevDim = this.getEffectiveTarget().maxDim;
    this.viewportW = Math.max(240, Math.min(1200, Math.round(viewportW || 390)));
    this.viewportH = Math.max(320, Math.min(2000, Math.round(viewportH || 740)));
    this.dpr = Math.max(1, Math.min(3, dpr || 2));
    this.zoom = Math.max(1, Math.min(4, zoom || 1));
    const nextDim = this.getEffectiveTarget().maxDim;
    return Math.abs(nextDim - prevDim) >= 96;
  }

  public getMaxAllowedTier(): number {
    if (this.preference === 'saver') return 1;
    if (this.preference === 'balanced') return 2;
    return 3;
  }

  public getMaxBufferedBytes(): number {
    const bitrate = this.getEffectiveTarget().bitrate;
    // Allow enough headroom for a crisp screen-content IDR keyframe burst (~192 KB floor or ~750ms of bitrate)
    // so sharp keyframes never trigger false bufferbloat frame-shedding.
    return Math.max(196_608, Math.round((bitrate / 8) * 0.75));
  }

  public getMaxInFlightFrames(): number {
    const fps = this.getCurrentTier().fps;
    // Allow enough outstanding frames to cover a full round trip on slow tunnels.
    const bdpSeconds = Math.max(0.8, (this.latestRttMs + 200) / 1000);
    return Math.max(16, Math.ceil(fps * bdpSeconds * 1.5));
  }

  public getEffectiveTarget(): EffectiveStreamTarget {
    const tier = STREAM_TIERS[this.tierIndex];
    let maxDim = tier.maxDim;
    if (this.preference === 'auto' && this.zoom >= 1.35 && maxDim < 1920) {
      maxDim = Math.min(1920, Math.round((maxDim * Math.min(1.35, 0.85 + this.zoom * 0.22)) / 64) * 64);
    }
    // HEVC achieves equivalent screen-text sharpness at ~25% lower bitrate than H.264
    const bitrate = this.codec === 'hevc' ? Math.round(tier.bitrate * 0.75) : tier.bitrate;

    return {
      tier,
      maxDim,
      fps: tier.fps,
      bitrate,
      jpegQuality: tier.jpegQuality,
      health: this.health,
    };
  }

  public getCurrentTier(): StreamTierSpec {
    return STREAM_TIERS[this.tierIndex];
  }

  public getRttMs(): number {
    return this.latestRttMs;
  }

  public resetPathMetrics(): void {
    this.baselineRttMs = null;
    this.latestRttMs = 40;
    this.cleanIntervals = 0;
    this.health = 'good';
  }

  public getHealth(): 'good' | 'fair' | 'poor' {
    return this.health;
  }

  /**
   * Evaluates congestion signals (RTT delay gradient, TCP send buffer, unacked frames, drops, decode queue).
   * Returns true if target tier changed and encoder should be reconfigured.
   */
  public evaluate(sample: AbrTelemetrySample): boolean {
    if (typeof sample.rttMs === 'number' && Number.isFinite(sample.rttMs) && sample.rttMs > 0) {
      this.latestRttMs = Math.round(sample.rttMs);
      if (this.baselineRttMs === null) {
        this.baselineRttMs = sample.rttMs;
      } else if (sample.rttMs < this.baselineRttMs) {
        this.baselineRttMs = sample.rttMs;
      } else {
        // Slowly drift baseline upward in case route genuinely changed
        this.baselineRttMs = this.baselineRttMs * 0.992 + sample.rttMs * 0.008;
      }
    }

    const queueDelayMs = this.baselineRttMs !== null ? Math.max(0, this.latestRttMs - this.baselineRttMs) : 0;
    const isWebrtc = sample.delivery === 'webrtc';
    const pliDelta = sample.pliDelta ?? 0;
    const maxBuf = this.getMaxBufferedBytes();
    const severeInFlight = this.getMaxInFlightFrames();
    const mildInFlight = Math.max(10, Math.ceil(severeInFlight * 0.72));

    const severeCongestion = isWebrtc
      ? pliDelta >= 3 || (queueDelayMs > 220 && pliDelta >= 1)
      : sample.droppedFramesDelta >= 2 ||
        sample.bufferedBytes > maxBuf ||
        sample.inFlightFrames >= severeInFlight ||
        sample.decodeQueueSize >= 4 ||
        queueDelayMs > 220;

    const mildCongestion = isWebrtc
      ? pliDelta >= 1 || queueDelayMs > 180
      : sample.droppedFramesDelta >= 1 ||
        sample.bufferedBytes > maxBuf * 0.75 ||
        sample.inFlightFrames >= mildInFlight ||
        sample.decodeQueueSize >= 3 ||
        queueDelayMs > 120;

    if (severeCongestion) {
      this.health = 'poor';
      this.cleanIntervals = 0;
      // Never override an explicit manual quality selection (saver / balanced / crisp).
      if (this.preference !== 'auto') {
        return false;
      }
      if (this.tierIndex > 0 && sample.nowMs - this.lastDowngradeAtMs >= 1500) {
        this.tierIndex -= 1;
        this.lastDowngradeAtMs = sample.nowMs;
        return true;
      }
      return false;
    }

    if (mildCongestion) {
      this.health = 'fair';
      this.cleanIntervals = 0;
      return false;
    }

    this.health = 'good';

    // Manual quality modes stay locked to the chosen tier.
    if (this.preference !== 'auto') {
      return false;
    }

    if (!sample.framesDeliveredRecently) {
      return false;
    }

    this.cleanIntervals += 1;
    const maxAllowed = this.getMaxAllowedTier();
    if (
      this.tierIndex < maxAllowed &&
      this.cleanIntervals >= 3 &&
      sample.nowMs - this.lastUpgradeAtMs >= 3000 &&
      sample.nowMs - this.lastDowngradeAtMs >= 4000
    ) {
      this.tierIndex += 1;
      this.cleanIntervals = 0;
      this.lastUpgradeAtMs = sample.nowMs;
      return true;
    }

    return false;
  }
}

// === Capture Backend Abstraction ===

export interface CaptureBackendConfig {
  format: 'hevc' | 'h264' | 'jpeg';
  h264Profile?: 'main' | 'baseline';
  windowId?: string;
  maxDim: number;
  fps: number;
  bitrate: number;
  tier: number;
  jpegQuality: number;
}

export interface CaptureBackend {
  readonly kind: 'native-sck' | 'ffmpeg-linux' | 'ffmpeg-macos' | 'custom';
  onPacket: (cb: (pkt: Stv1Packet) => void) => void;
  onStatus: (cb: (info: Record<string, unknown>) => void) => void;
  onError: (cb: (err: string) => void) => void;
  reconfigure: (patch: Partial<CaptureBackendConfig>) => void;
  requestKeyframe: () => void;
  setTarget: (windowId?: string) => void;
  setPaused: (paused: boolean) => void;
  stop: () => void;
}

export type CaptureBackendFactory = (config: CaptureBackendConfig) => CaptureBackend;

export function resolveNativeStreamBinary(paths: StewardPaths): string | null {
  if (process.platform !== 'darwin') return null;
  const candidates: string[] = [];
  if (process.env.STEWARD_STREAM_BIN) {
    candidates.push(process.env.STEWARD_STREAM_BIN);
  }
  if (process.env.STEWARD_HELPER_BIN) {
    candidates.push(path.join(path.dirname(process.env.STEWARD_HELPER_BIN), 'steward-stream'));
  }
  candidates.push(path.join(paths.repoRoot, 'native', 'macos', 'bin', 'steward-stream'));
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // try next
    }
  }
  return null;
}

function createMacNativeBackend(binPath: string, initial: CaptureBackendConfig): CaptureBackend {
  const args = [
    '--format',
    initial.format,
    '--max-dim',
    String(initial.maxDim),
    '--fps',
    String(initial.fps),
    '--bitrate',
    String(initial.bitrate),
    '--tier',
    String(initial.tier),
    '--jpeg-quality',
    String(initial.jpegQuality),
  ];
  if (initial.h264Profile) {
    args.push('--h264-profile', initial.h264Profile);
  }
  if (initial.windowId) {
    args.push('--window-id', initial.windowId);
  }

  const proc: ChildProcess = spawn(binPath, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const reader = new Stv1FrameReader();
  const packetListeners: Array<(pkt: Stv1Packet) => void> = [];
  const statusListeners: Array<(info: Record<string, unknown>) => void> = [];
  const errorListeners: Array<(err: string) => void> = [];
  let stopped = false;

  const sendCmd = (obj: Record<string, unknown>) => {
    if (stopped || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) return;
    try {
      proc.stdin.write(JSON.stringify(obj) + '\n');
    } catch {
      // ignore
    }
  };

  proc.stdout?.on('data', (chunk: Buffer) => {
    const packets = reader.push(chunk);
    for (const pkt of packets) {
      for (const cb of packetListeners) cb(pkt);
    }
  });

  let stderrBuf = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf += chunk.toString('utf8');
    const lines = stderrBuf.split('\n');
    stderrBuf = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed.event === 'error') {
          const msg = String(parsed.message ?? 'Screen capture failed');
          for (const cb of errorListeners) cb(msg);
        } else {
          for (const cb of statusListeners) cb(parsed);
        }
      } catch {
        // non-JSON stderr line
      }
    }
  });

  proc.on('error', (err) => {
    if (!stopped) {
      for (const cb of errorListeners) cb(err.message);
    }
  });

  proc.on('exit', (code) => {
    if (!stopped && code && code !== 0) {
      for (const cb of errorListeners) cb(`Native screen streamer exited (code ${code}). Check Screen Recording permission.`);
    }
  });

  return {
    kind: 'native-sck',
    onPacket: (cb) => packetListeners.push(cb),
    onStatus: (cb) => statusListeners.push(cb),
    onError: (cb) => errorListeners.push(cb),
    reconfigure: (patch) => sendCmd({ cmd: 'reconfigure', ...patch }),
    requestKeyframe: () => sendCmd({ cmd: 'keyframe' }),
    setTarget: (windowId) => sendCmd({ cmd: 'target', windowId: windowId ?? null }),
    setPaused: (paused) => sendCmd({ cmd: paused ? 'pause' : 'resume' }),
    stop: () => {
      if (stopped) return;
      stopped = true;
      try {
        proc.stdin?.write('{"cmd":"stop"}\n');
        proc.stdin?.end();
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!proc.killed) {
          try {
            proc.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
      }, 200);
    },
  };
}

function createFfmpegBackend(initial: CaptureBackendConfig): CaptureBackend {
  const isMac = process.platform === 'darwin';
  let current: CaptureBackendConfig = { ...initial };
  let proc: ChildProcess | null = null;
  let paused = false;
  let stopped = false;
  let seq = 0;
  const startedAt = Date.now();
  const packetListeners: Array<(pkt: Stv1Packet) => void> = [];
  const statusListeners: Array<(info: Record<string, unknown>) => void> = [];
  const errorListeners: Array<(err: string) => void> = [];

  const killProc = () => {
    if (!proc) return;
    const p = proc;
    proc = null;
    try {
      p.kill('SIGTERM');
    } catch {
      // ignore
    }
  };

  const startProc = () => {
    if (stopped || paused) return;
    killProc();

    const fps = Math.max(1, Math.min(30, current.fps));
    const maxDim = Math.max(320, Math.min(2048, current.maxDim));
    const kbps = Math.max(100, Math.round(current.bitrate / 1000));
    const scaleFilter = `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2`;

    const inputArgs = isMac
      ? ['-f', 'avfoundation', '-framerate', String(fps), '-capture_cursor', '1', '-i', '1:none']
      : ['-f', 'x11grab', '-framerate', String(fps), '-i', process.env.DISPLAY || ':0'];

    const isJpeg = current.format === 'jpeg';
    const outputArgs = isJpeg
      ? [
          '-vf',
          scaleFilter,
          '-q:v',
          String(Math.max(4, Math.min(28, Math.round(30 - current.jpegQuality * 26)))),
          '-f',
          'mjpeg',
          'pipe:1',
        ]
      : [
          '-vf',
          scaleFilter,
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-tune',
          'zerolatency',
          '-profile:v',
          'main',
          '-bf',
          '0',
          '-g',
          String(Math.max(60, fps * 8)),
          '-b:v',
          `${kbps}k`,
          '-maxrate',
          `${Math.round(kbps * 1.35)}k`,
          '-bufsize',
          `${Math.round(kbps * 0.8)}k`,
          '-pix_fmt',
          'yuv420p',
          '-f',
          'h264',
          'pipe:1',
        ];

    const child = spawn('ffmpeg', ['-loglevel', 'error', ...inputArgs, ...outputArgs], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc = child;

    for (const cb of statusListeners) {
      cb({
        event: 'started',
        format: current.format,
        target: isMac ? 'avfoundation' : 'x11grab',
        fps,
        bitrate: current.bitrate,
      });
    }

    if (isJpeg) {
      let jpegBuf: Buffer = Buffer.alloc(0);
      const SOI = Buffer.from([0xff, 0xd8]);
      const EOI = Buffer.from([0xff, 0xd9]);
      child.stdout?.on('data', (chunk: Buffer) => {
        if (proc !== child || paused) return;
        jpegBuf = jpegBuf.length > 0 ? Buffer.concat([jpegBuf, chunk]) : chunk;
        while (true) {
          const s = jpegBuf.indexOf(SOI);
          if (s === -1) {
            jpegBuf = Buffer.alloc(0);
            break;
          }
          const e = jpegBuf.indexOf(EOI, s + 2);
          if (e === -1) {
            if (s > 0) jpegBuf = jpegBuf.subarray(s);
            break;
          }
          const frame = Buffer.from(jpegBuf.subarray(s, e + 2));
          jpegBuf = jpegBuf.subarray(e + 2);
          seq += 1;
          const tsMs = (Date.now() - startedAt) >>> 0;
          const raw = encodeStv1Packet({
            flags: STV1_FLAG_KEYFRAME | STV1_FLAG_JPEG,
            tier: current.tier,
            width: maxDim,
            height: Math.round((maxDim * 9) / 16),
            fps,
            seq,
            tsMs,
            payload: frame,
          });
          const pkt: Stv1Packet = {
            flags: STV1_FLAG_KEYFRAME | STV1_FLAG_JPEG,
            tier: current.tier,
            width: maxDim,
            height: Math.round((maxDim * 9) / 16),
            fps,
            seq,
            tsMs,
            payload: frame,
            raw,
          };
          for (const cb of packetListeners) cb(pkt);
        }
      });
    } else {
      const converter = new AnnexBToAvccConverter();
      child.stdout?.on('data', (chunk: Buffer) => {
        if (proc !== child || paused) return;
        const units = converter.push(chunk);
        const tsMs = (Date.now() - startedAt) >>> 0;
        for (const u of units) {
          if (u.avcC) {
            seq += 1;
            const cfgRaw = encodeStv1Packet({
              flags: STV1_FLAG_CONFIG,
              tier: current.tier,
              width: maxDim,
              height: Math.round((maxDim * 9) / 16),
              fps,
              seq,
              tsMs,
              payload: u.avcC,
            });
            for (const cb of packetListeners) {
              cb({
                flags: STV1_FLAG_CONFIG,
                tier: current.tier,
                width: maxDim,
                height: Math.round((maxDim * 9) / 16),
                fps,
                seq,
                tsMs,
                payload: u.avcC,
                raw: cfgRaw,
              });
            }
          }
          seq += 1;
          const flags = u.isKeyframe ? STV1_FLAG_KEYFRAME : 0;
          const raw = encodeStv1Packet({
            flags,
            tier: current.tier,
            width: maxDim,
            height: Math.round((maxDim * 9) / 16),
            fps,
            seq,
            tsMs,
            payload: u.avccPayload,
          });
          for (const cb of packetListeners) {
            cb({
              flags,
              tier: current.tier,
              width: maxDim,
              height: Math.round((maxDim * 9) / 16),
              fps,
              seq,
              tsMs,
              payload: u.avccPayload,
              raw,
            });
          }
        }
      });
    }

    child.stderr?.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf8').trim();
      if (msg && proc === child) {
        for (const cb of errorListeners) cb(msg);
      }
    });

    child.on('error', (err) => {
      if (proc === child && !stopped) {
        for (const cb of errorListeners) cb(`ffmpeg unavailable: ${err.message}`);
      }
    });
  };

  startProc();

  return {
    kind: isMac ? 'ffmpeg-macos' : 'ffmpeg-linux',
    onPacket: (cb) => packetListeners.push(cb),
    onStatus: (cb) => statusListeners.push(cb),
    onError: (cb) => errorListeners.push(cb),
    reconfigure: (patch) => {
      const changed =
        (patch.maxDim !== undefined && patch.maxDim !== current.maxDim) ||
        (patch.fps !== undefined && patch.fps !== current.fps) ||
        (patch.bitrate !== undefined && Math.abs(patch.bitrate - current.bitrate) > 50_000) ||
        (patch.jpegQuality !== undefined && Math.abs(patch.jpegQuality - current.jpegQuality) > 0.03) ||
        (patch.format !== undefined && patch.format !== current.format);
      current = { ...current, ...patch };
      if (changed && !paused && !stopped) {
        startProc();
      }
    },
    requestKeyframe: () => {
      if (!paused && !stopped) {
        startProc();
      }
    },
    setTarget: (windowId) => {
      current.windowId = windowId;
    },
    setPaused: (p) => {
      paused = p;
      if (p) {
        killProc();
      } else {
        startProc();
      }
    },
    stop: () => {
      stopped = true;
      killProc();
    },
  };
}

// === Client Control Messages ===

interface ClientStreamMessage {
  type:
    | 'hello'
    | 'feedback'
    | 'target'
    | 'quality'
    | 'pli'
    | 'pause'
    | 'resume'
    | 'pong'
    | 'webrtc_answer'
    | 'webrtc_ice'
    | 'webrtc_fallback';
  codecs?: string[];
  preferWebrtc?: boolean;
  windowId?: string | null;
  viewportW?: number;
  viewportH?: number;
  dpr?: number;
  zoom?: number;
  quality?: QualityPreference;
  lastSeq?: number;
  decodeQueueSize?: number;
  rttMs?: number;
  t?: number;
  sdp?: string;
  candidate?: RTCIceCandidateInit | null;
  reason?: string;
}

export interface ScreenStreamManagerOptions {
  getWebrtcConfig?: () => WebrtcConfig;
  includeLoopbackCandidate?: boolean;
}

// === ScreenStreamManager ===

export class ScreenStreamManager {
  private readonly paths: StewardPaths;
  private readonly customFactory?: CaptureBackendFactory;
  private readonly getWebrtcConfig?: () => WebrtcConfig;
  private readonly includeLoopbackCandidate: boolean;
  private readonly activeSessions = new Set<{ ws: WebSocket; cleanup: () => void }>();

  constructor(
    paths: StewardPaths,
    customFactory?: CaptureBackendFactory,
    options?: ScreenStreamManagerOptions,
  ) {
    this.paths = paths;
    this.customFactory = customFactory;
    this.getWebrtcConfig = options?.getWebrtcConfig;
    this.includeLoopbackCandidate = options?.includeLoopbackCandidate !== false;
  }

  public getActiveViewerCount(): number {
    return this.activeSessions.size;
  }

  public attach(ws: WebSocket): void {
    // Disable Nagle's algorithm so small H.264 P-frames leave immediately with zero delay
    const rawSock = (ws as unknown as { _socket?: { setNoDelay?: (noDelay?: boolean) => void } })._socket;
    rawSock?.setNoDelay?.(true);

    let backend: CaptureBackend | null = null;
    let webrtcPeer: WebrtcStreamPeer | null = null;
    let webrtcFallbackTimer: NodeJS.Timeout | null = null;
    let delivery: 'webrtc' | 'ws' = 'ws';
    let routeKind: WebrtcRouteKind | 'proxy' = 'proxy';
    let abr = new AdaptiveBitrateController('auto');
    let closed = false;
    let format: 'hevc' | 'h264' | 'jpeg' = 'h264';
    let lastSentSeq = 0;
    let lastAckSeq = 0;
    let droppedFramesWindow = 0;
    let totalDroppedFrames = 0;
    let bytesSentWindow = 0;
    let framesSentWindow = 0;
    let hasDeliveredAnyFrame = false;
    let awaitingRecoveryKeyframe = false;
    let lastKeyframeReqAt = 0;
    let lastConfigPacket: Stv1Packet | null = null;
    let lastKeyframePacket: Stv1Packet | null = null;
    let clientDecodeQueue = 0;
    let pingTimer: NodeJS.Timeout | null = null;
    let abrTimer: NodeJS.Timeout | null = null;
    let paused = false;

    const clearWebrtcTimer = () => {
      if (webrtcFallbackTimer) {
        clearTimeout(webrtcFallbackTimer);
        webrtcFallbackTimer = null;
      }
    };

    const closeWebrtcPeer = () => {
      clearWebrtcTimer();
      if (webrtcPeer) {
        const peer = webrtcPeer;
        webrtcPeer = null;
        void peer.close();
      }
    };

    const sendJson = (obj: Record<string, unknown>) => {
      if (closed || ws.readyState !== ws.OPEN) return;
      try {
        ws.send(JSON.stringify(obj));
      } catch {
        // ignore
      }
    };

    const switchToWebSocketFallback = (reason: string) => {
      closeWebrtcPeer();
      if (closed || delivery === 'ws') return;
      delivery = 'ws';
      routeKind = 'proxy';
      // The tunnel's baseline RTT and frame acknowledgments start on this path.
      abr.resetPathMetrics();
      lastSentSeq = 0;
      lastAckSeq = 0;
      awaitingRecoveryKeyframe = !lastKeyframePacket;
      sendJson({
        type: 'webrtc_state',
        state: 'failed',
        reason,
        delivery: 'ws',
        routeKind: 'proxy',
      });
      if (!paused && ws.readyState === ws.OPEN) {
        if (lastConfigPacket) {
          ws.send(lastConfigPacket.raw, { binary: true });
        }
        if (lastKeyframePacket) {
          bytesSentWindow += lastKeyframePacket.raw.length;
          framesSentWindow += 1;
          hasDeliveredAnyFrame = true;
          ws.send(lastKeyframePacket.raw, { binary: true });
        }
        backend?.requestKeyframe();
      }
    };

    const sessionRecord = {
      ws,
      cleanup: () => {
        if (closed) return;
        closed = true;
        if (pingTimer) clearInterval(pingTimer);
        if (abrTimer) clearInterval(abrTimer);
        pingTimer = null;
        abrTimer = null;
        closeWebrtcPeer();
        if (backend) {
          backend.stop();
          backend = null;
        }
        this.activeSessions.delete(sessionRecord);
        if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
      },
    };
    this.activeSessions.add(sessionRecord);

    const startBackend = (hello: ClientStreamMessage) => {
      closeWebrtcPeer();
      if (backend) {
        backend.stop();
        backend = null;
      }
      lastConfigPacket = null;
      lastKeyframePacket = null;

      const webrtcCfg = this.getWebrtcConfig?.() ?? WebrtcConfigSchema.parse({});
      const nativeBin = resolveNativeStreamBinary(this.paths);
      const clientCodecs = Array.isArray(hello.codecs) ? hello.codecs : [];
      const useWebrtc = Boolean(
        hello.preferWebrtc &&
          webrtcCfg.enabled !== false &&
          clientCodecs.includes('h264'),
      );

      const canUseNativeHevc = Boolean(nativeBin && !this.customFactory) || clientCodecs[0] === 'hevc';
      if (useWebrtc) {
        format = 'h264';
        delivery = 'webrtc';
        routeKind = 'p2p';
      } else if (canUseNativeHevc && clientCodecs.includes('hevc') && (Boolean(nativeBin) || Boolean(this.customFactory))) {
        format = 'hevc';
        delivery = 'ws';
        routeKind = 'proxy';
      } else if (clientCodecs.includes('h264')) {
        format = 'h264';
        delivery = 'ws';
        routeKind = 'proxy';
      } else {
        format = 'jpeg';
        delivery = 'ws';
        routeKind = 'proxy';
      }

      const pref: QualityPreference =
        hello.quality && ['auto', 'saver', 'balanced', 'crisp'].includes(hello.quality) ? hello.quality : 'auto';
      abr = new AdaptiveBitrateController(pref, format);
      abr.updateViewport(hello.viewportW ?? 390, hello.viewportH ?? 740, hello.dpr ?? 2, hello.zoom ?? 1);

      const target = abr.getEffectiveTarget();
      const cfg: CaptureBackendConfig = {
        format,
        h264Profile: 'main',
        windowId: hello.windowId || undefined,
        maxDim: target.maxDim,
        fps: target.fps,
        bitrate: target.bitrate,
        tier: target.tier.index,
        jpegQuality: target.jpegQuality,
      };

      if (this.customFactory) {
        backend = this.customFactory(cfg);
      } else if (nativeBin) {
        backend = createMacNativeBackend(nativeBin, cfg);
      } else {
        // ffmpeg CPU fallback prefers ultra-low-latency libx264 over slow CPU libx265
        if (format === 'hevc') {
          format = 'h264';
          abr.setCodec('h264');
          cfg.format = 'h264';
          cfg.bitrate = abr.getEffectiveTarget().bitrate;
        }
        backend = createFfmpegBackend(cfg);
      }

      sendJson({
        type: 'ready',
        format,
        delivery,
        routeKind,
        backend: backend.kind,
        tier: target.tier.id,
        tierLabel: target.tier.label,
        maxDim: target.maxDim,
        fps: target.fps,
        bitrateKbps: Math.round(target.bitrate / 1000),
      });

      if (useWebrtc) {
        try {
          const peer = new WebrtcStreamPeer({
            webrtcConfig: webrtcCfg,
            includeLoopbackCandidate: this.includeLoopbackCandidate,
            onIceCandidate: (candidate) => {
              if (webrtcPeer === peer && !closed) {
                sendJson({ type: 'webrtc_ice', candidate });
              }
            },
            onKeyframeRequest: () => {
              if (webrtcPeer === peer && !closed && !paused) {
                lastKeyframeReqAt = Date.now();
                backend?.requestKeyframe();
              }
            },
            onStateChange: (state, detectedRoute) => {
              if (webrtcPeer !== peer || closed) return;
              if (state === 'connected') {
                clearWebrtcTimer();
                routeKind = detectedRoute ?? 'p2p';
                sendJson({
                  type: 'webrtc_state',
                  state: 'connected',
                  delivery: 'webrtc',
                  routeKind,
                });
                if (peer.getNegotiatedProfile() === 'baseline') {
                  // A cached Main IDR cannot initialize a Baseline-only decoder.
                  lastKeyframePacket = null;
                  backend?.reconfigure({ h264Profile: 'baseline' });
                }
                if (lastConfigPacket) {
                  peer.updateAvcC(lastConfigPacket.payload);
                }
                // A static desktop may produce no new frames while ICE connects.
                if (!paused && lastKeyframePacket) {
                  const sent = peer.sendFrame(lastKeyframePacket.payload, true, lastKeyframePacket.tsMs);
                  if (sent > 0) {
                    lastSentSeq = lastKeyframePacket.seq;
                    bytesSentWindow += sent;
                    framesSentWindow += 1;
                    hasDeliveredAnyFrame = true;
                  }
                }
                if (!paused) {
                  lastKeyframeReqAt = Date.now();
                  backend?.requestKeyframe();
                }
              } else if (state === 'failed' || state === 'closed') {
                switchToWebSocketFallback('ice_failed');
              }
            },
          });
          webrtcPeer = peer;
          const fallbackTimeoutMs = webrtcCfg.iceFallbackTimeoutMs;
          webrtcFallbackTimer = setTimeout(() => {
            if (webrtcPeer === peer && peer.getState() !== 'connected') {
              switchToWebSocketFallback('ice_timeout');
            }
          }, fallbackTimeoutMs);
          webrtcFallbackTimer.unref?.();
          void peer.createOffer().then(({ sdp, iceServers }) => {
            if (closed || webrtcPeer !== peer) return;
            sendJson({ type: 'webrtc_offer', sdp, iceServers, fallbackTimeoutMs });
          }).catch(() => {
            if (webrtcPeer === peer) switchToWebSocketFallback('offer_error');
          });
        } catch {
          switchToWebSocketFallback('peer_error');
        }
      }

      backend.onStatus((info) => {
        sendJson({ type: 'status', ...info });
      });

      backend.onError((msg) => {
        sendJson({ type: 'error', message: msg });
      });

      backend.onPacket((pkt) => {
        if (closed || paused || ws.readyState !== ws.OPEN) return;

        const isConfig = (pkt.flags & STV1_FLAG_CONFIG) !== 0;
        const isKeyframe = (pkt.flags & STV1_FLAG_KEYFRAME) !== 0;

        if (isConfig) {
          lastConfigPacket = pkt;
          lastKeyframePacket = null;
          if (delivery === 'webrtc') {
            webrtcPeer?.updateAvcC(pkt.payload);
            return;
          }
          if (!awaitingRecoveryKeyframe && ws.bufferedAmount < abr.getMaxBufferedBytes() * 2) {
            ws.send(pkt.raw, { binary: true });
          }
          return;
        }

        if (delivery === 'webrtc') {
          // Only replay a cached IDR if it still represents the current screen.
          lastKeyframePacket = isKeyframe ? pkt : null;
          const sent = webrtcPeer?.sendFrame(pkt.payload, isKeyframe, pkt.tsMs) ?? 0;
          if (sent > 0) {
            lastSentSeq = pkt.seq;
            bytesSentWindow += sent;
            framesSentWindow += 1;
            hasDeliveredAnyFrame = true;
          }
          return;
        }

        const maxBuf = abr.getMaxBufferedBytes();
        const maxInFlight = abr.getMaxInFlightFrames();
        if (pkt.seq < lastSentSeq) {
          lastSentSeq = 0;
          lastAckSeq = 0;
        }
        // Exclude frames captured before WebSocket delivery from the congestion window.
        if (lastSentSeq === 0) lastAckSeq = Math.max(0, pkt.seq - 1);
        const inFlight = Math.max(0, lastSentSeq - lastAckSeq);

        // Discard dependent frames until the socket drains and a fresh keyframe arrives.
        if (!isKeyframe) {
          if (awaitingRecoveryKeyframe) {
            droppedFramesWindow += 1;
            totalDroppedFrames += 1;
            // Once socket buffer drains, trigger an immediate IDR keyframe to snap to live
            if (ws.bufferedAmount < maxBuf * 0.4 && inFlight <= 2 && Date.now() - lastKeyframeReqAt > 350) {
              lastKeyframeReqAt = Date.now();
              backend?.requestKeyframe();
            }
            return;
          }
          if (ws.bufferedAmount > maxBuf || inFlight > maxInFlight) {
            awaitingRecoveryKeyframe = true;
            droppedFramesWindow += 1;
            totalDroppedFrames += 1;
            return;
          }
        } else {
          // Keyframe arrived: if socket is still heavily congested, hold off and retry once drained
          if (ws.bufferedAmount > maxBuf * 2.4 && lastSentSeq > 0) {
            awaitingRecoveryKeyframe = true;
            droppedFramesWindow += 1;
            totalDroppedFrames += 1;
            return;
          }
          // If recovering from a drop, resend cached avcC/hvcC right before this keyframe
          if (awaitingRecoveryKeyframe && lastConfigPacket && (format === 'h264' || format === 'hevc')) {
            ws.send(lastConfigPacket.raw, { binary: true });
          }
          awaitingRecoveryKeyframe = false;
        }

        lastSentSeq = pkt.seq;
        bytesSentWindow += pkt.raw.length;
        framesSentWindow += 1;
        hasDeliveredAnyFrame = true;
        ws.send(pkt.raw, { binary: true });
      });
    };

    // Periodic RTT probe (1.5s) — measures live network RTT & queueing delay gradient
    pingTimer = setInterval(() => {
      if (closed || paused) return;
      sendJson({ type: 'ping', t: Date.now() });
    }, 1500);

    // Periodic ABR evaluation + live telemetry summary (1.0s)
    abrTimer = setInterval(() => {
      if (closed || !backend || paused) return;
      const nowMs = Date.now();
      const inFlight = delivery === 'webrtc' ? 0 : Math.max(0, lastSentSeq - lastAckSeq);
      const pliDelta = delivery === 'webrtc' ? (webrtcPeer?.consumePliDelta() ?? 0) : 0;
      const webrtcReady = delivery === 'webrtc' && webrtcPeer?.getState() === 'connected';
      // A static screen can be healthy even when capture emits no frames.
      const healthyIdle =
        hasDeliveredAnyFrame &&
        (webrtcReady || (ws.bufferedAmount === 0 && inFlight === 0));
      const changed = abr.evaluate({
        nowMs,
        bufferedBytes: delivery === 'webrtc' ? 0 : ws.bufferedAmount,
        inFlightFrames: inFlight,
        droppedFramesDelta: droppedFramesWindow,
        decodeQueueSize: clientDecodeQueue,
        framesDeliveredRecently: framesSentWindow > 0 || healthyIdle,
        delivery,
        pliDelta,
      });

      const target = abr.getEffectiveTarget();
      if (changed) {
        awaitingRecoveryKeyframe = false;
        backend.reconfigure({
          maxDim: target.maxDim,
          fps: target.fps,
          bitrate: target.bitrate,
          tier: target.tier.index,
          jpegQuality: target.jpegQuality,
        });
      }

      // A static screen may never trigger recovery in the packet handler.
      if (
        delivery === 'ws' &&
        awaitingRecoveryKeyframe &&
        ws.bufferedAmount < abr.getMaxBufferedBytes() * 0.45 &&
        nowMs - lastKeyframeReqAt > 400
      ) {
        lastKeyframeReqAt = nowMs;
        backend.requestKeyframe();
      }

      const txKbps = Math.round((bytesSentWindow * 8) / 1000);
      sendJson({
        type: 'stats',
        delivery,
        routeKind,
        tier: target.tier.id,
        tierLabel: target.tier.label,
        health: target.health,
        txKbps,
        targetBitrateKbps: Math.round(target.bitrate / 1000),
        fps: framesSentWindow,
        rttMs: abr.getRttMs(),
        droppedTotal: totalDroppedFrames,
        maxDim: target.maxDim,
        format,
      });

      droppedFramesWindow = 0;
      bytesSentWindow = 0;
      framesSentWindow = 0;
    }, 1000);

    ws.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      if (closed) return;
      const text = Buffer.isBuffer(raw)
        ? raw.toString('utf8')
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : Buffer.from(raw).toString('utf8');
      let msg: ClientStreamMessage;
      try {
        msg = JSON.parse(text) as ClientStreamMessage;
      } catch {
        return;
      }

      switch (msg.type) {
        case 'hello':
          startBackend(msg);
          break;

        case 'pong':
          // Use the media path RTT for WebRTC, since signaling may traverse a tunnel.
          if (typeof msg.t === 'number' && delivery === 'ws') {
            const rtt = Math.max(1, Date.now() - msg.t);
            const changed = abr.evaluate({
              nowMs: Date.now(),
              rttMs: rtt,
              bufferedBytes: ws.bufferedAmount,
              inFlightFrames: Math.max(0, lastSentSeq - lastAckSeq),
              droppedFramesDelta: 0,
              decodeQueueSize: clientDecodeQueue,
              framesDeliveredRecently: false,
              delivery,
            });
            if (changed && backend) {
              const target = abr.getEffectiveTarget();
              backend.reconfigure({
                maxDim: target.maxDim,
                fps: target.fps,
                bitrate: target.bitrate,
                tier: target.tier.index,
                jpegQuality: target.jpegQuality,
              });
            }
          }
          break;

        case 'feedback': {
          if (typeof msg.lastSeq === 'number' && msg.lastSeq > lastAckSeq) {
            lastAckSeq = msg.lastSeq;
          }
          if (typeof msg.decodeQueueSize === 'number') {
            clientDecodeQueue = msg.decodeQueueSize;
          }
          if (typeof msg.rttMs === 'number' && Number.isFinite(msg.rttMs) && msg.rttMs > 0) {
            abr.evaluate({
              nowMs: Date.now(),
              rttMs: msg.rttMs,
              bufferedBytes: 0,
              inFlightFrames: 0,
              droppedFramesDelta: 0,
              decodeQueueSize: clientDecodeQueue,
              framesDeliveredRecently: false,
              delivery,
            });
          }
          let needReconfig = false;
          if (
            typeof msg.viewportW === 'number' ||
            typeof msg.zoom === 'number'
          ) {
            needReconfig = abr.updateViewport(
              msg.viewportW ?? 390,
              msg.viewportH ?? 740,
              msg.dpr ?? 2,
              msg.zoom ?? 1,
            );
          }
          if (needReconfig && backend) {
            const target = abr.getEffectiveTarget();
            backend.reconfigure({
              maxDim: target.maxDim,
              fps: target.fps,
              bitrate: target.bitrate,
              tier: target.tier.index,
              jpegQuality: target.jpegQuality,
            });
          }
          break;
        }

        case 'webrtc_answer':
          if (webrtcPeer && typeof msg.sdp === 'string' && msg.sdp.trim()) {
            const peer = webrtcPeer;
            void peer.applyAnswer(msg.sdp).catch(() => {
              if (webrtcPeer === peer) {
                switchToWebSocketFallback('answer_error');
              }
            });
          }
          break;

        case 'webrtc_ice':
          if (webrtcPeer) {
            void webrtcPeer.addIceCandidate(msg.candidate);
          }
          break;

        case 'webrtc_fallback':
          switchToWebSocketFallback(typeof msg.reason === 'string' && msg.reason ? msg.reason : 'client_fallback');
          break;

        case 'target':
          if (backend) {
            awaitingRecoveryKeyframe = false;
            lastKeyframePacket = null;
            lastSentSeq = 0;
            lastAckSeq = 0;
            backend.setTarget(msg.windowId || undefined);
          }
          break;

        case 'quality':
          if (msg.quality && ['auto', 'saver', 'balanced', 'crisp'].includes(msg.quality)) {
            const changed = abr.setPreference(msg.quality);
            const target = abr.getEffectiveTarget();
            if (changed && backend) {
              awaitingRecoveryKeyframe = false;
              backend.reconfigure({
                maxDim: target.maxDim,
                fps: target.fps,
                bitrate: target.bitrate,
                tier: target.tier.index,
                jpegQuality: target.jpegQuality,
              });
            }
            sendJson({
              type: 'stats',
              delivery,
              routeKind,
              tier: target.tier.id,
              tierLabel: target.tier.label,
              health: target.health,
              txKbps: Math.round((bytesSentWindow * 8) / 1000),
              targetBitrateKbps: Math.round(target.bitrate / 1000),
              fps: framesSentWindow,
              rttMs: abr.getRttMs(),
              droppedTotal: totalDroppedFrames,
              maxDim: target.maxDim,
              format,
            });
          }
          break;

        case 'pli':
          if (backend && Date.now() - lastKeyframeReqAt > 250) {
            lastKeyframeReqAt = Date.now();
            awaitingRecoveryKeyframe = false;
            backend.requestKeyframe();
          }
          break;

        case 'pause':
          paused = true;
          backend?.setPaused(true);
          break;

        case 'resume':
          paused = false;
          awaitingRecoveryKeyframe = false;
          backend?.setPaused(false);
          break;
      }
    });

    ws.on('close', sessionRecord.cleanup);
    ws.on('error', sessionRecord.cleanup);
  }

  public closeAll(): void {
    for (const s of [...this.activeSessions]) {
      s.cleanup();
    }
    this.activeSessions.clear();
  }
}
