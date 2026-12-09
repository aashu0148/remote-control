import type { LatencyBottleneck, LatencyStatus, TunnelLatency } from './types';

export interface DisplayableTunnelLatency {
  active: true;
  tunnelClients: number;
  rttMs: number;
  networkMs: number;
  hostMs: number;
  status: LatencyStatus;
  bottleneck: LatencyBottleneck;
  measuredAt: string | null;
}

export function getDisplayableTunnelLatency(
  latency: TunnelLatency | null | undefined,
  connected: boolean,
): DisplayableTunnelLatency | null {
  if (
    !connected ||
    !latency ||
    !latency.active ||
    latency.tunnelClients <= 0 ||
    typeof latency.rttMs !== 'number' ||
    typeof latency.networkMs !== 'number' ||
    typeof latency.hostMs !== 'number' ||
    latency.status === null ||
    latency.bottleneck === null
  ) {
    return null;
  }

  return {
    active: true,
    tunnelClients: latency.tunnelClients,
    rttMs: latency.rttMs,
    networkMs: latency.networkMs,
    hostMs: latency.hostMs,
    status: latency.status,
    bottleneck: latency.bottleneck,
    measuredAt: latency.measuredAt,
  };
}

export function formatLatencyCompact(
  latency: Pick<DisplayableTunnelLatency, 'rttMs' | 'status' | 'bottleneck'>,
): string {
  const base = `${Math.max(0, Math.round(latency.rttMs))}ms`;
  if (latency.status === 'good') return base;
  if (latency.bottleneck === 'host') return `${base} · host`;
  if (latency.bottleneck === 'network') return `${base} · net`;
  if (latency.bottleneck === 'both') return `${base} · net+host`;
  return base;
}

export function getLatencyBottleneckLabel(
  latency: Pick<DisplayableTunnelLatency, 'status' | 'bottleneck'>,
): string | null {
  if (latency.status === 'good') return null;
  if (latency.bottleneck === 'host') return 'Mac slow';
  if (latency.bottleneck === 'network') return 'Tunnel slow';
  if (latency.bottleneck === 'both') return 'Tunnel & Mac slow';
  return null;
}

export function getLatencyToneClass(status: LatencyStatus): string {
  if (status === 'slow') return 'font-semibold text-rose-600 dark:text-rose-400';
  if (status === 'elevated') return 'font-medium text-amber-600 dark:text-amber-400';
  return 'font-normal text-slate-400 dark:text-[#687182]';
}
