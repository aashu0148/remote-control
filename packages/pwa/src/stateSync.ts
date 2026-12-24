import type { StreamStats } from './streamClient';
import type {
  ChatMessage,
  ConfirmationRequest,
  KeepAwakeStatus,
  LiveConfig,
  OverlayAnnotation,
  QueuedChatItem,
  ScheduleItem,
  SttStatus,
  StructuredOutput,
  TunnelLatency,
  WindowEntry,
} from './types';

function boundsEqual(a: WindowEntry['bounds'], b: WindowEntry['bounds']): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function windowsAreEquivalent(a: WindowEntry, b: WindowEntry): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.app === b.app &&
    a.pid === b.pid &&
    a.title === b.title &&
    a.focused === b.focused &&
    a.onCurrentSpace === b.onCurrentSpace &&
    a.minimized === b.minimized &&
    a.hidden === b.hidden &&
    a.fullscreen === b.fullscreen &&
    a.spaceIndex === b.spaceIndex &&
    a.activeSpaceIndex === b.activeSpaceIndex &&
    a.projectPath === b.projectPath &&
    a.projectName === b.projectName &&
    a.gitBranch === b.gitBranch &&
    a.gitDirtyCount === b.gitDirtyCount &&
    a.isAgentApp === b.isAgentApp &&
    a.agentKind === b.agentKind &&
    a.status === b.status &&
    a.oneLineStatus === b.oneLineStatus &&
    a.activeChatTitle === b.activeChatTitle &&
    a.workspaceMismatch === b.workspaceMismatch &&
    a.workspaceMismatchReason === b.workspaceMismatchReason &&
    a.conversationWorkspace === b.conversationWorkspace &&
    a.lastChangedAt === b.lastChangedAt &&
    a.readerSource === b.readerSource &&
    a.needsAttention === b.needsAttention &&
    a.attentionReason === b.attentionReason &&
    boundsEqual(a.bounds, b.bounds)
  );
}

/** Reuse unchanged entries and preserve the array when their order also matches. */
export function reconcileWindows(prev: WindowEntry[], incoming: WindowEntry[]): WindowEntry[] {
  if (prev.length === 0 && incoming.length === 0) return prev;
  if (prev.length === 0) return incoming;
  const prevById = new Map(prev.map((w) => [w.id, w]));
  let anyChanged = prev.length !== incoming.length;
  const next = incoming.map((item, idx) => {
    const existing = prevById.get(item.id);
    if (existing && windowsAreEquivalent(existing, item)) {
      if (prev[idx]?.id !== existing.id) anyChanged = true;
      return existing;
    }
    anyChanged = true;
    return item;
  });
  return anyChanged ? next : prev;
}

export function confirmationsAreEquivalent(a: ConfirmationRequest, b: ConfirmationRequest): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.status !== b.status ||
    a.resolvedAt !== b.resolvedAt ||
    a.title !== b.title ||
    a.description !== b.description ||
    a.commandOrTarget !== b.commandOrTarget ||
    a.kind !== b.kind ||
    a.riskReasons.length !== b.riskReasons.length
  ) {
    return false;
  }
  for (let i = 0; i < a.riskReasons.length; i += 1) {
    if (a.riskReasons[i] !== b.riskReasons[i]) return false;
  }
  return true;
}

export function reconcileConfirmations(
  prev: ConfirmationRequest[],
  incoming: ConfirmationRequest[],
): ConfirmationRequest[] {
  if (prev.length === 0 && incoming.length === 0) return prev;
  if (prev.length === 0) return incoming;
  const prevById = new Map(prev.map((c) => [c.id, c]));
  let anyChanged = prev.length !== incoming.length;
  const next = incoming.map((item, idx) => {
    const existing = prevById.get(item.id);
    if (existing && confirmationsAreEquivalent(existing, item)) {
      if (prev[idx]?.id !== existing.id) anyChanged = true;
      return existing;
    }
    anyChanged = true;
    return item;
  });
  return anyChanged ? next : prev;
}

export function schedulesAreEquivalent(a: ScheduleItem, b: ScheduleItem): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.label === b.label &&
    a.prompt === b.prompt &&
    a.kind === b.kind &&
    a.runAt === b.runAt &&
    a.cron === b.cron &&
    a.enabled === b.enabled &&
    a.lastRunAt === b.lastRunAt &&
    a.nextRunAt === b.nextRunAt &&
    a.lastResult === b.lastResult &&
    a.taskId === b.taskId
  );
}

export function reconcileSchedules(prev: ScheduleItem[], incoming: ScheduleItem[]): ScheduleItem[] {
  if (prev.length === 0 && incoming.length === 0) return prev;
  if (prev.length === 0) return incoming;
  const prevById = new Map(prev.map((s) => [s.id, s]));
  let anyChanged = prev.length !== incoming.length;
  const next = incoming.map((item, idx) => {
    const existing = prevById.get(item.id);
    if (existing && schedulesAreEquivalent(existing, item)) {
      if (prev[idx]?.id !== existing.id) anyChanged = true;
      return existing;
    }
    anyChanged = true;
    return item;
  });
  return anyChanged ? next : prev;
}

export function overlaysAreEquivalent(a: OverlayAnnotation, b: OverlayAnnotation): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    a.label === b.label &&
    a.color === b.color &&
    a.windowId === b.windowId &&
    a.screenWidth === b.screenWidth &&
    a.screenHeight === b.screenHeight &&
    a.expiresAt === b.expiresAt
  );
}

export function reconcileOverlays(
  prev: OverlayAnnotation[],
  incoming: OverlayAnnotation[],
): OverlayAnnotation[] {
  if (prev.length === 0 && incoming.length === 0) return prev;
  if (prev.length !== incoming.length) return incoming;
  let anyChanged = false;
  const next = incoming.map((item, idx) => {
    if (overlaysAreEquivalent(prev[idx], item)) return prev[idx];
    anyChanged = true;
    return item;
  });
  return anyChanged ? next : prev;
}

export function reconcileKeepAwake(
  prev: KeepAwakeStatus | null,
  incoming: KeepAwakeStatus,
): KeepAwakeStatus {
  if (!prev) return incoming;
  if (
    prev.enabled === incoming.enabled &&
    prev.when === incoming.when &&
    prev.tunnelActive === incoming.tunnelActive &&
    prev.allowLidClosed === incoming.allowLidClosed &&
    prev.active === incoming.active &&
    prev.mode === incoming.mode &&
    prev.idleAssertionActive === incoming.idleAssertionActive &&
    prev.lidClosedAssertionActive === incoming.lidClosedAssertionActive &&
    prev.clamshellHelperInstalled === incoming.clamshellHelperInstalled &&
    prev.lidClosed === incoming.lidClosed &&
    prev.thermalState === incoming.thermalState &&
    prev.powerSource === incoming.powerSource &&
    prev.batteryPercent === incoming.batteryPercent &&
    prev.minBatteryPercent === incoming.minBatteryPercent &&
    prev.safetyReason === incoming.safetyReason &&
    prev.safetyMessage === incoming.safetyMessage &&
    prev.lastChangedAt === incoming.lastChangedAt &&
    prev.lastError === incoming.lastError
  ) {
    return prev;
  }
  return incoming;
}

export function reconcileTunnelLatency(
  prev: TunnelLatency | null,
  incoming: TunnelLatency | null,
): TunnelLatency | null {
  if (prev === incoming) return prev;
  if (!prev || !incoming) return incoming;
  if (
    prev.active === incoming.active &&
    prev.tunnelClients === incoming.tunnelClients &&
    prev.rttMs === incoming.rttMs &&
    prev.networkMs === incoming.networkMs &&
    prev.hostMs === incoming.hostMs &&
    prev.status === incoming.status &&
    prev.bottleneck === incoming.bottleneck
  ) {
    return prev;
  }
  return incoming;
}

export function reconcileStt(prev: SttStatus | null, incoming: SttStatus): SttStatus {
  if (!prev) return incoming;
  if (
    prev.supported === incoming.supported &&
    prev.enabled === incoming.enabled &&
    prev.active === incoming.active &&
    prev.activeModelId === incoming.activeModelId &&
    prev.activeModelName === incoming.activeModelName &&
    prev.activeModelSource === incoming.activeModelSource &&
    prev.activeModelSourceLabel === incoming.activeModelSourceLabel &&
    prev.downloadingModelId === incoming.downloadingModelId &&
    prev.downloadProgress === incoming.downloadProgress &&
    prev.downloadMessage === incoming.downloadMessage &&
    prev.lastError === incoming.lastError &&
    prev.removeFillerWords === incoming.removeFillerWords &&
    prev.models.length === incoming.models.length
  ) {
    let modelsMatch = true;
    for (let i = 0; i < prev.models.length; i += 1) {
      const a = prev.models[i];
      const b = incoming.models[i];
      if (
        a.id !== b.id ||
        a.state !== b.state ||
        a.installed !== b.installed ||
        a.active !== b.active ||
        a.downloadProgress !== b.downloadProgress ||
        a.downloadMessage !== b.downloadMessage ||
        a.error !== b.error ||
        a.canDelete !== b.canDelete
      ) {
        modelsMatch = false;
        break;
      }
    }
    if (modelsMatch) return prev;
  }
  return incoming;
}

export function reconcileLiveConfig(prev: LiveConfig, incoming: LiveConfig): LiveConfig {
  if (
    prev.modelSpeed === incoming.modelSpeed &&
    prev.fastModel === incoming.fastModel &&
    prev.actionSpeed === incoming.actionSpeed &&
    prev.verifyUiDelta === incoming.verifyUiDelta &&
    prev.annotationsEnabled === incoming.annotationsEnabled &&
    prev.handsFreeVoice === incoming.handsFreeVoice
  ) {
    return prev;
  }
  return incoming;
}

export function reconcileScreenBounds(
  prev: { width: number; height: number },
  incoming: { width: number; height: number },
): { width: number; height: number } {
  if (prev.width === incoming.width && prev.height === incoming.height) return prev;
  return incoming;
}

export function reconcileQueuedItems(
  prev: QueuedChatItem[] | undefined,
  incoming: QueuedChatItem[],
): QueuedChatItem[] {
  if (!prev) return incoming;
  if (prev.length === 0 && incoming.length === 0) return prev;
  if (prev.length !== incoming.length) return incoming;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = incoming[i];
    if (
      a.id !== b.id ||
      a.message !== b.message ||
      a.createdAt !== b.createdAt ||
      (a.attachments?.length ?? 0) !== (b.attachments?.length ?? 0) ||
      (a.attachmentIds?.length ?? 0) !== (b.attachmentIds?.length ?? 0)
    ) {
      return incoming;
    }
  }
  return prev;
}

export function chatMessagesAreEquivalent(a: ChatMessage, b: ChatMessage): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.channel === b.channel &&
    a.role === b.role &&
    a.markdown === b.markdown &&
    a.timestamp === b.timestamp &&
    a.screenshotUrl === b.screenshotUrl &&
    a.confirmationId === b.confirmationId &&
    a.deliveryConfirmed === b.deliveryConfirmed &&
    a.durationMs === b.durationMs &&
    a.model === b.model &&
    (a.attachments?.length ?? 0) === (b.attachments?.length ?? 0) &&
    (a.trace?.length ?? 0) === (b.trace?.length ?? 0) &&
    (a.steps?.length ?? 0) === (b.steps?.length ?? 0) &&
    (a.suggestedActions?.length ?? 0) === (b.suggestedActions?.length ?? 0) &&
    (a.proactiveAlerts?.length ?? 0) === (b.proactiveAlerts?.length ?? 0) &&
    (a.taskUpdates?.length ?? 0) === (b.taskUpdates?.length ?? 0) &&
    Boolean(a.interactivePrompt) === Boolean(b.interactivePrompt) &&
    a.interactivePrompt?.id === b.interactivePrompt?.id &&
    a.interactivePrompt?.answered === b.interactivePrompt?.answered &&
    a.interactivePrompt?.answeredAt === b.interactivePrompt?.answeredAt
  );
}

export function reconcileChatMessages(
  prev: ChatMessage[] | undefined,
  incoming: ChatMessage[],
): ChatMessage[] {
  if (!prev) return incoming;
  if (prev.length === 0 && incoming.length === 0) return prev;
  const prevById = new Map(prev.map((m) => [m.id, m]));
  let anyChanged = prev.length !== incoming.length;
  const next = incoming.map((item, idx) => {
    const existing = prevById.get(item.id);
    if (existing && chatMessagesAreEquivalent(existing, item)) {
      if (prev[idx]?.id !== existing.id) anyChanged = true;
      return existing;
    }
    anyChanged = true;
    return item;
  });
  return anyChanged ? next : prev;
}

export function reconcileStructuredOutput(
  prev: StructuredOutput | null,
  incoming: StructuredOutput,
): StructuredOutput {
  if (!prev) return incoming;
  if (
    prev.windowId === incoming.windowId &&
    prev.contentHash === incoming.contentHash &&
    prev.status === incoming.status &&
    prev.waitingPrompt === incoming.waitingPrompt &&
    prev.errorSummary === incoming.errorSummary &&
    prev.chatTitle === incoming.chatTitle &&
    prev.oneLineStatus === incoming.oneLineStatus
  ) {
    return prev;
  }
  return incoming;
}

export function reconcileStreamStats(prev: StreamStats, incoming: StreamStats): StreamStats {
  if (
    prev.delivery === incoming.delivery &&
    prev.routeKind === incoming.routeKind &&
    prev.connected === incoming.connected &&
    prev.codec === incoming.codec &&
    prev.backend === incoming.backend &&
    prev.tier === incoming.tier &&
    prev.tierLabel === incoming.tierLabel &&
    prev.health === incoming.health &&
    prev.txKbps === incoming.txKbps &&
    prev.targetBitrateKbps === incoming.targetBitrateKbps &&
    prev.fps === incoming.fps &&
    prev.rttMs === incoming.rttMs &&
    prev.width === incoming.width &&
    prev.height === incoming.height &&
    prev.droppedTotal === incoming.droppedTotal &&
    prev.paused === incoming.paused
  ) {
    return prev;
  }
  return incoming;
}
