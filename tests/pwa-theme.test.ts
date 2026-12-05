import { beforeEach, describe, expect, it, vi } from 'vitest';

function createMockEnvironment(initialSystemDark: boolean, storedTheme: string | null = null) {
  let systemDark = initialSystemDark;
  const mqListeners = new Set<() => void>();
  const storageListeners = new Set<(ev: { key: string | null; newValue: string | null }) => void>();
  const store = new Map<string, string>();
  if (storedTheme !== null) store.set('steward.theme', storedTheme);

  const classes = new Set<string>();
  const metaTheme = {
    content: '#06080c',
    setAttribute(name: string, val: string) {
      if (name === 'content') this.content = val;
    },
  };
  const metaStatusBar = {
    content: 'black-translucent',
    setAttribute(name: string, val: string) {
      if (name === 'content') this.content = val;
    },
  };

  const documentElement = {
    classList: {
      toggle(cls: string, force?: boolean) {
        if (force === undefined) {
          if (classes.has(cls)) {
            classes.delete(cls);
            return false;
          }
          classes.add(cls);
          return true;
        }
        if (force) classes.add(cls);
        else classes.delete(cls);
        return force;
      },
      contains(cls: string) {
        return classes.has(cls);
      },
    },
    dataset: {} as Record<string, string>,
    style: { colorScheme: '' },
  };

  const mockDocument = {
    documentElement,
    querySelector(selector: string) {
      if (selector.includes('theme-color')) return metaTheme;
      if (selector.includes('apple-mobile-web-app-status-bar-style')) return metaStatusBar;
      return null;
    },
  };

  const mockWindow = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
    matchMedia: () => ({
      get matches() {
        return systemDark;
      },
      addEventListener: (_type: string, fn: () => void) => {
        mqListeners.add(fn);
      },
      removeEventListener: (_type: string, fn: () => void) => {
        mqListeners.delete(fn);
      },
    }),
    addEventListener: (type: string, fn: (ev: { key: string | null; newValue: string | null }) => void) => {
      if (type === 'storage') storageListeners.add(fn);
    },
  };

  vi.stubGlobal('window', mockWindow);
  vi.stubGlobal('document', mockDocument);

  return {
    store,
    documentElement,
    metaTheme,
    metaStatusBar,
    setSystemDark(next: boolean) {
      systemDark = next;
      for (const fn of mqListeners) fn();
    },
  };
}

describe('PWA theme manager (light / dark / follow system)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it('defaults to system preference and follows OS light/dark changes live', async () => {
    const env = createMockEnvironment(false);
    const theme = await import('../packages/pwa/src/theme');

    theme.initTheme();
    expect(theme.getStoredThemePreference()).toBe('system');
    expect(env.documentElement.classList.contains('dark')).toBe(false);
    expect(env.documentElement.dataset.theme).toBe('light');
    expect(env.documentElement.style.colorScheme).toBe('light');
    expect(env.metaTheme.content).toBe(theme.LIGHT_THEME_COLOR);
    expect(env.metaStatusBar.content).toBe('default');

    // OS switches to dark mode -> app follows automatically
    env.setSystemDark(true);
    expect(env.documentElement.classList.contains('dark')).toBe(true);
    expect(env.documentElement.dataset.theme).toBe('dark');
    expect(env.metaTheme.content).toBe(theme.DARK_THEME_COLOR);
    expect(env.metaStatusBar.content).toBe('black-translucent');
  });

  it('persists explicit light and dark selections and ignores OS changes when overridden', async () => {
    const env = createMockEnvironment(true);
    const theme = await import('../packages/pwa/src/theme');

    theme.initTheme();
    expect(env.documentElement.classList.contains('dark')).toBe(true);

    // Explicitly choose light mode for daylight outdoors
    theme.setThemePreference('light');
    expect(env.store.get(theme.THEME_STORAGE_KEY)).toBe('light');
    expect(env.documentElement.classList.contains('dark')).toBe(false);
    expect(env.documentElement.dataset.theme).toBe('light');
    expect(env.metaTheme.content).toBe(theme.LIGHT_THEME_COLOR);
    expect(env.metaStatusBar.content).toBe('default');

    // OS stays/toggles dark -> explicit light choice must stay light
    env.setSystemDark(true);
    expect(env.documentElement.classList.contains('dark')).toBe(false);

    // Explicitly switch to dark
    theme.setThemePreference('dark');
    expect(env.store.get(theme.THEME_STORAGE_KEY)).toBe('dark');
    expect(env.documentElement.classList.contains('dark')).toBe(true);
    expect(env.metaTheme.content).toBe(theme.DARK_THEME_COLOR);
    expect(env.metaStatusBar.content).toBe('black-translucent');

    // Switch back to system
    theme.setThemePreference('system');
    expect(env.store.get(theme.THEME_STORAGE_KEY)).toBe('system');
    env.setSystemDark(false);
    expect(env.documentElement.classList.contains('dark')).toBe(false);
  });

  it('restores saved light mode choice on boot even if OS is in dark mode', async () => {
    const env = createMockEnvironment(true, 'light');
    const theme = await import('../packages/pwa/src/theme');

    theme.initTheme();
    expect(theme.getStoredThemePreference()).toBe('light');
    expect(env.documentElement.classList.contains('dark')).toBe(false);
    expect(env.documentElement.dataset.theme).toBe('light');
    expect(env.metaTheme.content).toBe(theme.LIGHT_THEME_COLOR);
  });
});
