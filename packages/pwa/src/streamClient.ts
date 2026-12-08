export type StreamQualityPref = 'auto' | 'saver' | 'balanced' | 'crisp';

export interface StreamStats {
  connected: boolean;
  codec: 'hevc' | 'h264' | 'jpeg' | 'connecting';
  backend?: string;
  tier: string;
  tierLabel: string;
  health: 'good' | 'fair' | 'poor';
  txKbps: number;
  targetBitrateKbps?: number;
  fps: number;
  rttMs: number;
  width: number;
  height: number;
  droppedTotal: number;
  paused: boolean;
}

export interface StreamClientOptions {
  canvas: HTMLCanvasElement;
  windowId: string | null;
  quality: StreamQualityPref;
  zoom: number;
  onStats: (stats: StreamStats) => void;
  onFirstFrame?: () => void;
  onError?: (message: string) => void;
}

const STV1_MAGIC = 0x53545631;
const STV1_HEADER_BYTES = 24;
const FLAG_KEYFRAME = 0x01;
const FLAG_CONFIG = 0x02;
const FLAG_JPEG = 0x04;
const FLAG_HEVC = 0x08;

async function supportsWebCodecsHevc(): Promise<boolean> {
  if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
    return false;
  }
  const candidates = [
    { codec: 'hvc1.1.6.L93.B0', hardwareAcceleration: 'prefer-hardware' as const, optimizeForLatency: true },
    { codec: 'hvc1.1.6.L120.B0', hardwareAcceleration: 'prefer-hardware' as const, optimizeForLatency: true },
  ];
  for (const cfg of candidates) {
    try {
      const res = await VideoDecoder.isConfigSupported(cfg);
      if (res?.supported) return true;
    } catch {
      // try next
    }
  }
  return false;
}

async function supportsWebCodecsH264(): Promise<boolean> {
  if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
    return false;
  }
  const candidates = [
    { codec: 'avc1.4d001f', hardwareAcceleration: 'prefer-hardware' as const, optimizeForLatency: true },
    { codec: 'avc1.42e01f', hardwareAcceleration: 'prefer-hardware' as const, optimizeForLatency: true },
    { codec: 'avc1.42e01f', optimizeForLatency: true },
  ];
  for (const cfg of candidates) {
    try {
      const res = await VideoDecoder.isConfigSupported(cfg);
      if (res?.supported) return true;
    } catch {
      // try next
    }
  }
  return false;
}

function codecFromAvcC(avcC: Uint8Array): string {
  if (avcC.length >= 4) {
    const hex = (n: number) => n.toString(16).padStart(2, '0');
    return `avc1.${hex(avcC[1])}${hex(avcC[2])}${hex(avcC[3])}`;
  }
  return 'avc1.4d001f';
}

function reverseBits32(v: number): number {
  let out = 0;
  for (let i = 0; i < 32; i++) {
    out = (out << 1) | ((v >>> i) & 1);
  }
  return out >>> 0;
}

function codecFromHvcC(hvcC: Uint8Array): string {
  if (hvcC.length < 13) return 'hvc1.1.6.L93.B0';
  const b1 = hvcC[1];
  const profileSpace = ['', 'A', 'B', 'C'][(b1 >> 6) & 0x03] ?? '';
  const tierFlag = (b1 & 0x20) !== 0 ? 'H' : 'L';
  const profileIdc = b1 & 0x1f;
  const compatRaw = ((hvcC[2] << 24) | (hvcC[3] << 16) | (hvcC[4] << 8) | hvcC[5]) >>> 0;
  const compatHex = reverseBits32(compatRaw).toString(16).toUpperCase();
  const levelIdc = hvcC[12];

  const constraints: number[] = [];
  for (let i = 6; i < 12; i++) constraints.push(hvcC[i]);
  while (constraints.length > 1 && constraints[constraints.length - 1] === 0) {
    constraints.pop();
  }
  const constraintStr = constraints.map((c) => c.toString(16).toUpperCase()).join('.');
  return `hvc1.${profileSpace}${profileIdc}.${compatHex}.${tierFlag}${levelIdc}.${constraintStr}`;
}

export class AdaptiveStreamClient {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly onStats: (stats: StreamStats) => void;
  private readonly onFirstFrame?: () => void;
  private readonly onError?: (message: string) => void;

  private ws: WebSocket | null = null;
  private decoder: VideoDecoder | null = null;
  private pendingFrame: VideoFrame | null = null;
  private rafId: number | null = null;
  private feedbackTimer: number | null = null;
  private reconnectTimer: number | null = null;

  private disposed = false;
  private windowId: string | null;
  private quality: StreamQualityPref;
  private zoom: number;
  private allowHevc = false;
  private allowH264 = true;
  private hevcFailures = 0;
  private h264Failures = 0;
  private waitingForKeyframe = true;
  private lastPliSentAt = 0;
  private lastRxSeq = 0;
  private lastAckedSeq = -1;
  private framesSinceAck = 0;
  private lastConfigHex = '';
  private gotFirstFrame = false;
  private reconnectAttempt = 0;
  private jpegDecoding = false;
  private queuedJpegBytes: Uint8Array | null = null;
  private stats: StreamStats = {
    connected: false,
    codec: 'connecting',
    tier: 'low',
    tierLabel: 'Adapting',
    health: 'good',
    txKbps: 0,
    fps: 0,
    rttMs: 0,
    width: 0,
    height: 0,
    droppedTotal: 0,
    paused: false,
  };

  private readonly handleVisibility = () => {
    const hidden = document.visibilityState === 'hidden';
    this.stats = { ...this.stats, paused: hidden };
    this.onStats(this.stats);
    this.sendJson({ type: hidden ? 'pause' : 'resume' });
  };

  constructor(opts: StreamClientOptions) {
    this.canvas = opts.canvas;
    this.ctx = opts.canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.windowId = opts.windowId;
    this.quality = opts.quality;
    this.zoom = opts.zoom;
    this.onStats = opts.onStats;
    this.onFirstFrame = opts.onFirstFrame;
    this.onError = opts.onError;

    document.addEventListener('visibilitychange', this.handleVisibility);
    void this.init();
  }

  private async init(): Promise<void> {
    const [hevcOk, h264Ok] = await Promise.all([supportsWebCodecsHevc(), supportsWebCodecsH264()]);
    this.allowHevc = hevcOk;
    this.allowH264 = h264Ok;
    if (this.disposed) return;
    this.connect();
  }

  private connect(): void {
    if (this.disposed) return;
    this.cleanupSocket();

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws/stream`;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      if (this.disposed || this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.waitingForKeyframe = true;
      this.lastRxSeq = 0;
      this.stats = { ...this.stats, connected: true };
      this.onStats(this.stats);

      const codecs: string[] = [];
      if (this.allowHevc) codecs.push('hevc');
      if (this.allowH264) codecs.push('h264');
      codecs.push('jpeg');
      this.lastAckedSeq = -1;
      this.framesSinceAck = 0;
      this.sendJson({
        type: 'hello',
        codecs,
        windowId: this.windowId,
        viewportW: Math.round(window.innerWidth || 390),
        viewportH: Math.round(window.innerHeight || 740),
        dpr: Math.min(3, window.devicePixelRatio || 2),
        zoom: this.zoom,
        quality: this.quality,
      });

      if (document.visibilityState === 'hidden') {
        this.sendJson({ type: 'pause' });
      }

      // Idle-quiet feedback: only transmits when new frames were actually received.
      // 150ms interval + burst ACK every 4 frames keeps in-flight counts accurate at 18–24 fps.
      this.feedbackTimer = window.setInterval(() => {
        if (this.lastRxSeq !== this.lastAckedSeq) {
          this.sendFeedback();
        }
      }, 150);
    };

    ws.onmessage = (ev) => {
      if (this.disposed || this.ws !== ws) return;
      if (typeof ev.data === 'string') {
        this.handleControlMessage(ev.data);
      } else if (ev.data instanceof ArrayBuffer) {
        this.handleBinaryPacket(ev.data);
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };

    ws.onclose = () => {
      if (this.disposed || this.ws !== ws) return;
      this.cleanupSocket();
      this.stats = { ...this.stats, connected: false };
      this.onStats(this.stats);
      const delay = Math.min(4000, 600 * Math.pow(1.6, this.reconnectAttempt));
      this.reconnectAttempt += 1;
      this.reconnectTimer = window.setTimeout(() => this.connect(), delay);
    };
  }

  private handleControlMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    switch (msg.type) {
      case 'ping':
        this.sendJson({ type: 'pong', t: msg.t });
        break;

      case 'ready':
        this.stats = {
          ...this.stats,
          connected: true,
          codec: msg.format === 'hevc' ? 'hevc' : msg.format === 'h264' ? 'h264' : 'jpeg',
          backend: typeof msg.backend === 'string' ? msg.backend : undefined,
          tier: typeof msg.tier === 'string' ? msg.tier : this.stats.tier,
          tierLabel: typeof msg.tierLabel === 'string' ? msg.tierLabel : this.stats.tierLabel,
          targetBitrateKbps:
            typeof msg.bitrateKbps === 'number' ? msg.bitrateKbps : this.stats.targetBitrateKbps,
        };
        this.onStats(this.stats);
        break;

      case 'stats':
        this.stats = {
          ...this.stats,
          connected: true,
          codec: msg.format === 'hevc' ? 'hevc' : msg.format === 'h264' ? 'h264' : 'jpeg',
          tier: typeof msg.tier === 'string' ? msg.tier : this.stats.tier,
          tierLabel: typeof msg.tierLabel === 'string' ? msg.tierLabel : this.stats.tierLabel,
          health:
            msg.health === 'good' || msg.health === 'fair' || msg.health === 'poor'
              ? msg.health
              : this.stats.health,
          txKbps: typeof msg.txKbps === 'number' ? msg.txKbps : this.stats.txKbps,
          targetBitrateKbps:
            typeof msg.targetBitrateKbps === 'number'
              ? msg.targetBitrateKbps
              : this.stats.targetBitrateKbps,
          fps: typeof msg.fps === 'number' ? msg.fps : this.stats.fps,
          rttMs: typeof msg.rttMs === 'number' ? msg.rttMs : this.stats.rttMs,
          droppedTotal: typeof msg.droppedTotal === 'number' ? msg.droppedTotal : this.stats.droppedTotal,
        };
        this.onStats(this.stats);
        break;

      case 'error':
        this.onError?.(typeof msg.message === 'string' ? msg.message : 'Stream capture error');
        break;
    }
  }

  private handleBinaryPacket(buf: ArrayBuffer): void {
    if (buf.byteLength < STV1_HEADER_BYTES) return;
    const view = new DataView(buf);
    if (view.getUint32(0, false) !== STV1_MAGIC) return;

    const flags = view.getUint8(4);
    const width = view.getUint16(6, false);
    const height = view.getUint16(8, false);
    const seq = view.getUint32(12, false);
    const tsMs = view.getUint32(16, false);
    const payloadLen = view.getUint32(20, false);

    if (buf.byteLength < STV1_HEADER_BYTES + payloadLen) return;
    const payload = new Uint8Array(buf, STV1_HEADER_BYTES, payloadLen);

    if (seq > this.lastRxSeq || this.lastRxSeq - seq > 1000) {
      this.lastRxSeq = seq;
    }
    if ((flags & FLAG_CONFIG) === 0) {
      this.framesSinceAck += 1;
      if (this.framesSinceAck >= 4) {
        this.sendFeedback();
      }
    }

    if ((flags & FLAG_JPEG) !== 0) {
      this.decodeJpegFrame(payload, width, height);
      return;
    }

    const isHevc = (flags & FLAG_HEVC) !== 0;
    if ((flags & FLAG_CONFIG) !== 0) {
      this.configureVideoDecoder(payload, isHevc, width, height);
      return;
    }

    const isKeyframe = (flags & FLAG_KEYFRAME) !== 0;
    this.decodeVideoFrame(payload, isKeyframe, tsMs, width, height);
  }

  private configureVideoDecoder(configBytes: Uint8Array, isHevc: boolean, width: number, height: number): void {
    const codec = isHevc ? codecFromHvcC(configBytes) : codecFromAvcC(configBytes);
    const configKey = `${codec}:${width}x${height}:${configBytes.length}:${configBytes.slice(0, 14).join(',')}`;
    if (this.decoder && this.decoder.state === 'configured' && this.lastConfigHex === configKey) {
      return;
    }
    this.lastConfigHex = configKey;

    const handleDecodeFailure = () => {
      this.resetDecoder();
      if (isHevc) {
        this.hevcFailures += 1;
        if (this.hevcFailures >= 2) {
          this.allowHevc = false;
          this.connect();
          return;
        }
      } else {
        this.h264Failures += 1;
        if (this.h264Failures >= 3) {
          this.allowH264 = false;
          this.connect();
          return;
        }
      }
      this.requestPli();
    };

    if (!this.decoder || this.decoder.state === 'closed') {
      this.decoder = new VideoDecoder({
        output: (frame) => this.handleDecodedVideoFrame(frame),
        error: () => handleDecodeFailure(),
      });
    }

    try {
      this.decoder.configure({
        codec,
        description: new Uint8Array(configBytes),
        codedWidth: width || undefined,
        codedHeight: height || undefined,
        optimizeForLatency: true,
        hardwareAcceleration: 'prefer-hardware',
      });
      this.waitingForKeyframe = true;
    } catch {
      handleDecodeFailure();
    }
  }

  private decodeVideoFrame(payload: Uint8Array, isKeyframe: boolean, tsMs: number, width: number, height: number): void {
    const dec = this.decoder;
    if (!dec || dec.state !== 'configured') {
      this.requestPli();
      return;
    }

    if (this.waitingForKeyframe && !isKeyframe) {
      this.requestPli();
      return;
    }

    // Client-side latency guard: if phone decoder falls behind >3 frames, shed delta frames and snap to live IDR
    if (!isKeyframe && dec.decodeQueueSize > 3) {
      this.waitingForKeyframe = true;
      this.requestPli();
      return;
    }

    if (isKeyframe) {
      this.waitingForKeyframe = false;
    }

    try {
      dec.decode(
        new EncodedVideoChunk({
          type: isKeyframe ? 'key' : 'delta',
          timestamp: tsMs * 1000,
          data: payload,
        }),
      );
      if (width > 0 && height > 0 && (this.stats.width !== width || this.stats.height !== height)) {
        this.stats = { ...this.stats, width, height };
        this.onStats(this.stats);
      }
    } catch {
      this.waitingForKeyframe = true;
      this.requestPli();
    }
  }

  private handleDecodedVideoFrame(frame: VideoFrame): void {
    if (this.disposed) {
      frame.close();
      return;
    }
    // Latest-frame-wins: close any unrendered older frame immediately so GPU memory & latency stay minimal
    if (this.pendingFrame) {
      this.pendingFrame.close();
    }
    this.pendingFrame = frame;

    if (this.rafId === null) {
      this.rafId = window.requestAnimationFrame(() => {
        this.rafId = null;
        const f = this.pendingFrame;
        this.pendingFrame = null;
        if (!f) return;
        try {
          if (this.ctx) {
            const dw = f.displayWidth || f.codedWidth;
            const dh = f.displayHeight || f.codedHeight;
            if (dw > 0 && dh > 0) {
              if (this.canvas.width !== dw || this.canvas.height !== dh) {
                this.canvas.width = dw;
                this.canvas.height = dh;
              }
              this.ctx.drawImage(f, 0, 0, dw, dh);
              if (this.stats.width !== dw || this.stats.height !== dh) {
                this.stats = { ...this.stats, width: dw, height: dh };
                this.onStats(this.stats);
              }
            }
          }
          if (!this.gotFirstFrame) {
            this.gotFirstFrame = true;
            this.onFirstFrame?.();
          }
        } finally {
          f.close();
        }
      });
    }
  }

  private decodeJpegFrame(payload: Uint8Array, width: number, height: number): void {
    const copy = new Uint8Array(payload);
    if (this.jpegDecoding) {
      // Latest-frame-wins: replace queued older JPEG so we never fall behind!
      this.queuedJpegBytes = copy;
      return;
    }
    this.jpegDecoding = true;
    const blob = new Blob([copy], { type: 'image/jpeg' });

    const finish = () => {
      this.jpegDecoding = false;
      if (this.queuedJpegBytes && !this.disposed) {
        const next = this.queuedJpegBytes;
        this.queuedJpegBytes = null;
        this.decodeJpegFrame(next, width, height);
      }
    };

    if (typeof createImageBitmap === 'function') {
      createImageBitmap(blob)
        .then((bmp) => {
          if (this.disposed) {
            bmp.close();
            return;
          }
          if (this.ctx) {
            if (this.canvas.width !== bmp.width || this.canvas.height !== bmp.height) {
              this.canvas.width = bmp.width;
              this.canvas.height = bmp.height;
            }
            this.ctx.drawImage(bmp, 0, 0);
            if (this.stats.width !== bmp.width || this.stats.height !== bmp.height) {
              this.stats = { ...this.stats, width: bmp.width, height: bmp.height };
              this.onStats(this.stats);
            }
          }
          bmp.close();
          if (!this.gotFirstFrame) {
            this.gotFirstFrame = true;
            this.onFirstFrame?.();
          }
        })
        .catch(() => undefined)
        .finally(finish);
    } else {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        if (!this.disposed && this.ctx) {
          if (this.canvas.width !== img.naturalWidth || this.canvas.height !== img.naturalHeight) {
            this.canvas.width = img.naturalWidth;
            this.canvas.height = img.naturalHeight;
          }
          this.ctx.drawImage(img, 0, 0);
          if (!this.gotFirstFrame) {
            this.gotFirstFrame = true;
            this.onFirstFrame?.();
          }
        }
        URL.revokeObjectURL(url);
        finish();
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        finish();
      };
      img.src = url;
    }
  }

  private requestPli(): void {
    const now = Date.now();
    if (now - this.lastPliSentAt < 400) return;
    this.lastPliSentAt = now;
    this.sendJson({ type: 'pli' });
  }

  private sendFeedback(): void {
    this.lastAckedSeq = this.lastRxSeq;
    this.framesSinceAck = 0;
    this.sendJson({
      type: 'feedback',
      lastSeq: this.lastRxSeq,
      decodeQueueSize: this.decoder?.decodeQueueSize ?? 0,
      viewportW: Math.round(window.innerWidth || 390),
      viewportH: Math.round(window.innerHeight || 740),
      dpr: Math.min(3, window.devicePixelRatio || 2),
      zoom: this.zoom,
    });
  }

  private sendJson(obj: Record<string, unknown>): void {
    if (this.disposed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(obj));
    } catch {
      // ignore
    }
  }

  public setTarget(windowId: string | null): void {
    if (this.windowId === windowId) return;
    this.windowId = windowId;
    this.waitingForKeyframe = true;
    this.sendJson({ type: 'target', windowId });
  }

  public setQuality(quality: StreamQualityPref): void {
    if (this.quality === quality) return;
    this.quality = quality;
    this.sendJson({ type: 'quality', quality });
  }

  public setZoom(zoom: number): void {
    const clamped = Math.max(1, Math.min(4, Number(zoom.toFixed(2))));
    if (Math.abs(clamped - this.zoom) < 0.15) return;
    this.zoom = clamped;
    this.sendFeedback();
  }

  private resetDecoder(): void {
    this.lastConfigHex = '';
    this.waitingForKeyframe = true;
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        // ignore
      }
      this.decoder = null;
    }
  }

  private cleanupSocket(): void {
    if (this.feedbackTimer !== null) {
      window.clearInterval(this.feedbackTimer);
      this.feedbackTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
          this.ws.close();
        }
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  public destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    document.removeEventListener('visibilitychange', this.handleVisibility);
    this.cleanupSocket();
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.pendingFrame) {
      this.pendingFrame.close();
      this.pendingFrame = null;
    }
    this.queuedJpegBytes = null;
    this.resetDecoder();
  }
}
