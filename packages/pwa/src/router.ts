import React, { createContext, useContext, useSyncExternalStore } from 'react';
import type { HostDrilldown } from './components/SystemPanel';

export type PrimaryTab = 'now' | 'tasks' | 'live' | 'chat' | 'host';
export type TasksSegment = 'active' | 'stale' | 'schedule' | 'done';
export type TaskWorkspaceTab = 'thread' | 'plan';
export type AuditActorFilter = 'all' | 'agent' | 'phone';
export type SkillsMemorySection = null | 'working' | 'projects' | 'review';
export type VsCodePanelOption = 'auto' | 'claude' | 'codex';
export type LiveQualityOption = 'auto' | 'saver' | 'balanced' | 'crisp';
export type LiveTransportOption = 'adaptive' | 'ws' | 'vnc' | 'snapshot';

export type SheetKind =
  | 'vitals'
  | 'theme'
  | 'open-app'
  | 'prompt-actions'
  | 'new-task'
  | 'new-reminder'
  | 'schedule-actions'
  | 'delete-schedule'
  | 'edit-task'
  | 'delete-task'
  | 'attach'
  | 'trace'
  | 'composer-menu'
  | 'task-picker'
  | 'window-actions'
  | 'window-switcher'
  | 'window-history'
  | 'close-window'
  | 'live-target'
  | 'live-quality'
  | 'live-speed'
  | 'vnc-password'
  | 'rollback-review'
  | 'delete-passkey'
  | 'delete-stt-model'
  | 'quit-host';

export type PageRoute =
  | { kind: 'now'; showBackground: boolean }
  | { kind: 'tasks'; segment: TasksSegment }
  | { kind: 'task'; taskId: string; tab: TaskWorkspaceTab }
  | { kind: 'chat'; contextTaskId: string | null }
  | { kind: 'window'; windowId: string; vsCodePanel: VsCodePanelOption }
  | {
      kind: 'live';
      windowId: string | null;
      modeOverride: 'desktop' | null;
      quality: LiveQualityOption;
      transport: LiveTransportOption;
    }
  | {
      kind: 'host';
      drilldown: HostDrilldown;
      auditFilter: AuditActorFilter;
      expandedMemory: SkillsMemorySection;
    };

export interface SheetState {
  kind: SheetKind;
  promptTaskId?: string;
  taskId?: string;
  scheduleId?: string;
  traceId?: string;
  traceMsgId?: string;
  passkeyId?: string;
  modelId?: string;
}

export interface LightboxRouteState {
  url: string;
  caption?: string;
}

export interface AppRoute {
  page: PageRoute;
  sheet: SheetState | null;
  lightbox: LightboxRouteState | null;
}

export interface StewardHistoryState {
  __steward: true;
  kind: 'guard' | 'entry';
  sessionId: string;
  depth: number;
  parentDepth: number;
  overlayLayer: 0 | 1 | 2;
  screenKey: string;
}

const VALID_HOST_DRILLDOWNS = new Set<NonNullable<HostDrilldown>>([
  'processes',
  'audit',
  'skills',
  'security',
  'config',
  'voice',
]);

const VALID_SHEETS = new Set<SheetKind>([
  'vitals',
  'theme',
  'open-app',
  'prompt-actions',
  'new-task',
  'new-reminder',
  'schedule-actions',
  'delete-schedule',
  'edit-task',
  'delete-task',
  'attach',
  'trace',
  'composer-menu',
  'task-picker',
  'window-actions',
  'window-switcher',
  'window-history',
  'close-window',
  'live-target',
  'live-quality',
  'live-speed',
  'vnc-password',
  'rollback-review',
  'delete-passkey',
  'delete-stt-model',
  'quit-host',
]);

function nonEmpty(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function parseTasksSegment(value: string | null): TasksSegment {
  if (value === 'stale' || value === 'schedule' || value === 'done') return value;
  return 'active';
}

function parseAuditFilter(value: string | null): AuditActorFilter {
  if (value === 'agent' || value === 'phone') return value;
  return 'all';
}

function parseMemorySection(value: string | null): SkillsMemorySection {
  if (value === 'working' || value === 'projects' || value === 'review') return value;
  return null;
}

function parseVsCodePanel(value: string | null): VsCodePanelOption {
  if (value === 'claude' || value === 'codex') return value;
  return 'auto';
}

function parseLiveQuality(value: string | null): LiveQualityOption {
  if (value === 'saver' || value === 'balanced' || value === 'crisp') return value;
  return 'auto';
}

function parseLiveTransport(value: string | null): LiveTransportOption {
  if (value === 'ws' || value === 'vnc' || value === 'snapshot') return value;
  return 'adaptive';
}

function parseSheet(params: URLSearchParams, page: PageRoute): SheetState | null {
  const raw = params.get('sheet');
  if (!raw || !VALID_SHEETS.has(raw as SheetKind)) return null;
  const kind = raw as SheetKind;

  switch (kind) {
    case 'prompt-actions': {
      const promptTaskId = nonEmpty(params.get('promptTask')) ?? undefined;
      if (page.kind !== 'task' && !promptTaskId) return null;
      return promptTaskId ? { kind, promptTaskId } : { kind };
    }
    case 'delete-task': {
      const taskId = nonEmpty(params.get('taskId')) ?? undefined;
      if (page.kind !== 'task' && !taskId) return null;
      return taskId ? { kind, taskId } : { kind };
    }
    case 'schedule-actions':
    case 'delete-schedule': {
      const scheduleId = nonEmpty(params.get('scheduleId'));
      if (!scheduleId) return null;
      return { kind, scheduleId };
    }
    case 'trace': {
      const traceId = nonEmpty(params.get('traceId'));
      if (!traceId) return null;
      const traceMsgId = nonEmpty(params.get('traceMsg')) ?? undefined;
      return traceMsgId ? { kind, traceId, traceMsgId } : { kind, traceId };
    }
    case 'delete-passkey': {
      const passkeyId = nonEmpty(params.get('passkeyId'));
      if (!passkeyId) return null;
      return { kind, passkeyId };
    }
    case 'delete-stt-model': {
      const modelId = nonEmpty(params.get('modelId'));
      if (!modelId) return null;
      return { kind, modelId };
    }
    default:
      return { kind };
  }
}

export function parseRoute(pathname: string, search = ''): AppRoute {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const rawSegments = pathname
    .split('/')
    .filter((s) => s.length > 0)
    .map(safeDecode);

  let page: PageRoute;

  // Backward-compatible legacy query links from push notifications: /?task=... or /?window=...
  const isRootPath = rawSegments.length === 0 || (rawSegments.length === 1 && rawSegments[0] === 'now');
  const legacyTaskId = isRootPath ? nonEmpty(params.get('task')) : null;
  const legacyWindowId = isRootPath ? nonEmpty(params.get('window')) : null;

  if (legacyTaskId) {
    page = { kind: 'task', taskId: legacyTaskId, tab: 'thread' };
  } else if (legacyWindowId) {
    page = { kind: 'window', windowId: legacyWindowId, vsCodePanel: parseVsCodePanel(params.get('panel')) };
  } else if (rawSegments.length === 0 || (rawSegments.length === 1 && rawSegments[0] === 'now')) {
    page = { kind: 'now', showBackground: params.get('bg') === '1' };
  } else if (rawSegments[0] === 'tasks') {
    if (rawSegments.length === 1) {
      page = { kind: 'tasks', segment: parseTasksSegment(params.get('view')) };
    } else {
      const taskId = rawSegments[1];
      const sub = rawSegments[2];
      const tab: TaskWorkspaceTab = sub === 'plan' ? 'plan' : 'thread';
      page = { kind: 'task', taskId, tab };
    }
  } else if (rawSegments[0] === 'chat' && rawSegments.length === 1) {
    page = { kind: 'chat', contextTaskId: nonEmpty(params.get('context')) };
  } else if (rawSegments[0] === 'windows' && rawSegments.length === 2) {
    page = {
      kind: 'window',
      windowId: rawSegments[1],
      vsCodePanel: parseVsCodePanel(params.get('panel')),
    };
  } else if (rawSegments[0] === 'live' && rawSegments.length <= 2) {
    const windowId = rawSegments.length === 2 ? rawSegments[1] : null;
    page = {
      kind: 'live',
      windowId,
      modeOverride: windowId && params.get('mode') === 'desktop' ? 'desktop' : null,
      quality: parseLiveQuality(params.get('quality')),
      transport: parseLiveTransport(params.get('transport')),
    };
  } else if (rawSegments[0] === 'host' && rawSegments.length <= 2) {
    const sub = rawSegments[1];
    if (!sub) {
      page = { kind: 'host', drilldown: null, auditFilter: 'all', expandedMemory: null };
    } else if (VALID_HOST_DRILLDOWNS.has(sub as NonNullable<HostDrilldown>)) {
      const drilldown = sub as NonNullable<HostDrilldown>;
      page = {
        kind: 'host',
        drilldown,
        auditFilter: drilldown === 'audit' ? parseAuditFilter(params.get('actor')) : 'all',
        expandedMemory: drilldown === 'skills' ? parseMemorySection(params.get('memory')) : null,
      };
    } else {
      page = { kind: 'host', drilldown: null, auditFilter: 'all', expandedMemory: null };
    }
  } else {
    page = { kind: 'now', showBackground: false };
  }

  const sheet = parseSheet(params, page);
  const lightboxUrl = nonEmpty(params.get('lightbox'));
  const lightboxCaption = nonEmpty(params.get('lightboxCaption')) ?? undefined;
  const lightbox = lightboxUrl ? { url: lightboxUrl, ...(lightboxCaption ? { caption: lightboxCaption } : {}) } : null;

  return { page, sheet, lightbox };
}

export function serializeRoute(route: AppRoute): string {
  const params = new URLSearchParams();
  let pathname: string;

  switch (route.page.kind) {
    case 'now':
      pathname = '/now';
      if (route.page.showBackground) params.set('bg', '1');
      break;
    case 'tasks':
      pathname = '/tasks';
      if (route.page.segment !== 'active') params.set('view', route.page.segment);
      break;
    case 'task':
      pathname =
        route.page.tab === 'plan'
          ? `/tasks/${encodeURIComponent(route.page.taskId)}/plan`
          : `/tasks/${encodeURIComponent(route.page.taskId)}`;
      break;
    case 'chat':
      pathname = '/chat';
      if (route.page.contextTaskId) params.set('context', route.page.contextTaskId);
      break;
    case 'window':
      pathname = `/windows/${encodeURIComponent(route.page.windowId)}`;
      if (route.page.vsCodePanel !== 'auto') params.set('panel', route.page.vsCodePanel);
      break;
    case 'live':
      pathname = route.page.windowId
        ? `/live/${encodeURIComponent(route.page.windowId)}`
        : '/live';
      if (route.page.windowId && route.page.modeOverride === 'desktop') params.set('mode', 'desktop');
      if (route.page.quality !== 'auto') params.set('quality', route.page.quality);
      if (route.page.transport !== 'adaptive') params.set('transport', route.page.transport);
      break;
    case 'host':
      pathname = route.page.drilldown ? `/host/${route.page.drilldown}` : '/host';
      if (route.page.drilldown === 'audit' && route.page.auditFilter !== 'all') {
        params.set('actor', route.page.auditFilter);
      }
      if (route.page.drilldown === 'skills' && route.page.expandedMemory) {
        params.set('memory', route.page.expandedMemory);
      }
      break;
  }

  if (route.sheet) {
    params.set('sheet', route.sheet.kind);
    if (route.sheet.promptTaskId) params.set('promptTask', route.sheet.promptTaskId);
    if (route.sheet.taskId) params.set('taskId', route.sheet.taskId);
    if (route.sheet.scheduleId) params.set('scheduleId', route.sheet.scheduleId);
    if (route.sheet.traceId) params.set('traceId', route.sheet.traceId);
    if (route.sheet.traceMsgId) params.set('traceMsg', route.sheet.traceMsgId);
    if (route.sheet.passkeyId) params.set('passkeyId', route.sheet.passkeyId);
    if (route.sheet.modelId) params.set('modelId', route.sheet.modelId);
  }

  if (route.lightbox) {
    params.set('lightbox', route.lightbox.url);
    if (route.lightbox.caption) params.set('lightboxCaption', route.lightbox.caption);
  }

  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

export function getScreenKey(page: PageRoute): string {
  switch (page.kind) {
    case 'now':
      return 'now';
    case 'tasks':
      return 'tasks';
    case 'task':
      return `task:${page.taskId}`;
    case 'chat':
      return 'chat';
    case 'window':
      return 'window';
    case 'live':
      return 'live';
    case 'host':
      return page.drilldown ? `host:${page.drilldown}` : 'host';
  }
}

export function getOverlayLayer(route: AppRoute): 0 | 1 | 2 {
  if (route.sheet && route.lightbox) return 2;
  if (route.sheet || route.lightbox) return 1;
  return 0;
}

export function getActiveTabForPage(page: PageRoute): PrimaryTab {
  switch (page.kind) {
    case 'now':
    case 'window':
      return 'now';
    case 'live':
      return 'live';
    case 'tasks':
    case 'task':
      return 'tasks';
    case 'chat':
      return 'chat';
    case 'host':
      return 'host';
  }
}

export function getParentPage(page: PageRoute): PageRoute | null {
  switch (page.kind) {
    case 'tasks':
      return page.segment !== 'active' ? { kind: 'tasks', segment: 'active' } : null;
    case 'task':
      return { kind: 'tasks', segment: 'active' };
    case 'window':
      return { kind: 'now', showBackground: false };
    case 'live':
      return { kind: 'now', showBackground: false };
    case 'host':
      return page.drilldown ? { kind: 'host', drilldown: null, auditFilter: 'all', expandedMemory: null } : null;
    default:
      return null;
  }
}

export function buildColdLoadChain(target: AppRoute): AppRoute[] {
  const chain: AppRoute[] = [];
  const basePage: AppRoute = { page: target.page, sheet: null, lightbox: null };
  const parent = getParentPage(target.page);

  if (parent) {
    chain.push({ page: parent, sheet: null, lightbox: null });
  }
  chain.push(basePage);

  if (target.sheet) {
    chain.push({ page: target.page, sheet: target.sheet, lightbox: null });
  }
  if (target.lightbox) {
    chain.push(target);
  }

  // Deduplicate adjacent identical serialized URLs
  const deduped: AppRoute[] = [];
  for (const item of chain) {
    const url = serializeRoute(item);
    if (deduped.length === 0 || serializeRoute(deduped[deduped.length - 1]) !== url) {
      deduped.push(item);
    }
  }
  return deduped;
}

export interface RouterWindowLike {
  location: {
    pathname: string;
    search: string;
  };
  history: {
    state: unknown;
    pushState: (data: unknown, unused: string, url?: string | URL | null) => void;
    replaceState: (data: unknown, unused: string, url?: string | URL | null) => void;
    back: () => void;
    forward: () => void;
    go: (delta?: number) => void;
  };
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => void;
}

function isStewardState(state: unknown): state is StewardHistoryState {
  return Boolean(
    state &&
      typeof state === 'object' &&
      (state as Partial<StewardHistoryState>).__steward === true &&
      typeof (state as Partial<StewardHistoryState>).depth === 'number' &&
      ((state as Partial<StewardHistoryState>).kind === 'guard' ||
        (state as Partial<StewardHistoryState>).kind === 'entry'),
  );
}

function createSessionId(): string {
  return `st_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export interface AppRouter {
  getRoute: () => AppRoute;
  getEphemeralLightboxUrl: () => string | null;
  subscribe: (listener: () => void) => () => void;
  navigatePage: (page: PageRoute, opts?: { replace?: boolean; preserveSheet?: boolean }) => void;
  updatePageMinor: (updater: (page: PageRoute) => PageRoute) => void;
  openSheet: (sheet: SheetState, opts?: { replace?: boolean }) => void;
  closeSheet: (opts?: { replace?: boolean }) => void;
  openLightbox: (url: string, caption?: string) => void;
  closeLightbox: (opts?: { replace?: boolean }) => void;
  goBackFromDetail: (fallbackPage: PageRoute) => void;
  resetTo: (page: PageRoute) => void;
  dispose: () => void;
}

export function createAppRouter(win: RouterWindowLike): AppRouter {
  const listeners = new Set<() => void>();
  let currentRoute: AppRoute = parseRoute(win.location.pathname, win.location.search);
  let currentState: StewardHistoryState;
  let ephemeralLightboxUrl: string | null = null;
  let guardNeedsGestureArming = false;
  let modifiedPageWhileSheetOpen = false;

  const makeEntryState = (
    route: AppRoute,
    depth: number,
    parentDepth: number,
    sessionId: string,
    kind: 'guard' | 'entry' = 'entry',
  ): StewardHistoryState => ({
    __steward: true,
    kind,
    sessionId,
    depth,
    parentDepth,
    overlayLayer: getOverlayLayer(route),
    screenKey: getScreenKey(route.page),
  });

  const emit = () => {
    for (const fn of listeners) fn();
  };

  // Initialize history stack: preserve real stack on refresh, seed guard + parent chain on cold load
  const existing = win.history.state;
  const rawLocationUrl = `${win.location.pathname}${win.location.search}`;

  if (isStewardState(existing)) {
    const canonicalUrl = serializeRoute(currentRoute);
    if (existing.kind === 'guard') {
      const nextState = makeEntryState(currentRoute, existing.depth + 1, 0, existing.sessionId, 'entry');
      win.history.pushState(nextState, '', canonicalUrl);
      currentState = nextState;
    } else {
      currentState = {
        ...existing,
        overlayLayer: getOverlayLayer(currentRoute),
        screenKey: getScreenKey(currentRoute.page),
      };
      if (canonicalUrl !== rawLocationUrl) {
        win.history.replaceState(currentState, '', canonicalUrl);
      }
    }
  } else {
    const sessionId = createSessionId();
    const chain = buildColdLoadChain(currentRoute);
    const rootRoute = chain[0];
    const rootUrl = serializeRoute(rootRoute);

    // Seed root guard at depth 0 so Back on the first in-app screen stays inside Steward
    const guardState = makeEntryState(rootRoute, 0, 0, sessionId, 'guard');
    win.history.replaceState(guardState, '', rootUrl);

    let prevState: StewardHistoryState = guardState;
    for (let i = 0; i < chain.length; i += 1) {
      const stepRoute = chain[i];
      const stepUrl = serializeRoute(stepRoute);
      const stepScreenKey = getScreenKey(stepRoute.page);
      const stepParentDepth =
        i === 0
          ? 0
          : stepScreenKey === prevState.screenKey
            ? prevState.parentDepth
            : prevState.depth;
      const entryState = makeEntryState(stepRoute, i + 1, stepParentDepth, sessionId, 'entry');
      win.history.pushState(entryState, '', stepUrl);
      prevState = entryState;
    }
    currentState = prevState;
    // On Chrome, a cold-load pushState without user gesture may mark depth 0 skippable;
    // re-arm the guard once a user gesture occurs while on depth 1.
    guardNeedsGestureArming = chain.length === 1;
  }

  const armGuardOnGesture = () => {
    if (!guardNeedsGestureArming) return;
    guardNeedsGestureArming = false;
    if (currentState.depth !== 1 || currentState.kind !== 'entry') return;
    const url = serializeRoute(currentRoute);
    const gesturedGuard = makeEntryState(currentRoute, 1, 0, currentState.sessionId, 'guard');
    win.history.replaceState(gesturedGuard, '', url);
    const entry = makeEntryState(currentRoute, 2, 0, currentState.sessionId, 'entry');
    win.history.pushState(entry, '', url);
    currentState = entry;
  };

  const onFirstUserGesture = () => {
    armGuardOnGesture();
  };

  win.addEventListener('pointerdown', onFirstUserGesture, { capture: true, passive: true });
  win.addEventListener('keydown', onFirstUserGesture, { capture: true, passive: true });

  const onPopState = (ev: Event) => {
    const popEv = ev as PopStateEvent;
    const state = popEv.state;

    if (isStewardState(state) && state.kind === 'guard') {
      // User pressed Back on the first in-app screen: stay inside the app!
      win.history.forward();
      return;
    }

    const nextRoute = parseRoute(win.location.pathname, win.location.search);
    if (!nextRoute.lightbox || nextRoute.lightbox.url !== 'local') {
      ephemeralLightboxUrl = null;
    }

    if (isStewardState(state)) {
      currentState = {
        ...state,
        overlayLayer: getOverlayLayer(nextRoute),
        screenKey: getScreenKey(nextRoute.page),
      };
    } else {
      const sessionId = currentState.sessionId;
      currentState = makeEntryState(nextRoute, Math.max(1, currentState.depth), 0, sessionId, 'entry');
      win.history.replaceState(currentState, '', serializeRoute(nextRoute));
    }

    currentRoute = nextRoute;
    modifiedPageWhileSheetOpen = false;
    emit();
  };

  win.addEventListener('popstate', onPopState);

  const commit = (nextRoute: AppRoute, mode: 'push' | 'replace', customParentDepth?: number) => {
    const prevUrl = serializeRoute(currentRoute);
    const nextUrl = serializeRoute(nextRoute);
    if (nextUrl === prevUrl && mode === 'push') {
      return;
    }

    if (mode === 'push') {
      armGuardOnGesture();
    }

    const nextScreenKey = getScreenKey(nextRoute.page);
    let nextDepth = currentState.depth;
    let nextParentDepth = currentState.parentDepth;

    if (mode === 'push') {
      nextDepth = currentState.depth + 1;
      if (customParentDepth !== undefined) {
        nextParentDepth = customParentDepth;
      } else if (nextScreenKey !== currentState.screenKey) {
        nextParentDepth = currentState.depth;
      } else {
        nextParentDepth = currentState.parentDepth;
      }
    } else if (customParentDepth !== undefined) {
      nextParentDepth = customParentDepth;
    } else if (nextScreenKey !== currentState.screenKey && currentState.overlayLayer > 0) {
      // Replacing an open sheet with a new destination page keeps parent pointing before the sheet
      nextParentDepth = Math.max(1, currentState.depth - 1);
    }

    const nextState = makeEntryState(nextRoute, nextDepth, nextParentDepth, currentState.sessionId, 'entry');
    if (mode === 'push') {
      win.history.pushState(nextState, '', nextUrl);
    } else {
      win.history.replaceState(nextState, '', nextUrl);
    }

    if (!nextRoute.lightbox || nextRoute.lightbox.url !== 'local') {
      ephemeralLightboxUrl = null;
    }
    currentRoute = nextRoute;
    currentState = nextState;
    emit();
  };

  const navigatePage = (page: PageRoute, opts?: { replace?: boolean; preserveSheet?: boolean }) => {
    const nextRoute: AppRoute = {
      page,
      sheet: opts?.preserveSheet ? currentRoute.sheet : null,
      lightbox: null,
    };

    // If navigating from inside an open sheet:
    // - If destination equals the underlying page (without sheet), simply close the sheet cleanly.
    // - Otherwise replace the sheet entry so Back returns to the previous page, not the dismissed sheet.
    if (!opts?.replace && !opts?.preserveSheet && currentRoute.sheet && !currentRoute.lightbox) {
      const underlyingUrl = serializeRoute({ page: currentRoute.page, sheet: null, lightbox: null });
      const targetUrl = serializeRoute(nextRoute);
      if (underlyingUrl === targetUrl) {
        closeSheet();
        return;
      }
      // Keep parentDepth aligned when switching windows inside WindowDetail
      const sameScreenGroup = getScreenKey(page) === currentState.screenKey;
      commit(nextRoute, 'replace', sameScreenGroup ? currentState.parentDepth : Math.max(1, currentState.depth - 1));
      return;
    }

    commit(nextRoute, opts?.replace ? 'replace' : 'push');
  };

  const updatePageMinor = (updater: (page: PageRoute) => PageRoute) => {
    const nextPage = updater(currentRoute.page);
    const nextRoute: AppRoute = {
      ...currentRoute,
      page: nextPage,
    };
    if (serializeRoute(nextRoute) === serializeRoute(currentRoute)) return;
    if (currentRoute.sheet) {
      modifiedPageWhileSheetOpen = true;
    }
    commit(nextRoute, 'replace');
  };

  const openSheet = (sheet: SheetState, opts?: { replace?: boolean }) => {
    const nextRoute: AppRoute = {
      page: currentRoute.page,
      sheet,
      lightbox: null,
    };
    if (serializeRoute(nextRoute) === serializeRoute(currentRoute)) return;
    modifiedPageWhileSheetOpen = false;
    // Replacing an existing sheet (e.g. menu -> attach, action sheet -> confirm sheet)
    // keeps Back cleanly dismissing to the page underneath.
    const shouldReplace = opts?.replace ?? Boolean(currentRoute.sheet && !currentRoute.lightbox);
    commit(nextRoute, shouldReplace ? 'replace' : 'push');
  };

  const closeSheet = (opts?: { replace?: boolean }) => {
    if (!currentRoute.sheet) return;
    const preserveMinorEdits = modifiedPageWhileSheetOpen;
    modifiedPageWhileSheetOpen = false;
    if (
      !opts?.replace &&
      !preserveMinorEdits &&
      !currentRoute.lightbox &&
      currentState.overlayLayer === 1 &&
      currentState.depth > 1
    ) {
      win.history.back();
      return;
    }
    commit({ page: currentRoute.page, sheet: null, lightbox: currentRoute.lightbox }, 'replace');
  };

  const openLightbox = (url: string, caption?: string) => {
    const isEphemeral = url.startsWith('blob:') || url.startsWith('data:');
    ephemeralLightboxUrl = isEphemeral ? url : null;
    const lightbox: LightboxRouteState = {
      url: isEphemeral ? 'local' : url,
      ...(caption ? { caption } : {}),
    };
    const nextRoute: AppRoute = {
      ...currentRoute,
      lightbox,
    };
    if (serializeRoute(nextRoute) === serializeRoute(currentRoute)) return;
    commit(nextRoute, currentRoute.lightbox ? 'replace' : 'push');
  };

  const closeLightbox = (opts?: { replace?: boolean }) => {
    if (!currentRoute.lightbox) return;
    ephemeralLightboxUrl = null;
    const expectedLayer = currentRoute.sheet ? 2 : 1;
    if (!opts?.replace && currentState.overlayLayer === expectedLayer && currentState.depth > 1) {
      win.history.back();
      return;
    }
    commit({ ...currentRoute, lightbox: null }, 'replace');
  };

  const goBackFromDetail = (fallbackPage: PageRoute) => {
    const minRootDepth = guardNeedsGestureArming ? 1 : currentState.parentDepth >= 1 ? 1 : 0;
    if (currentState.parentDepth >= 1 && currentState.depth > currentState.parentDepth && minRootDepth >= 1) {
      const delta = currentState.depth - currentState.parentDepth;
      win.history.go(-delta);
      return;
    }
    if (currentState.depth > 1 && currentState.overlayLayer === 0) {
      win.history.back();
      return;
    }
    commit({ page: fallbackPage, sheet: null, lightbox: null }, 'replace', 0);
  };

  const resetTo = (page: PageRoute) => {
    commit({ page, sheet: null, lightbox: null }, 'replace', 0);
  };

  const dispose = () => {
    win.removeEventListener('popstate', onPopState);
    win.removeEventListener('pointerdown', onFirstUserGesture, { capture: true });
    win.removeEventListener('keydown', onFirstUserGesture, { capture: true });
    listeners.clear();
  };

  return {
    getRoute: () => currentRoute,
    getEphemeralLightboxUrl: () => ephemeralLightboxUrl,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    navigatePage,
    updatePageMinor,
    openSheet,
    closeSheet,
    openLightbox,
    closeLightbox,
    goBackFromDetail,
    resetTo,
    dispose,
  };
}

let defaultRouter: AppRouter | null = null;

export function getBrowserRouter(): AppRouter {
  if (!defaultRouter) {
    defaultRouter = createAppRouter(window);
  }
  return defaultRouter;
}

const RouterContext = createContext<AppRouter | null>(null);

export const RouterProvider: React.FC<{ router?: AppRouter; children: React.ReactNode }> = ({
  router,
  children,
}) => {
  const instance = router ?? getBrowserRouter();
  return React.createElement(RouterContext.Provider, { value: instance }, children);
};

export function useRouter(): AppRouter {
  const ctx = useContext(RouterContext);
  return ctx ?? getBrowserRouter();
}

export function useAppRoute(): AppRoute {
  const router = useRouter();
  return useSyncExternalStore(router.subscribe, router.getRoute, router.getRoute);
}
