import type { ControlStatus } from './types';

/**
 * Monotonically merges an incoming host ControlStatus into the client's current state.
 * Rejects strictly older snapshots/responses (e.g. a slow GET /api/snapshot resolving after
 * a newer WebSocket control broadcast or explicit POST /api/control/resume), preventing
 * the mobile PWA from bouncing back to a stale paused / humanActive read-only state.
 */
export function mergeControlStatus(
  current: ControlStatus | null,
  incoming: ControlStatus,
): ControlStatus {
  if (!current) return incoming;

  const curMs = Date.parse(current.updatedAt);
  const incMs = Date.parse(incoming.updatedAt);

  if (Number.isFinite(curMs) && Number.isFinite(incMs) && incMs < curMs) {
    return current;
  }

  if (
    current.state === incoming.state &&
    current.humanActive === incoming.humanActive &&
    current.effectiveActing === incoming.effectiveActing &&
    current.updatedAt === incoming.updatedAt &&
    current.updatedBy === incoming.updatedBy &&
    current.startupState === incoming.startupState &&
    current.autoYieldOnHumanInput === incoming.autoYieldOnHumanInput
  ) {
    return current;
  }

  return incoming;
}

/**
 * Returns true if the mobile UI should treat Steward as unable to execute mutating actions.
 * Local Mac input never switches control; only an explicit Pause / Quit does.
 */
export function isControlReadOnly(control: ControlStatus | null): boolean {
  if (!control) return false;
  return control.state !== 'active';
}
