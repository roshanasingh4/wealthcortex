import { useCallback, useMemo, useSyncExternalStore } from 'react';

// The colour theme: 'system' (follow the device), 'light' or 'dark'. The choice is kept
// in localStorage and applied to <html data-theme> (always 'light' or 'dark'), which is
// what tokens.css keys its dark values on. index.html applies the same rule in an inline
// script before first paint; keep the storage key and values in step with it.
//
//   const { theme, resolved, setTheme } = useTheme();
//   setTheme('dark');
//
// The state lives outside React so that it works with or without <ThemeProvider> and
// every caller sees the same value.

export const THEME_KEY = 'wc_theme';
export const THEMES = ['system', 'light', 'dark'];

const listeners = new Set();
let current = null; // { theme, resolved }

function systemDark() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function readSaved() {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  } catch {
    return 'system';
  }
}

function resolve(theme) {
  return theme === 'dark' || (theme === 'system' && systemDark()) ? 'dark' : 'light';
}

function apply(next) {
  current = next;
  if (typeof document !== 'undefined') {
    document.documentElement.setAttribute('data-theme', next.resolved);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', next.resolved === 'dark' ? '#0a0a0a' : '#ffffff');
  }
  listeners.forEach((listener) => listener());
}

let watching = false;
function init() {
  if (current) return;
  const theme = readSaved();
  apply({ theme, resolved: resolve(theme) });
  if (!watching && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    watching = true;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      if (current && current.theme === 'system') apply({ theme: 'system', resolved: resolve('system') });
    };
    if (media.addEventListener) media.addEventListener('change', onChange);
    // Another tab changed the theme.
    window.addEventListener('storage', (e) => {
      if (e.key === THEME_KEY) {
        const next = readSaved();
        apply({ theme: next, resolved: resolve(next) });
      }
    });
  }
}

function getSnapshot() {
  init();
  return current;
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Sets and saves the theme: 'system' | 'light' | 'dark'. Usable outside React. */
export function setTheme(theme) {
  const next = THEMES.includes(theme) ? theme : 'system';
  try {
    if (next === 'system') window.localStorage.removeItem(THEME_KEY);
    else window.localStorage.setItem(THEME_KEY, next);
  } catch {
    // Not persisted; the choice still holds for this page load.
  }
  apply({ theme: next, resolved: resolve(next) });
}

/**
 * `{ theme, resolved, setTheme, toggle }`
 * theme     what the user chose: 'system' | 'light' | 'dark'
 * resolved  what is on screen: 'light' | 'dark'
 * toggle    switches between light and dark, starting from what is on screen
 */
export function useTheme() {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const toggle = useCallback(() => setTheme(current && current.resolved === 'dark' ? 'light' : 'dark'), []);
  return useMemo(() => ({ theme: state.theme, resolved: state.resolved, setTheme, toggle }), [state, toggle]);
}

/**
 * Mount once near the root (App.jsx does). It makes sure the saved theme is applied;
 * `useTheme()` also works without it, which keeps component tests simple.
 */
export function ThemeProvider({ children }) {
  useTheme();
  return children;
}
