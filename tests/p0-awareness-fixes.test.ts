import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { StructuredOutput, WindowEntry } from '@steward/shared';
import { WindowInventory, type WindowTransitionEvent } from '../packages/host/src/inventory.js';
import { ScriptRunner } from '../packages/host/src/scripts-runner.js';
import { createStewardHost, type StewardHostRuntime } from '../packages/host/src/server.js';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function pairAndGetCookie(host: StewardHostRuntime): Promise<string> {
  const code = host.auth.getPairingCode()!;
  const pairRes = await request(host.app)
    .post('/api/auth/pair')
    .send({ code, passcode: '1234' });
  expect(pairRes.status).toBe(200);
  const cookies = pairRes.headers['set-cookie'];
  return Array.isArray(cookies) ? cookies[0].split(';')[0] : String(cookies).split(';')[0];
}

function makeWindow(overrides: Partial<WindowEntry> = {}): WindowEntry {
  return {
    id: 'mac-225',
    app: 'Antigravity IDE',
    bundleId: 'com.google.antigravity',
    pid: 2645,
    title: 'game — Antigravity',
    bounds: { x: 0, y: 25, width: 1440, height: 875 },
    focused: true,
    onCurrentSpace: true,
    minimized: false,
    isAgentApp: true,
    agentKind: 'antigravity',
    status: 'idle',
    oneLineStatus: 'Idle',
    lastChangedAt: new Date(Date.now() - 60_000).toISOString(),
    readerSource: 'accessibility',
    needsAttention: false,
    ...overrides,
  };
}

function makeOutput(overrides: Partial<StructuredOutput> = {}): StructuredOutput {
  return {
    windowId: 'mac-225',
    app: 'Antigravity IDE',
    title: 'game — Antigravity',
    markdown: 'Done implementing sword combo.',
    rawText: 'Done implementing sword combo.',
    source: 'accessibility',
    capturedAt: new Date().toISOString(),
    status: 'idle',
    oneLineStatus: 'Idle',
    contentHash: 'hash-1',
    ...overrides,
  };
}

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop()!;
    await rt.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  vi.restoreAllMocks();
});

describe('P0 Awareness Fixes', () => {
  describe('P0-1: pending-recheck.ts — unbound task on a shared window must not auto-resolve or loop', () => {
    it('does not auto-resolve or loop an unbound task on a shared IDE window across repeated rechecks (working or idle)', async () => {
      const homeDir = await makeTempDir('steward-p0-recheck-');
      const host = await createStewardHost({
        homeDir,
        port: 0,
        host: '127.0.0.1',
        disableBackgroundLoops: true,
      });
      runtimes.push(host);
      host.control.resume('test');

      const sharedWin = makeWindow({
        id: 'mac-225',
        app: 'Antigravity IDE',
        status: 'working',
        oneLineStatus: 'Working on sibling chat',
        activeChatTitle: 'Sibling Feature Chat',
      });
      vi.spyOn(host.inventory, 'refresh').mockResolvedValue([sharedWin]);
      vi.spyOn(host.inventory, 'getWindows').mockReturnValue([sharedWin]);
      vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) =>
        id === sharedWin.id ? sharedWin : undefined,
      );
      vi.spyOn(host.inventory, 'getCachedOutput').mockReturnValue(
        makeOutput({
          windowId: sharedWin.id,
          status: 'waiting_for_input',
          chatTitle: 'Sibling Feature Chat',
          contentHash: 'hash-before',
        }),
      );

      // Active sibling task on the same shared IDE window
      await host.tasks.createTask({
        title: 'Sibling task on mac-225',
        objective: 'Work on sibling feature',
        windowId: sharedWin.id,
        windowApp: sharedWin.app,
        chatTitle: 'Sibling Feature Chat',
      });

      // Unbound task on the same shared IDE window (no chatTitle)
      const unboundTask = await host.tasks.createTask({
        title: 'Unbound sword task',
        objective: 'Check sword combat tweaks',
        windowId: sharedWin.id,
        windowApp: sharedWin.app,
      });

      host.tasks.setCallbacks({
        executeTaskCheck: async () => ({
          markdown: 'Which chat in Antigravity IDE belongs to this task?',
          directive: {
            decision: 'Pause for chat binding',
            actionTaken: 'Checked shared window',
            summary: 'Shared Antigravity IDE window has multiple tasks and no bound chat',
            progress: 40,
            status: 'waiting_user',
            userQuestion: {
              question: 'Which chat in this shared Antigravity IDE window belongs to this task?',
              multiSelect: false,
              allowCustom: true,
              options: [
                { id: 'chat-a', label: 'Sword Game Combat', recommended: true },
                { id: 'chat-b', label: 'Other chat' },
              ],
            },
          },
        }),
      });
      await host.tasks.runCheck(unboundTask.id, 'manual');
      expect(host.tasks.get(unboundTask.id)?.status).toBe('waiting_user');

      // Recheck #1: shared window reports 'working' (on another chat) -> MUST NOT auto-resolve
      vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue(
        makeOutput({
          windowId: sharedWin.id,
          status: 'working',
          oneLineStatus: 'Working on sibling chat',
          chatTitle: 'Sibling Feature Chat',
          contentHash: 'hash-working',
        }),
      );
      const r1 = await host.pendingRecheck.recheck({ scope: 'tasks', force: true });
      expect(r1.resolved).toHaveLength(0);
      expect(host.tasks.get(unboundTask.id)?.status).toBe('waiting_user');

      // Recheck #2: shared window settles to clean 'idle' with changed contentHash -> STILL MUST NOT auto-resolve
      vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue(
        makeOutput({
          windowId: sharedWin.id,
          status: 'idle',
          oneLineStatus: 'Idle',
          chatTitle: 'Sibling Feature Chat',
          contentHash: 'hash-idle-new',
        }),
      );
      const r2 = await host.pendingRecheck.recheck({ scope: 'tasks', force: true });
      expect(r2.resolved).toHaveLength(0);
      expect(host.tasks.get(unboundTask.id)?.status).toBe('waiting_user');

      // Recheck #3: repeated recheck on same state never loops or resolves
      const r3 = await host.pendingRecheck.recheck({ scope: 'tasks', force: true });
      expect(r3.resolved).toHaveLength(0);
      expect(host.tasks.get(unboundTask.id)?.status).toBe('waiting_user');
    });

    it('blocks auto-resolve for an unbound blocked task on a shared window even without a chat-binding question, while allowing a properly bound task to auto-resolve', async () => {
      const homeDir = await makeTempDir('steward-p0-recheck-blocked-');
      const host = await createStewardHost({
        homeDir,
        port: 0,
        host: '127.0.0.1',
        disableBackgroundLoops: true,
      });
      runtimes.push(host);
      host.control.resume('test');

      const sharedWin = makeWindow({
        id: 'mac-225',
        app: 'Antigravity IDE',
        status: 'waiting_for_input',
        oneLineStatus: 'Waiting for approval',
        activeChatTitle: 'Bound Feature Chat',
      });
      vi.spyOn(host.inventory, 'refresh').mockResolvedValue([sharedWin]);
      vi.spyOn(host.inventory, 'getWindows').mockReturnValue([sharedWin]);
      vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) =>
        id === sharedWin.id ? sharedWin : undefined,
      );
      const readOutputSpy = vi.spyOn(host.inventory, 'readWindowOutput').mockResolvedValue(
        makeOutput({
          windowId: sharedWin.id,
          status: 'waiting_for_input',
          oneLineStatus: 'Waiting for approval',
          chatTitle: 'Bound Feature Chat',
          waitingPrompt: 'Approve command?',
          contentHash: 'hash-waiting',
        }),
      );

      // First create unboundBlocked alone on mac-225 and runCheck so it enters genuine `blocked`
      // state with a non-chat-binding blocker; THEN add a bound sibling on the same window.
      const unboundBlocked = await host.tasks.createTask({
        title: 'Unbound blocked task',
        objective: 'Fix build error',
        windowId: sharedWin.id,
        windowApp: sharedWin.app,
      });

      vi.spyOn(host.relay, 'runIdeQuickAction').mockResolvedValue({
        ok: true,
        verified: true,
        selectedChat: 'Bound Feature Chat',
        availableChats: ['Bound Feature Chat'],
      } as never);

      host.tasks.setCallbacks({
        executeTaskCheck: async () => ({
          markdown: 'Antigravity IDE is waiting for approval.',
          directive: {
            decision: 'Wait for user approval',
            actionTaken: 'Read window',
            summary: 'Antigravity IDE is waiting for your confirmation',
            progress: 50,
            status: 'blocked',
            blocker: 'Antigravity IDE needs your permission to continue',
          },
        }),
      });
      await host.tasks.runCheck(unboundBlocked.id, 'manual');
      expect(host.tasks.get(unboundBlocked.id)?.status).toBe('blocked');

      // Now add a sibling task bound to "Bound Feature Chat" on the same shared window
      const boundTask = await host.tasks.createTask({
        title: 'Bound task on mac-225',
        objective: 'Finish feature tests',
        windowId: sharedWin.id,
        windowApp: sharedWin.app,
        chatTitle: 'Bound Feature Chat',
      });
      await host.tasks.runCheck(boundTask.id, 'manual');
      expect(host.tasks.get(boundTask.id)?.status).toBe('blocked');

      // Now the user unblocks Bound Feature Chat and the window starts working
      sharedWin.status = 'working';
      sharedWin.oneLineStatus = 'Running tests';
      readOutputSpy.mockResolvedValue(
        makeOutput({
          windowId: sharedWin.id,
          status: 'working',
          oneLineStatus: 'Running tests',
          chatTitle: 'Bound Feature Chat',
          contentHash: 'hash-running',
        }),
      );

      const res = await host.pendingRecheck.recheck({ scope: 'tasks', force: true });

      // Bound task matching the active chat CAN resume; unbound task on the shared window MUST stay blocked
      expect(res.resolved.map((r) => r.id)).toEqual([boundTask.id]);
      expect(host.tasks.get(boundTask.id)?.status).toBe('active');
      expect(host.tasks.get(unboundBlocked.id)?.status).toBe('blocked');
    });
  });

  describe('P0-2: inventory.ts — newly discovered window after restart must not be reported as working', () => {
    it('starts lastChanged at 0 (not now) and reports idle with zero working->idle transitions on first discovery and baseline read', async () => {
      const settledText = [
        'Conversation: Sword Game Cleanup',
        'I finished refactoring the melee hitbox and all 12 unit tests pass.',
        'Let me know what you would like to work on next.',
      ].join('\n');

      const fakeRunner = {
        runOsScript: vi.fn(async (scriptName: string) => {
          if (scriptName === 'list-windows') {
            return JSON.stringify([
              {
                id: 'mac-901',
                app: 'Antigravity IDE',
                bundleId: 'com.google.antigravity',
                pid: 4200,
                title: 'sword-game — Antigravity',
                x: 0,
                y: 25,
                width: 1440,
                height: 875,
                focused: true,
                onCurrentSpace: true,
                minimized: false,
                hidden: false,
              },
            ]);
          }
          if (scriptName === 'read-window') {
            return JSON.stringify({
              source: 'accessibility',
              text: settledText,
              windowTitle: 'sword-game — Antigravity',
            });
          }
          if (scriptName === 'inspect-ui') {
            return JSON.stringify({
              trusted: true,
              matchedWindow: true,
              windowTitle: 'sword-game — Antigravity',
              elements: [{ role: 'AXButton', title: 'Conversation: Sword Game Cleanup' }],
            });
          }
          return '';
        }),
      } as unknown as ScriptRunner;

      // Fresh WindowInventory instance simulates a host restart with empty in-memory maps
      const inventory = new WindowInventory(fakeRunner);
      const transitions: WindowTransitionEvent[] = [];
      inventory.on('transition', (ev: WindowTransitionEvent) => transitions.push(ev));

      // 1. Initial list-only discovery: must be 'idle' (never 'working') and lastChangedByWin must NOT be seeded to now
      const discovered = await inventory.refresh(false);
      expect(discovered).toHaveLength(1);
      expect(discovered[0].status).toBe('idle');
      const lastChangedMap = (inventory as unknown as { lastChangedByWin: Map<string, number> }).lastChangedByWin;
      expect(lastChangedMap.get('mac-901') ?? 0).toBe(0);

      // 2. First baseline output read right after restart: still 'idle', lastChanged still 0, zero transitions
      await inventory.refresh(true);
      const afterFirstRead = inventory.getWindow('mac-901');
      expect(afterFirstRead?.status).toBe('idle');
      expect(lastChangedMap.get('mac-901') ?? 0).toBe(0);
      expect(transitions).toHaveLength(0);

      // 3. Second baseline read with identical settled text: remains 'idle', still zero transitions
      await inventory.refresh(true);
      expect(inventory.getWindow('mac-901')?.status).toBe('idle');
      expect(transitions).toHaveLength(0);
    });
  });

  describe('P0-3: StewardHelper / WindowInventory — at most one window per app reports focused:true', () => {
    it('deduplicates multiple focused:true rows for the same app, preferring the visible on-current-space window', async () => {
      const fakeRunner = {
        runOsScript: vi.fn(async (scriptName: string) => {
          if (scriptName === 'list-windows') {
            return JSON.stringify([
              {
                id: 'mac-225',
                app: 'Antigravity IDE',
                bundleId: 'com.google.antigravity',
                pid: 2645,
                title: 'game — Antigravity',
                x: 0,
                y: 25,
                width: 1440,
                height: 875,
                focused: true,
                onCurrentSpace: false,
                minimized: false,
                hidden: false,
                spaceIndex: 1,
                activeSpaceIndex: 2,
              },
              {
                id: 'mac-3644',
                app: 'Antigravity IDE',
                bundleId: 'com.google.antigravity',
                pid: 2645,
                title: 'remote-control — Antigravity',
                x: 0,
                y: 25,
                width: 1440,
                height: 875,
                focused: true,
                onCurrentSpace: true,
                minimized: false,
                hidden: false,
                spaceIndex: 2,
                activeSpaceIndex: 2,
              },
              {
                id: 'mac-4100',
                app: 'Antigravity IDE',
                bundleId: 'com.google.antigravity',
                pid: 2645,
                title: 'docs — Antigravity',
                x: 0,
                y: 25,
                width: 1440,
                height: 875,
                focused: true,
                onCurrentSpace: true,
                minimized: true,
                hidden: false,
                spaceIndex: 2,
                activeSpaceIndex: 2,
              },
            ]);
          }
          return '';
        }),
      } as unknown as ScriptRunner;

      const inventory = new WindowInventory(fakeRunner);
      const wins = await inventory.refresh(false);

      const focusedWins = wins.filter((w) => w.focused);
      expect(focusedWins).toHaveLength(1);
      expect(focusedWins[0].id).toBe('mac-3644');

      // Also verify invariant per-app: at most one focused window for Antigravity IDE
      const focusedByApp = new Map<string, number>();
      for (const w of wins) {
        if (w.focused) {
          focusedByApp.set(w.app, (focusedByApp.get(w.app) ?? 0) + 1);
        }
      }
      for (const count of focusedByApp.values()) {
        expect(count).toBeLessThanOrEqual(1);
      }
    });

    it('ensures at most one focused:true window even when all duplicate focused rows are on the current Space or across apps', async () => {
      const fakeRunner = {
        runOsScript: vi.fn(async (scriptName: string) => {
          if (scriptName === 'list-windows') {
            return JSON.stringify([
              {
                id: 'mac-101',
                app: 'Antigravity IDE',
                pid: 2645,
                title: 'repo-a — Antigravity',
                x: 0,
                y: 25,
                width: 1200,
                height: 800,
                focused: true,
                onCurrentSpace: true,
              },
              {
                id: 'mac-102',
                app: 'Antigravity IDE',
                pid: 2645,
                title: 'repo-b — Antigravity',
                x: 100,
                y: 50,
                width: 1200,
                height: 800,
                focused: true,
                onCurrentSpace: true,
              },
              {
                id: 'mac-201',
                app: 'Cursor',
                pid: 3100,
                title: 'other — Cursor',
                x: 200,
                y: 60,
                width: 1200,
                height: 800,
                focused: true,
                onCurrentSpace: true,
              },
            ]);
          }
          return '';
        }),
      } as unknown as ScriptRunner;

      const inventory = new WindowInventory(fakeRunner);
      const wins = await inventory.refresh(false);

      const focusedWins = wins.filter((w) => w.focused);
      expect(focusedWins).toHaveLength(1);
      expect(focusedWins[0].id).toBe('mac-101');
    });
  });

  describe('P0-4: server.ts watchdog warn_agent_session — notification only, never types into or relays to any window', () => {
    it('emits a memory_alert notification and audit log entry while making zero relay or typing/script calls', async () => {
      const homeDir = await makeTempDir('steward-p0-watchdog-');
      const host = await createStewardHost({
        homeDir,
        port: 0,
        host: '127.0.0.1',
        disableBackgroundLoops: true,
      });
      runtimes.push(host);
      const { url } = await host.listen();
      host.control.resume('test');

      const cookie = await pairAndGetCookie(host);

      // Provide an active focused Antigravity IDE window that old buggy code would have tried to relay into
      const focusedWin = makeWindow({
        id: 'mac-225',
        app: 'Antigravity IDE',
        pid: 2645,
        focused: true,
      });
      vi.spyOn(host.inventory, 'getWindows').mockReturnValue([focusedWin]);
      vi.spyOn(host.inventory, 'getWindow').mockImplementation((id) =>
        id === focusedWin.id ? focusedWin : undefined,
      );

      // Spy on every relay/typing/script entry point to prove none are invoked
      const relayToWindowSpy = vi.spyOn(host.relay, 'relayToWindow');
      const runIdeQuickActionSpy = vi.spyOn(host.relay, 'runIdeQuickAction');
      const handTaskToWindowSpy = vi.spyOn(host.relay, 'handTaskToWindow');
      const focusWindowSpy = vi.spyOn(host.relay, 'focusWindow');
      const runOsScriptSpy = vi.spyOn(ScriptRunner.prototype, 'runOsScript');
      const pushSpy = vi.spyOn(host.push, 'send').mockResolvedValue(undefined);

      // Listen for the WS notification broadcast
      const wsUrl = url.replace(/^http/, 'ws') + '/ws/events';
      const receivedWsEvents: Array<{ type: string; payload?: Record<string, unknown> }> = [];
      const ws = new WebSocket(wsUrl, { headers: { Cookie: cookie } });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.on('message', (raw) => {
        try {
          receivedWsEvents.push(JSON.parse(String(raw)));
        } catch {
          // ignore
        }
      });

      const reason = 'Warn: 7% free memory (Antigravity IDE using 3.4 GB)';
      const res = await request(host.app)
        .post('/internal/guardian/report')
        .set('x-steward-internal-token', host.internalToken)
        .send({
          events: [
            {
              level: 'warn',
              action: 'warn_agent_session',
              processName: 'Antigravity IDE',
              pid: 2645,
              reason,
              timestamp: new Date().toISOString(),
            },
          ],
        });

      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);

      // Allow WS event delivery
      await new Promise((r) => setTimeout(r, 50));
      ws.close();

      // 1. Notification sent via WS + push + audit log
      const notifEvent = receivedWsEvents.find(
        (ev) => ev.type === 'notification' && ev.payload?.kind === 'memory_alert',
      );
      expect(notifEvent).toBeDefined();
      expect(notifEvent?.payload?.title).toBe('Memory Warning');
      expect(notifEvent?.payload?.body).toBe(reason);
      expect(pushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Memory Warning',
          body: reason,
        }),
      );

      const auditEntries = await host.store.readAuditLog(20);
      expect(
        auditEntries.some(
          (e) =>
            e.actor === 'watchdog' &&
            e.action === 'warn_agent_session' &&
            e.target === 'Antigravity IDE' &&
            e.summary === reason,
        ),
      ).toBe(true);

      // 2. NEVER types into, focuses, or relays to any window
      expect(relayToWindowSpy).not.toHaveBeenCalled();
      expect(runIdeQuickActionSpy).not.toHaveBeenCalled();
      expect(handTaskToWindowSpy).not.toHaveBeenCalled();
      expect(focusWindowSpy).not.toHaveBeenCalled();
      expect(runOsScriptSpy).not.toHaveBeenCalled();
    });
  });
});
