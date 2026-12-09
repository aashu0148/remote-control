import type { LatencyBottleneck, LatencyStatus, TunnelLatency } from './types.js';

export const LATENCY_THRESHOLDS = {
  elevatedRttMs: 200,
  slowRttMs: 500,
  elevatedHostMs: 80,
  slowHostMs: 200,
  elevatedNetworkMs: 160,
} as const;

export interface ClassifiedLatency {
  rttMs: number;
  networkMs: number;
  hostMs: number;
  status: LatencyStatus;
  bottleneck: LatencyBottleneck;
}

export function classifyLatency(rawRttMs: number, rawHostMs: number): ClassifiedLatency {
  const rttMs = Math.max(0, Math.round(Number.isFinite(rawRttMs) ? rawRttMs : 0));
  const clampedHost = Math.max(0, Math.round(Number.isFinite(rawHostMs) ? rawHostMs : 0));
  const hostMs = Math.min(rttMs, clampedHost);
  const networkMs = Math.max(0, rttMs - hostMs);

  let status: LatencyStatus = 'good';
  if (rttMs >= LATENCY_THRESHOLDS.slowRttMs || hostMs >= LATENCY_THRESHOLDS.slowHostMs) {
    status = 'slow';
  } else if (rttMs >= LATENCY_THRESHOLDS.elevatedRttMs || hostMs >= LATENCY_THRESHOLDS.elevatedHostMs) {
    status = 'elevated';
  }

  let bottleneck: LatencyBottleneck = 'none';
  if (status !== 'good') {
    const hostSlow = hostMs >= LATENCY_THRESHOLDS.elevatedHostMs;
    const networkSlow = networkMs >= LATENCY_THRESHOLDS.elevatedNetworkMs;
    if (hostSlow && networkSlow) {
      bottleneck = 'both';
    } else if (hostSlow) {
      bottleneck = 'host';
    } else {
      bottleneck = 'network';
    }
  }

  return { rttMs, networkMs, hostMs, status, bottleneck };
}

export function createInactiveTunnelLatency(): TunnelLatency {
  return {
    active: false,
    tunnelClients: 0,
    rttMs: null,
    networkMs: null,
    hostMs: null,
    status: null,
    bottleneck: null,
    measuredAt: null,
  };
}

export function isDisplayableTunnelLatency(
  latency: TunnelLatency | null | undefined,
): latency is TunnelLatency & {
  active: true;
  rttMs: number;
  networkMs: number;
  hostMs: number;
  status: LatencyStatus;
  bottleneck: LatencyBottleneck;
} {
  return Boolean(
    latency &&
      latency.active &&
      latency.tunnelClients > 0 &&
      typeof latency.rttMs === 'number' &&
      typeof latency.networkMs === 'number' &&
      typeof latency.hostMs === 'number' &&
      latency.status !== null &&
      latency.bottleneck !== null,
  );
}

export function formatLatencyCompact(
  latency: Pick<ClassifiedLatency, 'rttMs' | 'status' | 'bottleneck'>,
): string {
  const base = `${Math.max(0, Math.round(latency.rttMs))}ms`;
  if (latency.status === 'good') return base;
  if (latency.bottleneck === 'host') return `${base} · host`;
  if (latency.bottleneck === 'network') return `${base} · net`;
  if (latency.bottleneck === 'both') return `${base} · net+host`;
  return base;
}

export function formatLatencySplit(latency: Pick<ClassifiedLatency, 'networkMs' | 'hostMs'>): string {
  return `Net ${Math.max(0, Math.round(latency.networkMs))}ms · Host ${Math.max(0, Math.round(latency.hostMs))}ms`;
}
