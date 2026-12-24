import { describe, expect, it } from 'vitest';
import {
  type RouterWindowLike,
  buildColdLoadChain,
  createAppRouter,
  getActiveTabForPage,
  parseRoute,
  serializeRoute,
} from '../packages/pwa/src/router';

interface MockHistoryEntry {
  url: string;
  state: unknown;
}

function createMockBrowserWindow(initialUrl: string, initialState: unknown = null) {
  const entries: MockHistoryEntry[] = [{ url: initialUrl, state: initialState }];
  let index = 0;
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

  const parseUrlParts = (url: string) => {
    const parsed = new URL(url, 'http://localhost:5173');
    return { pathname: parsed.pathname, search: parsed.search };
  };

  const dispatch = (type: string, ev: Record<string, unknown> = {}) => {
    const set = listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) {
      if (typeof listener === 'function') {
        listener(ev as unknown as Event);
      } else {
        listener.handleEvent(ev as unknown as Event);
      }
    }
  };

  const navigateDelta = (delta: number) => {
    const next = index + delta;
    if (next < 0 || next >= entries.length) return false;
    index = next;
    dispatch('popstate', { state: entries[index].state });
    return true;
  };

  const win: RouterWindowLike = {
    location: {
      get pathname() {
        return parseUrlParts(entries[index].url).pathname;
      },
      get search() {
        return parseUrlParts(entries[index].url).search;
      },
    },
    history: {
      get state() {
        return entries[index].state;
      },
      pushState(data, _unused, url) {
        const nextUrl = typeof url === 'string' ? url : entries[index].url;
        entries.splice(index + 1);
        entries.push({ url: nextUrl, state: data });
        index = entries.length - 1;
      },
      replaceState(data, _unused, url) {
        const nextUrl = typeof url === 'string' ? url : entries[index].url;
        entries[index] = { url: nextUrl, state: data };
      },
      back() {
        navigateDelta(-1);
      },
      forward() {
        navigateDelta(1);
      },
      go(delta = 0) {
        if (delta !== 0) navigateDelta(delta);
      },
    },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };

  return {
    win,
    entries,
    getIndex: () => index,
    getCurrentUrl: () => entries[index].url,
    pressBack: () => navigateDelta(-1),
    pressForward: () => navigateDelta(1),
    triggerPointerDown: () => dispatch('pointerdown'),
  };
}

describe('PWA URL route parsing and serialization', () => {
  it('parses and serializes every primary tab, detail view, section, and minor param', () => {
    const cases: Array<[string, string]> = [
      ['/', '/now'],
      ['/now', '/now'],
      ['/now?bg=1', '/now?bg=1'],
      ['/tasks', '/tasks'],
      ['/tasks?view=active', '/tasks'],
      ['/tasks?view=schedule', '/tasks?view=schedule'],
      ['/tasks?view=done', '/tasks?view=done'],
      ['/tasks/task_123', '/tasks/task_123'],
      ['/tasks/task_123/thread', '/tasks/task_123'],
      ['/tasks/task_123/plan', '/tasks/task_123/plan'],
      ['/chat', '/chat'],
      ['/chat?context=task_99', '/chat?context=task_99'],
      ['/windows/win_42', '/windows/win_42'],
      ['/windows/win_42?panel=claude', '/windows/win_42?panel=claude'],
      ['/windows/win_42?panel=auto', '/windows/win_42'],
      ['/live', '/live'],
      ['/live/win_42', '/live/win_42'],
      ['/live/win_42?mode=desktop&quality=crisp&transport=vnc', '/live/win_42?mode=desktop&quality=crisp&transport=vnc'],
      ['/live/win_42?transport=ws', '/live/win_42?transport=ws'],
      ['/host', '/host'],
      ['/host/processes', '/host/processes'],
      ['/host/audit', '/host/audit'],
      ['/host/audit?actor=agent', '/host/audit?actor=agent'],
      ['/host/skills?memory=projects', '/host/skills?memory=projects'],
      ['/host/security', '/host/security'],
      ['/host/voice', '/host/voice'],
      ['/host/config', '/host/config'],
      // Legacy push notification links
      ['/?task=task_abc', '/tasks/task_abc'],
      ['/?window=win_xyz', '/windows/win_xyz'],
      // Unknown paths fall back cleanly to /now
      ['/does/not/exist', '/now'],
    ];

    for (const [input, expected] of cases) {
      const parsedUrl = new URL(input, 'http://localhost');
      const route = parseRoute(parsedUrl.pathname, parsedUrl.search);
      expect(serializeRoute(route)).toBe(expected);
    }
  });

  it('parses and serializes sheets, target-bound dialogs, and stacked lightbox overlays', () => {
    const parsed = parseRoute(
      '/windows/win_1',
      '?sheet=window-history&lightbox=%2Fapi%2Fscreenshots%2Fshot.png&lightboxCaption=History',
    );
    expect(parsed.page).toEqual({ kind: 'window', windowId: 'win_1', vsCodePanel: 'auto' });
    expect(parsed.sheet).toEqual({ kind: 'window-history' });
    expect(parsed.lightbox).toEqual({
      url: '/api/screenshots/shot.png',
      caption: 'History',
    });
    expect(serializeRoute(parsed)).toBe(
      '/windows/win_1?sheet=window-history&lightbox=%2Fapi%2Fscreenshots%2Fshot.png&lightboxCaption=History',
    );

    // Target-bound sheets without required IDs are ignored
    expect(parseRoute('/tasks', '?sheet=schedule-actions').sheet).toBeNull();
    expect(parseRoute('/now', '?sheet=prompt-actions').sheet).toBeNull();
    expect(parseRoute('/tasks/task_1', '?sheet=prompt-actions').sheet).toEqual({ kind: 'prompt-actions' });
    expect(parseRoute('/host/security', '?sheet=delete-passkey&passkeyId=pk_1').sheet).toEqual({
      kind: 'delete-passkey',
      passkeyId: 'pk_1',
    });
  });

  it('builds logical ancestor chains for cold-loaded deep links', () => {
    const chain = buildColdLoadChain(
      parseRoute('/tasks/task_1/plan', '?sheet=edit-task&lightbox=%2Fapi%2Fmedia%2F1'),
    );
    expect(chain.map(serializeRoute)).toEqual([
      '/tasks',
      '/tasks/task_1/plan',
      '/tasks/task_1/plan?sheet=edit-task',
      '/tasks/task_1/plan?sheet=edit-task&lightbox=%2Fapi%2Fmedia%2F1',
    ]);
  });
});

describe('PWA AppRouter history navigation and Back trapping', () => {
  it('stays inside the app when pressing Back on the first in-app screen', () => {
    const env = createMockBrowserWindow('/');
    const router = createAppRouter(env.win);

    expect(env.getCurrentUrl()).toBe('/now');
    expect(router.getRoute().page).toEqual({ kind: 'now', showBackground: false });

    // Back on first screen hits guard and bounces back to /now
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/now');
    expect(router.getRoute().page).toEqual({ kind: 'now', showBackground: false });

    // Even after user gesture + repeated Back presses, stays in app
    env.triggerPointerDown();
    env.pressBack();
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/now');

    router.dispose();
  });

  it('pushes real history for navigation, replaces for minor state, and closes overlays before leaving page', () => {
    const env = createMockBrowserWindow('/now');
    const router = createAppRouter(env.win);
    env.triggerPointerDown();

    // Minor state uses replace (does not add a Back step)
    router.updatePageMinor((p) => (p.kind === 'now' ? { ...p, showBackground: true } : p));
    expect(env.getCurrentUrl()).toBe('/now?bg=1');

    // Navigate to Tasks -> Task Detail -> Plan -> Edit Sheet -> Lightbox
    router.navigatePage({ kind: 'tasks', segment: 'active' });
    expect(env.getCurrentUrl()).toBe('/tasks');

    router.navigatePage({ kind: 'task', taskId: 'task_1', tab: 'thread' });
    expect(env.getCurrentUrl()).toBe('/tasks/task_1');

    router.navigatePage({ kind: 'task', taskId: 'task_1', tab: 'plan' });
    expect(env.getCurrentUrl()).toBe('/tasks/task_1/plan');

    router.openSheet({ kind: 'edit-task' });
    expect(env.getCurrentUrl()).toBe('/tasks/task_1/plan?sheet=edit-task');

    router.openLightbox('/api/screenshots/1.png', 'Preview');
    expect(env.getCurrentUrl()).toBe(
      '/tasks/task_1/plan?sheet=edit-task&lightbox=%2Fapi%2Fscreenshots%2F1.png&lightboxCaption=Preview',
    );

    // Back #1 closes lightbox first
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/tasks/task_1/plan?sheet=edit-task');
    expect(router.getRoute().lightbox).toBeNull();
    expect(router.getRoute().sheet).toEqual({ kind: 'edit-task' });

    // Back #2 closes sheet before leaving page
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/tasks/task_1/plan');
    expect(router.getRoute().sheet).toBeNull();

    // Back #3 steps back to Thread tab
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/tasks/task_1');

    // Back #4 steps back to Tasks
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/tasks');

    // Back #5 steps back to Now (with minor bg=1 preserved)
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/now?bg=1');

    // Back #6 hits guard and stays in app
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/now?bg=1');

    router.dispose();
  });

  it('replaces sheet history when transitioning sheet -> sheet or sheet -> new destination', () => {
    const env = createMockBrowserWindow('/windows/win_1');
    const router = createAppRouter(env.win);
    env.triggerPointerDown();

    router.openSheet({ kind: 'window-actions' });
    expect(env.getCurrentUrl()).toBe('/windows/win_1?sheet=window-actions');

    // Transition from window-actions -> close-window replaces sheet entry
    router.openSheet({ kind: 'close-window' }, { replace: true });
    expect(env.getCurrentUrl()).toBe('/windows/win_1?sheet=close-window');

    // Pressing Back dismisses close-window straight to /windows/win_1 (never reopens window-actions)
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/windows/win_1');

    // Opening Window Switcher and picking win_2 replaces the switcher sheet with /windows/win_2
    router.openSheet({ kind: 'window-switcher' });
    router.navigatePage({ kind: 'window', windowId: 'win_2', vsCodePanel: 'auto' });
    expect(env.getCurrentUrl()).toBe('/windows/win_2');

    // Pressing Back goes directly to /windows/win_1 (not window-switcher)
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/windows/win_1');

    router.dispose();
  });

  it('preserves minor edits made while a sheet is open when closing the sheet', () => {
    const env = createMockBrowserWindow('/windows/win_1');
    const router = createAppRouter(env.win);

    router.openSheet({ kind: 'window-actions' });
    router.updatePageMinor((p) => (p.kind === 'window' ? { ...p, vsCodePanel: 'claude' } : p));
    expect(env.getCurrentUrl()).toBe('/windows/win_1?panel=claude&sheet=window-actions');

    router.closeSheet();
    expect(env.getCurrentUrl()).toBe('/windows/win_1?panel=claude');

    router.dispose();
  });

  it('steps cleanly out of intra-screen sub-tabs via goBackFromDetail even after reload', () => {
    const env = createMockBrowserWindow('/tasks');
    const router1 = createAppRouter(env.win);
    env.triggerPointerDown();

    router1.navigatePage({ kind: 'task', taskId: 'task_1', tab: 'thread' });
    router1.navigatePage({ kind: 'task', taskId: 'task_1', tab: 'plan' });
    expect(env.getCurrentUrl()).toBe('/tasks/task_1/plan');

    // Simulate page refresh preserving history.state
    router1.dispose();
    const router2 = createAppRouter(env.win);
    expect(env.getCurrentUrl()).toBe('/tasks/task_1/plan');

    // Clicking the in-app Back arrow jumps directly back to /tasks (skipping Thread tab)
    router2.goBackFromDetail({ kind: 'tasks', segment: 'active' });
    expect(env.getCurrentUrl()).toBe('/tasks');

    router2.dispose();
  });

  it('seeds cold-loaded deep links so Back steps up to parent and stops inside the app', () => {
    const env = createMockBrowserWindow('/host/skills?memory=working&sheet=rollback-review');
    const router = createAppRouter(env.win);

    expect(env.getCurrentUrl()).toBe('/host/skills?memory=working&sheet=rollback-review');

    // Back #1 closes sheet
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/host/skills?memory=working');

    // Back #2 steps up to /host
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/host');

    // Back #3 hits guard and stays on /host
    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/host');

    router.dispose();
  });

  it('handles ephemeral blob lightbox previews cleanly with Back', () => {
    const env = createMockBrowserWindow('/chat');
    const router = createAppRouter(env.win);

    router.openLightbox('blob:http://localhost/abc-123', 'Draft photo');
    expect(env.getCurrentUrl()).toBe('/chat?lightbox=local&lightboxCaption=Draft+photo');
    expect(router.getEphemeralLightboxUrl()).toBe('blob:http://localhost/abc-123');

    env.pressBack();
    expect(env.getCurrentUrl()).toBe('/chat');
    expect(router.getEphemeralLightboxUrl()).toBeNull();

    router.dispose();
  });
});

describe('Live tab', () => {
  it.each(['/live', '/live/win_42'])('selects Live on %s and keeps it selected under controls', (path) => {
    expect(getActiveTabForPage(parseRoute(path).page)).toBe('live');
    expect(getActiveTabForPage(parseRoute(path, '?sheet=live-quality').page)).toBe('live');
  });
});
