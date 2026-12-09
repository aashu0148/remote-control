import crypto from 'node:crypto';
import {
  monitorEventLoopDelay,
  performance,
  type EventLoopUtilization,
  type IntervalHistogram,
} from 'node:perf_hooks';
import {
  classifyLatency,
  createInactiveTunnelLatency,
  isPrivateOrTailscaleIp,
  type LatencyBottleneck,
  type LatencyStatus,
  type TunnelLatency,
} from '@steward/shared';
import { isEphemeralTunnelHost, normalizeRpId } from './auth.js';

export interface TunnelDetectionContext {
  remoteAddress?: string;
  headers: Record<string, string | string[] | undefined>;
  allowCloudflareTunnel?: boolean;
  tunnelActive?: boolean;
  cloudflareHostname?: string;
}

function getHeaderFirstToken(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== target) continue;
    const raw = Array.isArray(v) ? v[0] : v;
    if (!raw) return '';
    return raw.split(',')[0]?.trim() ?? '';
  }
  return '';
}

function extractNormalizedHost(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes('://')) {
    try {
      return normalizeRpId(new URL(trimmed).hostname);
    } catch {
      return '';
    }
  }
  return normalizeRpId(trimmed);
}

function isLoopbackIp(ip: string | undefined): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function isLocalHostname(host: string): boolean {
  return !host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
}

/**
 * Determines whether a WebSocket upgrade request arrived via the remote tunnel
 * (e.g. Cloudflare Quick/Named Tunnel) rather than a direct local/LAN connection.
 */
export function isTunnelUpgradeRequest(ctx: TunnelDetectionContext): boolean {
  // 1. Explicit Cloudflare proxy headers are always added by cloudflared / Cloudflare edge
  if (
    getHeaderFirstToken(ctx.headers, 'cf-ray') ||
    getHeaderFirstToken(ctx.headers, 'cf-connecting-ip') ||
    getHeaderFirstToken(ctx.headers, 'cf-visitor')
  ) {
    return true;
  }

  // 2. Host / forwarded host / origin / referer matches a tunnel domain
  const configuredHost = extractNormalizedHost(ctx.cloudflareHostname ?? '');
  const candidateHosts = [
    extractNormalizedHost(getHeaderFirstToken(ctx.headers, 'x-forwarded-host')),
    extractNormalizedHost(getHeaderFirstToken(ctx.headers, 'host')),
    extractNormalizedHost(getHeaderFirstToken(ctx.headers, 'origin')),
    extractNormalizedHost(getHeaderFirstToken(ctx.headers, 'referer')),
  ].filter(Boolean);

  for (const h of candidateHosts) {
    if (isEphemeralTunnelHost(h)) return true;
    if (configuredHost && !isLocalHostname(configuredHost) && h === configuredHost) {
      return true;
    }
  }

  // 3. Reverse-proxied loopback connection carrying X-Forwarded-For while tunnel mode is active/enabled
  const xff = getHeaderFirstToken(ctx.headers, 'x-forwarded-for');
  if (xff && isLoopbackIp(ctx.remoteAddress)) {
    if (ctx.tunnelActive || ctx.allowCloudflareTunnel || !isPrivateOrTailscaleIp(xff)) {
      return true;
    }
  }

  return false;
}

export interface TunnelLatencySocket {
  readonly readyState: number;
  readonly OPEN: number;
  send(data: string): void;
  terminate(): void;
}

export interface TunnelLatencyMonitorOptions {
  pingIntervalMs?: number;
  initialPingDelayMs?: number;
  staleSampleMs?: number;
  maxMissedPings?: number;
  minPingRequestGapMs?: number;
  eventLoopResolutionMs?: number;
  nowMs?: () => number;
  wallNowMs?: () => number;
  sampleHostLagMs?: () => number;
  onClientActivity?: (ws: TunnelLatencySocket) => void;
}

interface PendingPing {
  id: string;
  sentAtMono: number;
  startElu: EventLoopUtilization;
}

interface LatencySample {
  rttMs: number;
  networkMs: number;
  hostMs: number;
  status: LatencyStatus;
  bottleneck: LatencyBottleneck;
  measuredAt: string;
  sampledAtMono: number;
}

interface TrackedTunnelClient {
  id: string;
  ws: TunnelLatencySocket;
  connectedAtMono: number;
  pendingPing: PendingPing | null;
  missedPings: number;
  lastPingSentAtMono: number;
  lastSample: LatencySample | null;
  initialTimer: NodeJS.Timeout | null;
}

export class TunnelLatencyMonitor {
  private readonly pingIntervalMs: number;
  private readonly initialPingDelayMs: number;
  private readonly staleSampleMs: number;
  private readonly maxMissedPings: number;
  private readonly minPingRequestGapMs: number;
  private readonly eventLoopResolutionMs: number;
  private readonly nowMs: () => number;
  private readonly wallNowMs: () => number;
  private readonly customHostLagSampler?: () => number;
  private readonly onClientActivity?: (ws: TunnelLatencySocket) => void;

  private readonly clients = new Map<TunnelLatencySocket, TrackedTunnelClient>();
  private pingTimer: NodeJS.Timeout | null = null;
  private eld: IntervalHistogram | null = null;
  private eldEnabled = false;
  private disposed = false;

  constructor(options: TunnelLatencyMonitorOptions = {}) {
    this.pingIntervalMs = Math.max(200, options.pingIntervalMs ?? 10_000);
    this.initialPingDelayMs = Math.max(0, options.initialPingDelayMs ?? 250);
    this.staleSampleMs = Math.max(1000, options.staleSampleMs ?? 35_000);
    this.maxMissedPings = Math.max(1, options.maxMissedPings ?? 2);
    this.minPingRequestGapMs = Math.max(100, options.minPingRequestGapMs ?? 2_500);
    this.eventLoopResolutionMs = Math.max(5, options.eventLoopResolutionMs ?? 10);
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.wallNowMs = options.wallNowMs ?? (() => Date.now());
    this.customHostLagSampler = options.sampleHostLagMs;
    this.onClientActivity = options.onClientActivity;
  }

  public getActiveTunnelClientCount(): number {
    return this.clients.size;
  }

  public isTunnelClient(ws: TunnelLatencySocket): boolean {
    return this.clients.has(ws);
  }

  public attachClient(ws: TunnelLatencySocket, viaTunnel: boolean): boolean {
    if (!viaTunnel || this.disposed) return false;
    if (this.clients.has(ws)) return true;

    const record: TrackedTunnelClient = {
      id: `tc_${crypto.randomBytes(4).toString('hex')}`,
      ws,
      connectedAtMono: this.nowMs(),
      pendingPing: null,
      missedPings: 0,
      lastPingSentAtMono: 0,
      lastSample: null,
      initialTimer: null,
    };

    const wasEmpty = this.clients.size === 0;
    this.clients.set(ws, record);

    if (wasEmpty) {
      this.startMonitoring();
    }

    // Measure promptly after connect so the user sees live ping without waiting a full interval
    if (this.initialPingDelayMs === 0) {
      this.sendPingToClient(record);
    } else {
      record.initialTimer = setTimeout(() => {
        record.initialTimer = null;
        if (this.disposed || !this.clients.has(ws)) return;
        this.sendPingToClient(record);
      }, this.initialPingDelayMs);
      record.initialTimer.unref?.();
    }

    return true;
  }

  public detachClient(ws: TunnelLatencySocket): void {
    const record = this.clients.get(ws);
    if (!record) return;
    if (record.initialTimer) {
      clearTimeout(record.initialTimer);
      record.initialTimer = null;
    }
    this.clients.delete(ws);
    if (this.clients.size === 0) {
      this.stopMonitoring();
    }
  }

  public handleClientMessage(ws: TunnelLatencySocket, raw: string): boolean {
    const record = this.clients.get(ws);
    if (!record || this.disposed) return false;

    const recvAtMono = this.nowMs();
    let msg: { type?: unknown; id?: unknown; hidden?: unknown };
    try {
      msg = JSON.parse(raw) as { type?: unknown; id?: unknown; hidden?: unknown };
    } catch {
      return false;
    }

    if (msg.type === 'pong' && typeof msg.id === 'string') {
      this.onClientActivity?.(ws);
      const pending = record.pendingPing;
      if (!pending || pending.id !== msg.id) {
        return true;
      }
      record.pendingPing = null;
      record.missedPings = 0;

      if (msg.hidden === true) {
        // Phone is backgrounded — keep connection alive, avoid recording suspended wakeup lag
        if (record.lastSample && recvAtMono - record.lastSample.sampledAtMono > this.staleSampleMs) {
          record.lastSample = null;
          this.sendLatencyFrame(record);
        }
        return true;
      }

      const rawRttMs = Math.max(0, recvAtMono - pending.sentAtMono);
      const loopLagMs = this.readHostLagMs(pending.startElu);
      const handlerMs = Math.max(0, this.nowMs() - recvAtMono);
      const classified = classifyLatency(rawRttMs, loopLagMs + handlerMs);

      record.lastSample = {
        ...classified,
        measuredAt: new Date(this.wallNowMs()).toISOString(),
        sampledAtMono: recvAtMono,
      };
      this.sendLatencyFrame(record);
      return true;
    }

    if (msg.type === 'ping_request') {
      this.onClientActivity?.(ws);
      if (!record.pendingPing && recvAtMono - record.lastPingSentAtMono >= this.minPingRequestGapMs) {
        this.sendPingToClient(record);
      }
      return true;
    }

    return false;
  }

  public pingAll(): void {
    if (this.disposed || this.clients.size === 0) return;

    const toDrop: TrackedTunnelClient[] = [];
    for (const record of this.clients.values()) {
      if (record.ws.readyState !== record.ws.OPEN) {
        toDrop.push(record);
        continue;
      }
      if (record.pendingPing) {
        record.missedPings += 1;
        if (record.missedPings >= this.maxMissedPings) {
          toDrop.push(record);
          continue;
        }
      }
    }

    for (const dead of toDrop) {
      this.detachClient(dead.ws);
      try {
        dead.ws.terminate();
      } catch {
        // ignore socket close errors
      }
    }

    if (this.clients.size === 0) return;

    this.resetEventLoopWindow();
    for (const record of this.clients.values()) {
      if (record.ws.readyState !== record.ws.OPEN) continue;
      this.sendPingToClient(record, false);
    }
  }

  public getSummary(): TunnelLatency {
    const count = this.clients.size;
    if (count === 0) {
      return createInactiveTunnelLatency();
    }

    const nowMono = this.nowMs();
    let newest: LatencySample | null = null;
    for (const record of this.clients.values()) {
      const sample = record.lastSample;
      if (!sample) continue;
      if (nowMono - sample.sampledAtMono > this.staleSampleMs) {
        record.lastSample = null;
        continue;
      }
      if (!newest || sample.sampledAtMono > newest.sampledAtMono) {
        newest = sample;
      }
    }

    if (!newest) {
      return {
        active: true,
        tunnelClients: count,
        rttMs: null,
        networkMs: null,
        hostMs: null,
        status: null,
        bottleneck: null,
        measuredAt: null,
      };
    }

    return {
      active: true,
      tunnelClients: count,
      rttMs: newest.rttMs,
      networkMs: newest.networkMs,
      hostMs: newest.hostMs,
      status: newest.status,
      bottleneck: newest.bottleneck,
      measuredAt: newest.measuredAt,
    };
  }

  public dispose(): void {
    this.disposed = true;
    for (const record of this.clients.values()) {
      if (record.initialTimer) {
        clearTimeout(record.initialTimer);
        record.initialTimer = null;
      }
    }
    this.clients.clear();
    this.stopMonitoring();
  }

  private hasAnyInFlightPing(): boolean {
    for (const record of this.clients.values()) {
      if (record.pendingPing) return true;
    }
    return false;
  }

  private sendPingToClient(record: TrackedTunnelClient, resetWindowIfIdle = true): void {
    if (this.disposed || record.ws.readyState !== record.ws.OPEN) return;
    if (resetWindowIfIdle && !this.hasAnyInFlightPing()) {
      this.resetEventLoopWindow();
    }
    const id = `p_${crypto.randomBytes(4).toString('hex')}`;
    const sentAtMono = this.nowMs();
    const startElu = performance.eventLoopUtilization();
    record.pendingPing = { id, sentAtMono, startElu };
    record.lastPingSentAtMono = sentAtMono;
    try {
      record.ws.send(JSON.stringify({ type: 'ping', payload: { id } }));
    } catch {
      record.pendingPing = null;
      this.detachClient(record.ws);
    }
  }

  private sendLatencyFrame(record: TrackedTunnelClient): void {
    if (this.disposed || record.ws.readyState !== record.ws.OPEN) return;
    const sample = record.lastSample;
    const payload: TunnelLatency = sample
      ? {
          active: true,
          tunnelClients: this.clients.size,
          rttMs: sample.rttMs,
          networkMs: sample.networkMs,
          hostMs: sample.hostMs,
          status: sample.status,
          bottleneck: sample.bottleneck,
          measuredAt: sample.measuredAt,
        }
      : {
          active: this.clients.size > 0,
          tunnelClients: this.clients.size,
          rttMs: null,
          networkMs: null,
          hostMs: null,
          status: null,
          bottleneck: null,
          measuredAt: null,
        };
    try {
      record.ws.send(JSON.stringify({ type: 'latency', payload }));
    } catch {
      this.detachClient(record.ws);
    }
  }

  private startMonitoring(): void {
    if (!this.customHostLagSampler) {
      if (!this.eld) {
        this.eld = monitorEventLoopDelay({ resolution: this.eventLoopResolutionMs });
      }
      if (!this.eldEnabled) {
        this.eld.enable();
        this.eld.reset();
        this.eldEnabled = true;
      }
    }

    if (!this.pingTimer) {
      this.pingTimer = setInterval(() => {
        this.pingAll();
      }, this.pingIntervalMs);
      this.pingTimer.unref?.();
    }
  }

  private stopMonitoring(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.eld && this.eldEnabled) {
      this.eld.disable();
      this.eld.reset();
      this.eldEnabled = false;
    }
  }

  private resetEventLoopWindow(): void {
    if (this.eld && this.eldEnabled) {
      this.eld.reset();
    }
  }

  private readHostLagMs(startElu: EventLoopUtilization): number {
    if (this.customHostLagSampler) {
      const sampled = this.customHostLagSampler();
      return Number.isFinite(sampled) ? Math.max(0, sampled) : 0;
    }
    // 1. Exact active JS/libuv execution time spent on the host during this ping flight
    const eluDiff = performance.eventLoopUtilization(startElu);
    const activeMs = Number.isFinite(eluDiff.active) ? Math.max(0, eluDiff.active) : 0;
    // 2. OS scheduling / timer wakeup delay observed by libuv's event loop monitor
    let eldLagMs = 0;
    if (this.eld && this.eldEnabled && this.eld.count > 0) {
      const maxDelayMs = this.eld.max / 1e6 - this.eventLoopResolutionMs;
      if (Number.isFinite(maxDelayMs) && maxDelayMs > 0) {
        eldLagMs = maxDelayMs;
      }
    }
    return Math.max(activeMs, eldLagMs);
  }
}
