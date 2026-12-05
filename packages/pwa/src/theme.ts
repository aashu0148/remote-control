import { useSyncExternalStore } from 'react';

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'steward.theme';
export const LIGHT_THEME_COLOR = '#f4f6f9';
export const DARK_THEME_COLOR = '#06080c';

const listeners = new Set<() => void>();
let initialized = false;
let currentPreference: ThemePreference = 'system';
let currentResolved: ResolvedTheme = 'dark';

function isValidPreference(value: string | null): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

export function getStoredThemePreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (isValidPreference(raw)) return raw;
  } catch {
    // localStorage may be unavailable in restricted contexts
  }
  return 'system';
}

export function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'dark';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  return preference === 'system' ? getSystemTheme() : preference;
}

function updateDomTheme(resolved: ResolvedTheme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const isDark = resolved === 'dark';
  root.classList.toggle('dark', isDark);
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;

  const themeColor = isDark ? DARK_THEME_COLOR : LIGHT_THEME_COLOR;
  const metaTheme = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', themeColor);
  }

  const metaStatusBar = document.querySelector<HTMLMetaElement>(
    'meta[name="apple-mobile-web-app-status-bar-style"]',
  );
  if (metaStatusBar) {
    metaStatusBar.setAttribute('content', isDark ? 'black-translucent' : 'default');
  }
}

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function syncFromState(preference: ThemePreference): void {
  currentPreference = preference;
  currentResolved = resolveTheme(preference);
  updateDomTheme(currentResolved);
}

export function initTheme(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  syncFromState(getStoredThemePreference());

  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemChange = () => {
      if (currentPreference === 'system') {
        const nextResolved = getSystemTheme();
        if (nextResolved !== currentResolved) {
          currentResolved = nextResolved;
          updateDomTheme(currentResolved);
          emitChange();
        }
      }
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onSystemChange);
    } else if (typeof mq.addListener === 'function') {
      mq.addListener(onSystemChange);
    }
  }

  window.addEventListener('storage', (e) => {
    if (e.key !== THEME_STORAGE_KEY) return;
    const nextPref = isValidPreference(e.newValue) ? e.newValue : 'system';
    const nextResolved = resolveTheme(nextPref);
    if (nextPref !== currentPreference || nextResolved !== currentResolved) {
      currentPreference = nextPref;
      currentResolved = nextResolved;
      updateDomTheme(currentResolved);
      emitChange();
    }
  });
}

export function setThemePreference(preference: ThemePreference): void {
  initTheme();
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // ignore storage quota / privacy mode errors
  }
  const nextResolved = resolveTheme(preference);
  const changed = preference !== currentPreference || nextResolved !== currentResolved;
  currentPreference = preference;
  currentResolved = nextResolved;
  updateDomTheme(currentResolved);
  if (changed) {
    emitChange();
  }
}

function subscribe(listener: () => void): () => void {
  initTheme();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let cachedSnapshot: { preference: ThemePreference; resolved: ResolvedTheme } | null = null;

function getSnapshot(): { preference: ThemePreference; resolved: ResolvedTheme } {
  initTheme();
  if (
    !cachedSnapshot ||
    cachedSnapshot.preference !== currentPreference ||
    cachedSnapshot.resolved !== currentResolved
  ) {
    cachedSnapshot = { preference: currentPreference, resolved: currentResolved };
  }
  return cachedSnapshot;
}

export function useTheme(): {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (pref: ThemePreference) => void;
} {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return {
    preference: snap.preference,
    resolved: snap.resolved,
    setPreference: setThemePreference,
  };
}
