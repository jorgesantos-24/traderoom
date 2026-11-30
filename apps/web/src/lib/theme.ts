import { useSyncExternalStore } from 'react';

/**
 * Neon sunset (default) or the classic dark look, remembered on this device. `data-theme` on <html>
 * switches the CSS (see index.css); public/theme-init.js sets it before the first paint.
 */
export type Theme = 'neon' | 'classic';

export const THEME_KEY = 'traderoom:theme';

const PAGE_COLOR: Record<Theme, string> = { neon: '#150828', classic: '#12171e' };

/** Colours the canvas needs as plain values; up, down and warn match the CSS tokens. */
const CHART_COLORS = {
  neon: {
    grid: 'rgba(214,160,255,0.11)',
    border: '#4a2b73',
    separatorHover: 'rgba(255,95,162,0.4)',
    zoomArea: 'rgba(255,95,162,0.14)',
    text: '#e6d8f3',
    up: '#00b383',
    down: '#f0405a',
    warn: '#ffc24d',
  },
  classic: {
    grid: 'rgba(255,255,255,0.1)',
    border: '#242d3c',
    separatorHover: 'rgba(0,216,232,0.35)',
    zoomArea: 'rgba(0,216,232,0.12)',
    text: '#c4c6c9',
    up: '#00b535',
    down: '#d74a37',
    warn: '#f5a524',
  },
} as const;

const listeners = new Set<() => void>();

function read(): Theme {
  try {
    return localStorage.getItem(THEME_KEY) === 'classic' ? 'classic' : 'neon';
  } catch {
    return 'neon';
  }
}

let theme = read();

function apply(next: Theme): void {
  theme = next;
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = next;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', PAGE_COLOR[next]);
  }
  listeners.forEach((l) => l());
}

apply(theme);

// Another tab switched it.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === THEME_KEY || e.key === null) apply(read());
  });
}

export function getTheme(): Theme {
  return theme;
}

export function setTheme(next: Theme): void {
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // Private mode: only for this visit.
  }
  apply(next);
}

export function chartColors() {
  return CHART_COLORS[theme];
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTheme() {
  const current = useSyncExternalStore(subscribe, getTheme);
  return {
    theme: current,
    neon: current === 'neon',
    toggle: () => setTheme(theme === 'neon' ? 'classic' : 'neon'),
  };
}
