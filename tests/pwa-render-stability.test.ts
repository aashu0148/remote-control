import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mergeControlStatus } from '../packages/pwa/src/controlSync.js';
import {
  reconcileChatMessages,
  reconcileConfirmations,
  reconcileKeepAwake,
  reconcileLiveConfig,
  reconcileOverlays,
  reconcileQueuedItems,
  reconcileSchedules,
  reconcileStreamStats,
  reconcileStructuredOutput,
  reconcileTunnelLatency,
  reconcileWindows,
} from '../packages/pwa/src/stateSync.js';
import { DEFAULT_LIVE_CONFIG } from '../packages/pwa/src/types.js';
import type {
  ChatMessage,
  ConfirmationRequest,
  ControlStatus,
  KeepAwakeStatus,
  OverlayAnnotation,
  QueuedChatItem,
  ScheduleItem,
  StructuredOutput,
  TunnelLatency,
  WindowEntry,
} from '../packages/pwa/src/types.js';
import type { StreamStats } from '../packages/pwa/src/streamClient.js';

describe('PWA stateSync & controlSync identity preservation', () => {
  it('mergeControlStatus returns prev reference when control state is unchanged', () => {
    const cur: ControlStatus = {
      state: 'active',
      humanActive: false,
      humanIdleSeconds: 10,
      effectiveActing: true,
      updatedAt: '2026-12-24T00:00:00.000Z',
      updatedBy: 'phone',
      startupState: 'paused',
      autoYieldOnHumanInput: false,
    };
    const identicalPoll: ControlStatus = { ...cur, humanIdleSeconds: 20 };
    expect(mergeControlStatus(cur, identicalPoll)).toBe(cur);

    const changed: ControlStatus = {
      ...cur,
      state: 'paused',
      effectiveActing: false,
      updatedAt: '2026-12-24T00:01:00.000Z',
    };
    expect(mergeControlStatus(cur, changed)).toBe(changed);
  });

  it('reconcileWindows preserves array and per-window identity when unchanged', () => {
    const winA: WindowEntry = {
      id: 'w1',
      app: 'Cursor',
      pid: 101,
      title: 'remote-control',
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      focused: true,
      isAgentApp: true,
      agentKind: 'cursor',
      status: 'working',
      oneLineStatus: 'Running tests',
      lastChangedAt: '2026-12-24T00:00:00.000Z',
      readerSource: 'accessibility',
      needsAttention: false,
    };
    const winB: WindowEntry = {
      ...winA,
      id: 'w2',
      app: 'Terminal',
      pid: 102,
      focused: false,
      status: 'idle',
    };
    const prev = [winA, winB];
    const cloned = [{ ...winA, bounds: { ...winA.bounds } }, { ...winB, bounds: { ...winB.bounds } }];
    expect(reconcileWindows(prev, cloned)).toBe(prev);

    const updatedB = [{ ...winA, bounds: { ...winA.bounds } }, { ...winB, status: 'error' as const }];
    const next = reconcileWindows(prev, updatedB);
    expect(next).not.toBe(prev);
    expect(next[0]).toBe(winA);
    expect(next[1]).not.toBe(winB);
  });

  it('reconciles confirmations, schedules, overlays, keepAwake, latency, liveConfig, queues, messages, output, and stream stats without spurious churn', () => {
    const conf: ConfirmationRequest = {
      id: 'c1',
      createdAt: '2026-12-24T00:00:00.000Z',
      kind: 'destructive_action',
      title: 'Delete file',
      description: 'desc',
      commandOrTarget: 'rm foo',
      riskReasons: ['destructive'],
      status: 'pending',
    };
    const confs = [conf];
    expect(reconcileConfirmations(confs, [{ ...conf, riskReasons: ['destructive'] }])).toBe(confs);

    const sched: ScheduleItem = {
      id: 's1',
      label: 'Standup',
      prompt: 'Summarize',
      kind: 'cron',
      cron: '0 18 * * *',
      enabled: true,
      createdAt: '2026-12-24T00:00:00.000Z',
    };
    const scheds = [sched];
    expect(reconcileSchedules(scheds, [{ ...sched }])).toBe(scheds);

    const ov: OverlayAnnotation = {
      id: 'o1',
      kind: 'box',
      x: 10,
      y: 20,
      width: 100,
      height: 50,
      color: 'amber',
      screenWidth: 1440,
      screenHeight: 900,
      createdAt: '2026-12-24T00:00:00.000Z',
      expiresAt: '2026-12-24T00:05:00.000Z',
    };
    const ovs = [ov];
    expect(reconcileOverlays(ovs, [{ ...ov }])).toBe(ovs);
    const emptyOv: OverlayAnnotation[] = [];
    expect(reconcileOverlays(emptyOv, [])).toBe(emptyOv);

    const ka: KeepAwakeStatus = {
      enabled: true,
      when: 'tunnel',
      tunnelActive: true,
      allowLidClosed: true,
      active: true,
      mode: 'full',
      idleAssertionActive: true,
      lidClosedAssertionActive: true,
      clamshellHelperInstalled: true,
      lidClosed: false,
      thermalState: 'nominal',
      powerSource: 'ac',
      batteryPercent: 100,
      minBatteryPercent: 10,
      safetyReason: null,
      safetyMessage: null,
      lastChangedAt: '2026-12-24T00:00:00.000Z',
    };
    expect(reconcileKeepAwake(ka, { ...ka })).toBe(ka);

    const lat: TunnelLatency = {
      active: true,
      tunnelClients: 1,
      rttMs: 42,
      networkMs: 38,
      hostMs: 4,
      status: 'good',
      bottleneck: 'none',
      measuredAt: '2026-12-24T00:00:00.000Z',
    };
    expect(reconcileTunnelLatency(lat, { ...lat, measuredAt: '2026-12-24T00:00:05.000Z' })).toBe(lat);

    const lc = { ...DEFAULT_LIVE_CONFIG };
    expect(reconcileLiveConfig(lc, { ...DEFAULT_LIVE_CONFIG })).toBe(lc);

    const q: QueuedChatItem[] = [{ id: 'q1', channel: 'general', message: 'hi', createdAt: '2026-12-24T00:00:00.000Z' }];
    expect(reconcileQueuedItems(q, [{ ...q[0] }])).toBe(q);

    const msg: ChatMessage = {
      id: 'm1',
      channel: 'general',
      role: 'steward',
      markdown: 'done',
      timestamp: '2026-12-24T00:00:00.000Z',
    };
    const msgs = [msg];
    expect(reconcileChatMessages(msgs, [{ ...msg }])).toBe(msgs);

    const out: StructuredOutput = {
      windowId: 'w1',
      app: 'Cursor',
      title: 'repo',
      markdown: 'ok',
      rawText: 'ok',
      source: 'accessibility',
      capturedAt: '2026-12-24T00:00:00.000Z',
      status: 'idle',
      oneLineStatus: 'Idle',
      contentHash: 'abc123',
    };
    expect(reconcileStructuredOutput(out, { ...out, capturedAt: '2026-12-24T00:00:03.000Z' })).toBe(out);

    const stats: StreamStats = {
      delivery: 'webrtc',
      routeKind: 'lan',
      connected: true,
      codec: 'h264',
      tier: 'high',
      tierLabel: 'HD',
      health: 'good',
      txKbps: 1200,
      fps: 18,
      rttMs: 25,
      width: 1440,
      height: 900,
      droppedTotal: 0,
      paused: false,
    };
    expect(reconcileStreamStats(stats, { ...stats })).toBe(stats);
    expect(reconcileStreamStats(stats, { ...stats, delivery: 'ws' })).not.toBe(stats);
    expect(reconcileStreamStats(stats, { ...stats, routeKind: 'turn' })).not.toBe(stats);
  });
});

describe('PWA render-stability regression guards', () => {
  const pwaSrc = (rel: string) => path.resolve(process.cwd(), 'packages/pwa/src', rel);

  it('ImageLightbox never resets zoom/pan when onClose callback identity changes', async () => {
    const src = await fs.readFile(pwaSrc('components/ImageLightbox.tsx'), 'utf8');
    expect(src).toContain('onCloseRef');
    expect(src).not.toMatch(/\[\s*src\s*,\s*onClose\s*\]/);
  });

  it('BottomSheet never re-binds Escape listener on inline onClose changes', async () => {
    const src = await fs.readFile(pwaSrc('components/BottomSheet.tsx'), 'utf8');
    expect(src).toContain('onCloseRef');
    expect(src).not.toMatch(/\[\s*open\s*,\s*onClose\s*\]/);
  });

  it('TaskDetailView never wipes Edit Task form on background task object updates', async () => {
    const src = await fs.readFile(pwaSrc('components/TaskDetailView.tsx'), 'utf8');
    expect(src).not.toMatch(/\[\s*showEditSheet\s*,\s*task\s*\]/);
    expect(src).not.toMatch(/onSyncChat\s*\]/);
  });

  it('GeneralChat never resets polling timers on onSyncChat callback changes', async () => {
    const src = await fs.readFile(pwaSrc('components/GeneralChat.tsx'), 'utf8');
    expect(src).toContain('onSyncChatRef');
    expect(src).not.toMatch(/onSyncChat\s*\]/);
  });

  it('SystemPanel never re-fetches drilldowns or wipes config form on unstable onRefreshAudit', async () => {
    const src = await fs.readFile(pwaSrc('components/SystemPanel.tsx'), 'utf8');
    expect(src).toContain('onRefreshAuditRef');
    expect(src).not.toMatch(/\[\s*drilldown\s*,\s*onRefreshAudit\s*\]/);
  });

  it('LiveView never resets zoom/pan on targetWindow or screenBounds object identity refreshes', async () => {
    const src = await fs.readFile(pwaSrc('components/LiveView.tsx'), 'utf8');
    expect(src).not.toMatch(/\[\s*transport\s*,\s*vncConnected\s*,\s*mode\s*,\s*targetWindow\s*,\s*screenBounds\s*\]/);
    expect(src).toContain('reconcileStreamStats');
  });

  it('App.tsx passes stable callbacks to ImageLightbox, SystemPanel, GeneralChat, and TaskDetailView', async () => {
    const src = await fs.readFile(pwaSrc('App.tsx'), 'utf8');
    expect(src).toContain('onClose={handleCloseLightbox}');
    expect(src).toContain('onRefreshAudit={handleRefreshAudit}');
    expect(src).toContain('onSyncChat={handleSyncGeneralChat}');
    expect(src).toContain('onSyncChat={handleSyncTaskChat}');
    expect(src).toContain('EMPTY_MESSAGES');
    expect(src).toContain('EMPTY_QUEUE');
  });
});
