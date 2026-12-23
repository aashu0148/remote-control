import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  ControlManager,
  createStewardHost,
  KeepAwakeManager,
  loadRestorableControlState,
  MacKeepAwakeBackend,
  saveControlRuntimeState,
  type KeepAwakeBackend,
  type KeepAwakeSafetyEvent,
  type PowerThermalSample,
  type SleepLockHandle,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';

const execFileAsync = promisify(execFile);

class MockKeepAwakeBackend implements KeepAwakeBackend {
  public readonly platform = 'darwin';
  public helperInstalled = true;
  public runningGuard = false;
  public sample: PowerThermalSample = {
    lidClosed: false,
    thermalState: 'nominal',
    powerSource: 'ac',
    batteryPercent: 80,
    sleepDisabled: false,
  };

  public idleAcquireCount = 0;
  public idleReleaseCount = 0;
  public clamshellAcquireCount = 0;
  public clamshellReleaseCount = 0;
  public forceReleaseCount = 0;

  public activeIdleHandles = 0;
  public activeClamshellHandles = 0;
  public lastIdleUnexpectedExit?: (reason: string) => void;
  public lastClamshellUnexpectedExit?: (reason: string) => void;

  public async isClamshellHelperInstalled(): Promise<boolean> {
    return this.helperInstalled;
  }

  public async acquireIdleLock(_pid: number): Promise<SleepLockHandle> {
    this.idleAcquireCount += 1;
    this.activeIdleHandles += 1;
    let alive = true;
    const cbs: Array<(reason: string) => void> = [];
    this.lastIdleUnexpectedExit = (reason: string) => {
      if (!alive) return;
      alive = false;
      this.activeIdleHandles -= 1;
      for (const cb of cbs) cb(reason);
    };
    return {
      isAlive: () => alive,
      onUnexpectedExit: (cb) => {
        cbs.push(cb);
      },
      release: async () => {
        if (!alive) return;
        alive = false;
        this.activeIdleHandles -= 1;
        this.idleReleaseCount += 1;
      },
    };
  }

  public async acquireClamshellLock(_pid: number): Promise<SleepLockHandle> {
    if (!this.helperInstalled) {
      throw new Error('clamshell helper not installed');
    }
    this.clamshellAcquireCount += 1;
    this.activeClamshellHandles += 1;
    this.sample.sleepDisabled = true;
    let alive = true;
    const cbs: Array<(reason: string) => void> = [];
    this.lastClamshellUnexpectedExit = (reason: string) => {
      if (!alive) return;
      alive = false;
      this.activeClamshellHandles -= 1;
      this.sample.sleepDisabled = false;
      for (const cb of cbs) cb(reason);
    };
    return {
      isAlive: () => alive,
      onUnexpectedExit: (cb) => {
        cbs.push(cb);
      },
      release: async () => {
        if (!alive) return;
        alive = false;
        this.activeClamshellHandles -= 1;
        this.clamshellReleaseCount += 1;
        this.sample.sleepDisabled = false;
      },
    };
  }

  public async forceReleaseClamshell(): Promise<void> {
    this.forceReleaseCount += 1;
    this.sample.sleepDisabled = false;
  }

  public async hasRunningClamshellGuard(): Promise<boolean> {
    return this.runningGuard;
  }

  public async samplePowerAndThermal(): Promise<PowerThermalSample> {
    return { ...this.sample };
  }
}

async function reqJson<T>(
  baseUrl: string,
  reqPath: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: T }> {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      url,
      {
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as T });
          } catch {
            resolve({ status: res.statusCode ?? 0, body: text as unknown as T });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const tempDirs: string[] = [];
const hosts: StewardHostRuntime[] = [];

afterEach(async () => {
  while (hosts.length > 0) {
    const h = hosts.pop()!;
    await h.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true });
  }
});

describe('Keep-Awake Manager (Control Coupling, Crash Safety, Battery & Thermal Guard)', () => {
  it('defaults to when="tunnel": keeps Mac awake whenever Remote Tunnel is active even while paused or yielded, and releases when tunnel stops', async () => {
    const control = new ControlManager('paused', 60, { syntheticGraceMs: 0, handoffGraceMs: 0 });
    const backend = new MockKeepAwakeBackend();
    backend.helperInstalled = true;

    const ka = new KeepAwakeManager(
      control,
      {
        enabled: true,
        when: 'tunnel',
        allowLidClosed: true,
        minBatteryPercent: 10,
        releaseOnThermalSeriousLidClosed: true,
      },
      { backend, safetyPollMs: 0, helperRecheckMs: 0 },
    );

    await ka.start();
    // Tunnel off -> normal sleep
    expect(ka.getStatus().mode).toBe('off');
    expect(ka.getStatus().tunnelActive).toBe(false);
    expect(backend.activeIdleHandles).toBe(0);
    expect(backend.activeClamshellHandles).toBe(0);

    // Turning tunnel ON while Steward is still PAUSED -> keeps Mac awake immediately!
    await ka.setTunnelActive(true);
    expect(ka.getStatus().mode).toBe('full');
    expect(ka.getStatus().tunnelActive).toBe(true);
    expect(backend.activeIdleHandles).toBe(1);
    expect(backend.activeClamshellHandles).toBe(1);

    // Human touches Mac while tunnel is ON -> control stays active and Mac stays awake!
    control.resume('phone', 1000);
    control.updateIdleSeconds(0.5, 2000);
    await ka.syncNow();
    expect(control.getStatus().humanActive).toBe(false);
    expect(control.getStatus().effectiveActing).toBe(true);
    expect(ka.getStatus().mode).toBe('full');

    // Turning tunnel OFF -> immediately releases locks
    await ka.setTunnelActive(false);
    expect(ka.getStatus().mode).toBe('off');
    expect(backend.activeIdleHandles).toBe(0);
    expect(backend.activeClamshellHandles).toBe(0);

    // Switching to when="always" keeps Mac awake even with tunnel off and Steward paused
    control.pause('host');
    await ka.updateConfig({
      enabled: true,
      when: 'always',
      allowLidClosed: true,
      minBatteryPercent: 10,
      releaseOnThermalSeriousLidClosed: true,
    });
    expect(ka.getStatus().mode).toBe('full');
    expect(backend.activeIdleHandles).toBe(1);

    // Quitting Steward still releases immediately even in when="always"
    control.quit('host');
    await ka.dispose();
    expect(ka.getStatus().mode).toBe('off');
    expect(backend.activeIdleHandles).toBe(0);
    expect(backend.activeClamshellHandles).toBe(0);
  });

  it('acquires idle + clamshell locks strictly while effectiveActing=true when when="control" and releases only on explicit pause or quit', async () => {
    const control = new ControlManager('paused', 60, {
      syntheticGraceMs: 0,
      handoffGraceMs: 0,
    });
    const backend = new MockKeepAwakeBackend();
    backend.helperInstalled = true;

    const ka = new KeepAwakeManager(
      control,
      {
        enabled: true,
        when: 'control',
        allowLidClosed: true,
        minBatteryPercent: 10,
        releaseOnThermalSeriousLidClosed: true,
      },
      { backend, safetyPollMs: 0, helperRecheckMs: 0 },
    );

    await ka.start();
    expect(ka.getStatus().mode).toBe('off');
    expect(backend.activeIdleHandles).toBe(0);
    expect(backend.activeClamshellHandles).toBe(0);

    // Hand control to Steward -> acquires both idle + clamshell locks
    control.resume('phone', 1000);
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('full');
    expect(ka.getStatus().active).toBe(true);
    expect(ka.getStatus().idleAssertionActive).toBe(true);
    expect(ka.getStatus().lidClosedAssertionActive).toBe(true);
    expect(backend.activeIdleHandles).toBe(1);
    expect(backend.activeClamshellHandles).toBe(1);

    // Physical human input at Mac MUST NOT flip control or release keep-awake locks
    control.updateIdleSeconds(0.5, 2000);
    await ka.syncNow();
    expect(control.getStatus().humanActive).toBe(false);
    expect(control.getStatus().effectiveActing).toBe(true);
    expect(ka.getStatus().mode).toBe('full');
    expect(backend.activeIdleHandles).toBe(1);
    expect(backend.activeClamshellHandles).toBe(1);

    // User explicitly pauses Steward -> releases immediately
    control.pause('host');
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('off');
    expect(backend.activeIdleHandles).toBe(0);
    expect(backend.activeClamshellHandles).toBe(0);

    // Resume then quit -> releases cleanly and never re-acquires
    control.resume('phone', 80_000);
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('full');

    control.quit('host');
    await ka.dispose();
    expect(ka.getStatus().mode).toBe('off');
    expect(backend.activeIdleHandles).toBe(0);
    expect(backend.activeClamshellHandles).toBe(0);
  });

  it('degrades gracefully to idle_only when clamshell helper is not installed and upgrades to full on recheckHelper', async () => {
    const control = new ControlManager('active', 60, { syntheticGraceMs: 0, handoffGraceMs: 0 });
    const backend = new MockKeepAwakeBackend();
    backend.helperInstalled = false;

    const ka = new KeepAwakeManager(
      control,
      {
        enabled: true,
        when: 'control',
        allowLidClosed: true,
        minBatteryPercent: 10,
        releaseOnThermalSeriousLidClosed: true,
      },
      { backend, safetyPollMs: 0, helperRecheckMs: 0 },
    );

    await ka.start();
    expect(ka.getStatus().mode).toBe('idle_only');
    expect(ka.getStatus().idleAssertionActive).toBe(true);
    expect(ka.getStatus().lidClosedAssertionActive).toBe(false);
    expect(ka.getStatus().clamshellHelperInstalled).toBe(false);

    // User completes one-time admin install -> recheckHelper upgrades immediately to full
    backend.helperInstalled = true;
    await ka.recheckHelper();
    expect(ka.getStatus().mode).toBe('full');
    expect(ka.getStatus().lidClosedAssertionActive).toBe(true);
    expect(ka.getStatus().clamshellHelperInstalled).toBe(true);

    // Turning off allowLidClosed drops back to idle_only without dropping idle assertion
    await ka.updateConfig({
      enabled: true,
      when: 'control',
      allowLidClosed: false,
      minBatteryPercent: 10,
      releaseOnThermalSeriousLidClosed: true,
    });
    expect(ka.getStatus().mode).toBe('idle_only');
    expect(backend.activeIdleHandles).toBe(1);
    expect(backend.activeClamshellHandles).toBe(0);

    // Turning off keepAwake completely releases idle lock too
    await ka.updateConfig({
      enabled: false,
      when: 'control',
      allowLidClosed: false,
      minBatteryPercent: 10,
      releaseOnThermalSeriousLidClosed: true,
    });
    expect(ka.getStatus().mode).toBe('off');
    expect(backend.activeIdleHandles).toBe(0);

    await ka.dispose();
  });

  it('cleans up orphaned SleepDisabled=1 on startup only when no live sleep-guard process exists', async () => {
    const control = new ControlManager('paused', 60);
    const backend = new MockKeepAwakeBackend();
    backend.helperInstalled = true;
    backend.sample.sleepDisabled = true;
    backend.runningGuard = false;

    const ka = new KeepAwakeManager(
      control,
      {
        enabled: true,
        when: 'control',
        allowLidClosed: true,
        minBatteryPercent: 10,
        releaseOnThermalSeriousLidClosed: true,
      },
      { backend, safetyPollMs: 0, helperRecheckMs: 0 },
    );

    await ka.start();
    expect(backend.forceReleaseCount).toBe(1);
    expect(backend.sample.sleepDisabled).toBe(false);
    await ka.dispose();

    // If another Steward instance actively owns a live guard, do NOT force release
    const backend2 = new MockKeepAwakeBackend();
    backend2.helperInstalled = true;
    backend2.sample.sleepDisabled = true;
    backend2.runningGuard = true;
    const ka2 = new KeepAwakeManager(
      control,
      {
        enabled: true,
        when: 'control',
        allowLidClosed: true,
        minBatteryPercent: 10,
        releaseOnThermalSeriousLidClosed: true,
      },
      { backend: backend2, safetyPollMs: 0, helperRecheckMs: 0 },
    );
    await ka2.start();
    expect(backend2.forceReleaseCount).toBe(0);
    await ka2.dispose();
  });

  it('releases lock & notifies on low battery (<= 10% on battery) with hysteresis recovery on AC or >= 15%', async () => {
    const control = new ControlManager('active', 60);
    const backend = new MockKeepAwakeBackend();
    backend.helperInstalled = true;
    backend.sample = {
      lidClosed: true,
      thermalState: 'nominal',
      powerSource: 'battery',
      batteryPercent: 25,
      sleepDisabled: false,
    };

    const safetyEvents: KeepAwakeSafetyEvent[] = [];
    const ka = new KeepAwakeManager(
      control,
      {
        enabled: true,
        when: 'control',
        allowLidClosed: true,
        minBatteryPercent: 10,
        releaseOnThermalSeriousLidClosed: true,
      },
      { backend, safetyPollMs: 0, helperRecheckMs: 0 },
    );
    ka.on('safety_release', (ev: KeepAwakeSafetyEvent) => safetyEvents.push(ev));

    await ka.start();
    expect(ka.getStatus().mode).toBe('full');

    // Plugged in at 8% is safe (AC power)
    backend.sample = { ...backend.sample, powerSource: 'ac', batteryPercent: 8 };
    await ka.pollSafetyNow();
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('full');
    expect(safetyEvents).toHaveLength(0);

    // Unplugged at 9% -> trips low_battery safety, releases locks, notifies once
    backend.sample = { ...backend.sample, powerSource: 'battery', batteryPercent: 9 };
    await ka.pollSafetyNow();
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('safety_released');
    expect(ka.getStatus().safetyReason).toBe('low_battery');
    expect(backend.activeIdleHandles).toBe(0);
    expect(backend.activeClamshellHandles).toBe(0);
    expect(safetyEvents).toHaveLength(1);
    expect(safetyEvents[0].reason).toBe('low_battery');

    // Repeated ticks at 9% / 12% stay latched (hysteresis) and do NOT spam notifications
    backend.sample = { ...backend.sample, powerSource: 'battery', batteryPercent: 12 };
    await ka.pollSafetyNow();
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('safety_released');
    expect(safetyEvents).toHaveLength(1);

    // Plugging into AC clears latch and re-acquires keep-awake
    backend.sample = { ...backend.sample, powerSource: 'ac', batteryPercent: 12 };
    await ka.pollSafetyNow();
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('full');
    expect(ka.getStatus().safetyReason).toBeNull();
    expect(backend.activeIdleHandles).toBe(1);
    expect(backend.activeClamshellHandles).toBe(1);

    await ka.dispose();
  });

  it('releases lock & notifies when overheating with lid closed (serious sustained or critical immediate) and recovers when cool', async () => {
    const control = new ControlManager('active', 60);
    const backend = new MockKeepAwakeBackend();
    backend.helperInstalled = true;

    const safetyEvents: KeepAwakeSafetyEvent[] = [];
    const ka = new KeepAwakeManager(
      control,
      {
        enabled: true,
        when: 'control',
        allowLidClosed: true,
        minBatteryPercent: 10,
        releaseOnThermalSeriousLidClosed: true,
      },
      { backend, safetyPollMs: 0, helperRecheckMs: 0, seriousThermalSamplesThreshold: 2 },
    );
    ka.on('safety_release', (ev: KeepAwakeSafetyEvent) => safetyEvents.push(ev));

    await ka.start();
    expect(ka.getStatus().mode).toBe('full');

    // Lid OPEN + serious -> does NOT trip
    backend.sample = { ...backend.sample, lidClosed: false, thermalState: 'serious' };
    await ka.pollSafetyNow();
    await ka.pollSafetyNow();
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('full');
    expect(safetyEvents).toHaveLength(0);

    // Lid CLOSED + serious (1st sample) -> wait for sustained sample
    backend.sample = { ...backend.sample, lidClosed: true, thermalState: 'serious' };
    await ka.pollSafetyNow();
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('full');

    // Lid CLOSED + serious (2nd consecutive sample) -> trips thermal_lid_closed, releases locks, notifies
    await ka.pollSafetyNow();
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('safety_released');
    expect(ka.getStatus().safetyReason).toBe('thermal_lid_closed');
    expect(backend.activeIdleHandles).toBe(0);
    expect(backend.activeClamshellHandles).toBe(0);
    expect(safetyEvents).toHaveLength(1);
    expect(safetyEvents[0].reason).toBe('thermal_lid_closed');

    // Stays latched while lid is still closed and thermal is fair
    backend.sample = { ...backend.sample, lidClosed: true, thermalState: 'fair' };
    await ka.pollSafetyNow();
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('safety_released');

    // Cools down to nominal -> clears latch and re-acquires
    backend.sample = { ...backend.sample, lidClosed: true, thermalState: 'nominal' };
    await ka.pollSafetyNow();
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('full');
    expect(ka.getStatus().safetyReason).toBeNull();

    // Critical thermal trips IMMEDIATELY even with lid open
    backend.sample = { ...backend.sample, lidClosed: false, thermalState: 'critical' };
    await ka.pollSafetyNow();
    await ka.syncNow();
    expect(ka.getStatus().mode).toBe('safety_released');
    expect(ka.getStatus().safetyReason).toBe('thermal_critical');
    expect(safetyEvents).toHaveLength(2);

    await ka.dispose();
  });

  it('exposes keep-awake state & settings over HTTP API, internal dashboard, and WebSocket events', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-ka-host-'));
    tempDirs.push(tmpHome);

    const backend = new MockKeepAwakeBackend();
    backend.helperInstalled = true;

    const host = await createStewardHost({
      homeDir: tmpHome,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
      keepAwakeBackend: backend,
    });
    hosts.push(host);
    const { url } = await host.listen();

    // Pair a phone session
    const pairRes = await reqJson<{ ok: boolean; token: string }>(url, '/api/auth/pair', 'POST', {
      code: host.auth.getPairingCode(),
      passcode: '123456',
    });
    expect(pairRes.status).toBe(200);
    const authHeader = { Authorization: `Bearer ${pairRes.body.token}` };
    const internalHeader = { 'x-steward-internal-token': host.internalToken };

    // Connect WebSocket to observe real-time keep_awake and notification events
    const wsEvents: Array<{ type: string; payload: any }> = [];
    const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/ws/events?token=${pairRes.body.token}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (data) => {
      wsEvents.push(JSON.parse(data.toString()));
    });

    // Initially tunnel is off -> keepAwake mode is off (default when="tunnel")
    const snap1 = await reqJson<{ keepAwake: { mode: string; enabled: boolean; when: string; tunnelActive: boolean } }>(
      url,
      '/api/snapshot',
      'GET',
      undefined,
      authHeader,
    );
    expect(snap1.status).toBe(200);
    expect(snap1.body.keepAwake.mode).toBe('off');
    expect(snap1.body.keepAwake.enabled).toBe(true);
    expect(snap1.body.keepAwake.when).toBe('tunnel');
    expect(snap1.body.keepAwake.tunnelActive).toBe(false);

    // Turn Remote Tunnel ON via internal endpoint -> keepAwake transitions to full even while paused!
    const resTunnelOn = await reqJson<{ mode: string; active: boolean; tunnelActive: boolean }>(
      url,
      '/internal/keep-awake/tunnel',
      'POST',
      { active: true },
      internalHeader,
    );
    expect(resTunnelOn.status).toBe(200);
    expect(resTunnelOn.body.mode).toBe('full');
    expect(resTunnelOn.body.tunnelActive).toBe(true);

    const kaActive = await reqJson<{ mode: string; active: boolean; lidClosedAssertionActive: boolean }>(
      url,
      '/api/keep-awake',
      'GET',
      undefined,
      authHeader,
    );
    expect(kaActive.body.mode).toBe('full');
    expect(kaActive.body.active).toBe(true);
    expect(kaActive.body.lidClosedAssertionActive).toBe(true);

    // Internal dashboard reflects same state
    const dash = await reqJson<{ keepAwake: { mode: string } }>(
      url,
      '/internal/dashboard',
      'GET',
      undefined,
      internalHeader,
    );
    expect(dash.status).toBe(200);
    expect(dash.body.keepAwake.mode).toBe('full');

    // Disable keep-awake via phone PATCH /api/config -> releases locks immediately
    const patchOff = await reqJson<{ keepAwake: { enabled: boolean } }>(
      url,
      '/api/config',
      'PATCH',
      { keepAwake: { enabled: false } },
      authHeader,
    );
    expect(patchOff.status).toBe(200);
    expect(patchOff.body.keepAwake.enabled).toBe(false);
    expect(host.keepAwake.getStatus().mode).toBe('off');
    expect(backend.activeIdleHandles).toBe(0);
    expect(backend.activeClamshellHandles).toBe(0);

    // Re-enable and simulate low battery safety release -> broadcasts keep_awake_safety notification & audit log
    await reqJson(url, '/api/config', 'PATCH', { keepAwake: { enabled: true } }, authHeader);
    expect(host.keepAwake.getStatus().mode).toBe('full');

    backend.sample = { ...backend.sample, powerSource: 'battery', batteryPercent: 7 };
    await host.keepAwake.pollSafetyNow();
    await host.keepAwake.syncNow();
    await new Promise((r) => setTimeout(r, 60));

    expect(wsEvents.some((e) => e.type === 'keep_awake' && e.payload.mode === 'safety_released')).toBe(true);
    expect(wsEvents.some((e) => e.type === 'notification' && e.payload.kind === 'keep_awake_safety')).toBe(true);

    const audit = await host.store.readAuditLog(20);
    expect(audit.some((a) => a.action === 'keep_awake_safety_release')).toBe(true);

    ws.close();
  });

  it('re-applies keep-awake after unexpected assertion exit, SleepDisabled drift, and wake from sleep', async () => {
    const control = new ControlManager('active', 60);
    const backend = new MockKeepAwakeBackend();
    backend.helperInstalled = true;

    let fakeNow = 1_000_000;
    const ka = new KeepAwakeManager(
      control,
      {
        enabled: true,
        when: 'control',
        allowLidClosed: true,
        minBatteryPercent: 10,
        releaseOnThermalSeriousLidClosed: true,
      },
      {
        backend,
        safetyPollMs: 0,
        helperRecheckMs: 0,
        unexpectedExitRetryMs: 25,
        wakeJumpThresholdMs: 15_000,
        nowFn: () => fakeNow,
      },
    );

    await ka.start();
    expect(ka.getStatus().mode).toBe('full');
    expect(backend.idleAcquireCount).toBe(1);
    expect(backend.clamshellAcquireCount).toBe(1);

    // 1. Unexpected caffeinate exit -> automatically self-heals via retry timer
    backend.lastIdleUnexpectedExit?.('signal_9');
    expect(backend.activeIdleHandles).toBe(0);
    await new Promise((r) => setTimeout(r, 80));
    await ka.syncNow();
    expect(backend.activeIdleHandles).toBe(1);
    expect(backend.idleAcquireCount).toBe(2);

    // 2. SleepDisabled drifts back to false -> pollSafetyNow detects drift and re-acquires clamshell guard
    backend.sample.sleepDisabled = false;
    fakeNow += 5_000;
    await ka.pollSafetyNow();
    expect(backend.clamshellAcquireCount).toBe(2);
    expect(backend.sample.sleepDisabled).toBe(true);
    expect(backend.activeClamshellHandles).toBe(1);

    // 3. System sleep/wake jump (+60s wall jump, powerd reset SleepDisabled=0) -> reasserts both locks
    backend.sample.sleepDisabled = false;
    fakeNow += 60_000;
    await ka.pollSafetyNow();
    expect(backend.idleAcquireCount).toBe(3);
    expect(backend.activeIdleHandles).toBe(1);
    expect(backend.clamshellAcquireCount).toBe(3);
    expect(backend.activeClamshellHandles).toBe(1);
    expect(backend.sample.sleepDisabled).toBe(true);

    await ka.dispose();
  });

  it('restores active control state and keep-awake across same-boot app restart/crash, but honors Pause, Quit, and real reboots', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-ka-restart-'));
    tempDirs.push(tmpHome);

    // 1. Start host (default startupState=paused), configure when="control" & activate Steward -> keep-awake full
    const backend1 = new MockKeepAwakeBackend();
    backend1.helperInstalled = true;
    const host1 = await createStewardHost({
      homeDir: tmpHome,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
      keepAwakeBackend: backend1,
    });
    hosts.push(host1);
    const { url: url1 } = await host1.listen();
    expect(host1.control.getStatus().state).toBe('paused');

    await reqJson(
      url1,
      '/internal/config',
      'PATCH',
      { keepAwake: { when: 'control' } },
      { 'x-steward-internal-token': host1.internalToken },
    );
    host1.control.resume('phone');
    await host1.keepAwake.syncNow();
    expect(host1.keepAwake.getStatus().mode).toBe('full');

    // Simulate app restart / crash (close host without explicit pause or quit)
    await host1.close();
    hosts.pop();
    expect(backend1.activeIdleHandles).toBe(0);
    expect(backend1.activeClamshellHandles).toBe(0);

    // 2. Restart host in same OS boot session -> automatically restores active + keep-awake!
    const backend2 = new MockKeepAwakeBackend();
    backend2.helperInstalled = true;
    const host2 = await createStewardHost({
      homeDir: tmpHome,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
      keepAwakeBackend: backend2,
    });
    hosts.push(host2);
    const { url: url2 } = await host2.listen();

    expect(host2.control.getStatus().state).toBe('active');
    expect(host2.control.getStatus().startupState).toBe('paused');
    expect(host2.keepAwake.getStatus().mode).toBe('full');
    expect(backend2.activeIdleHandles).toBe(1);
    expect(backend2.activeClamshellHandles).toBe(1);

    // Verify /internal/keep-awake/reassert endpoint works on wake
    backend2.sample.sleepDisabled = false;
    const reassertRes = await reqJson<{ mode: string; active: boolean }>(
      url2,
      '/internal/keep-awake/reassert',
      'POST',
      { reason: 'system_wake' },
      { 'x-steward-internal-token': host2.internalToken },
    );
    expect(reassertRes.status).toBe(200);
    expect(reassertRes.body.mode).toBe('full');
    expect(backend2.sample.sleepDisabled).toBe(true);

    // 3. Explicit Pause -> next restart stays paused
    host2.control.pause('host');
    await host2.keepAwake.syncNow();
    await host2.close();
    hosts.pop();

    const backend3 = new MockKeepAwakeBackend();
    const host3 = await createStewardHost({
      homeDir: tmpHome,
      port: 0,
      host: '127.0.0.1',
      disableBackgroundLoops: true,
      keepAwakeBackend: backend3,
    });
    hosts.push(host3);
    await host3.listen();
    expect(host3.control.getStatus().state).toBe('paused');
    expect(host3.keepAwake.getStatus().mode).toBe('off');

    // 4. Explicit Quit while active -> next launch honors startupState (paused)
    host3.control.resume('phone');
    host3.control.quit('host');
    await host3.close();
    hosts.pop();

    const afterQuit = loadRestorableControlState(path.join(tmpHome, '.control-runtime.json'), 'paused');
    expect(afterQuit.initialState).toBe('paused');
    expect(afterQuit.restoredFromSameBoot).toBe(false);

    // 5. Real OS reboot (different bootTimeSec) -> honors startupState (paused)
    saveControlRuntimeState(path.join(tmpHome, '.control-runtime.json'), 'active', false, 1_000_000);
    const afterReboot = loadRestorableControlState(path.join(tmpHome, '.control-runtime.json'), 'paused', 1_001_000);
    expect(afterReboot.initialState).toBe('paused');
    expect(afterReboot.restoredFromSameBoot).toBe(false);
  });

  if (process.platform === 'darwin') {
    it('real macOS smoke test: acquires & releases caffeinate -d -i -m -s -u -w <pid> (PreventUserIdleDisplaySleep) and probes power-state + steward-sleep-guard', async () => {
      const repoRoot = path.resolve(import.meta.dirname, '..');
      const backend = new MacKeepAwakeBackend({ repoRoot });

      // 1. Real caffeinate -d -i -m -s -u -w <pid> lock acquire + verify pmset assertions + release
      const lock = await backend.acquireIdleLock(process.pid);
      expect(lock.isAlive()).toBe(true);
      let assertions = '';
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const { stdout } = await execFileAsync('/usr/bin/pmset', ['-g', 'assertions']);
        assertions = stdout;
        if (/PreventUserIdleDisplaySleep\s+1/.test(assertions)) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(assertions).toMatch(/PreventUserIdleDisplaySleep\s+1/);
      expect(assertions).toMatch(/PreventUserIdleSystemSleep\s+1/);
      // caffeinate(8) defines -s as AC-only.
      const { stdout: power } = await execFileAsync('/usr/bin/pmset', ['-g', 'batt']);
      if (!power.includes('Battery Power')) expect(assertions).toMatch(/PreventSystemSleep\s+1/);
      expect(assertions).toMatch(/UserIsActive\s+1/);
      await lock.release();
      expect(lock.isAlive()).toBe(false);

      // 2. Real native power-state sample
      const sample = await backend.samplePowerAndThermal();
      expect(['nominal', 'fair', 'serious', 'critical', 'unknown']).toContain(sample.thermalState);
      expect(['ac', 'battery', 'unknown']).toContain(sample.powerSource);
      expect(typeof sample.sleepDisabled).toBe('boolean');

      // 3. Real steward-sleep-guard binary ping & status
      const guardBin = path.join(repoRoot, 'native', 'macos', 'bin', 'steward-sleep-guard');
      const { stdout: pingOut } = await execFileAsync(guardBin, ['ping']);
      expect(pingOut.trim()).toBe('ok');
      const { stdout: statusOut } = await execFileAsync(guardBin, ['status']);
      const parsed = JSON.parse(statusOut.trim()) as { sleepDisabled: boolean; lidClosed: boolean; thermalState: string };
      expect(typeof parsed.sleepDisabled).toBe('boolean');
      expect(typeof parsed.lidClosed).toBe('boolean');
      expect(['nominal', 'fair', 'serious', 'critical', 'unknown']).toContain(parsed.thermalState);
    });
  }
});
