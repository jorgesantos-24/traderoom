import { useEffect, useState, useSyncExternalStore } from 'react';
import type { BoostersResponse } from '@traderoom/shared';
import { api } from './api';

/**
 * The client's boosters, shared by the Booster panel and the order panel. Reloaded when the user
 * changes, after a purchase, and when the running booster ends.
 */
let state: BoostersResponse | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const subs = new Set<() => void>();

function set(next: BoostersResponse | null): void {
  state = next;
  for (const f of subs) f();
  clearTimeout(timer);
  if (next?.active) {
    const ms = Date.parse(next.active.endsAt) - Date.now();
    timer = setTimeout(() => void reloadBoosters(), Math.max(0, ms) + 500);
  }
}

export async function reloadBoosters(): Promise<void> {
  try {
    set(await api.boosters());
  } catch {
    /* kept as it was; the panel shows its own error on purchase */
  }
}

export const setBoosters = (next: BoostersResponse): void => set(next);
export const clearBoosters = (): void => set(null);

const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

export function useBoosters(): BoostersResponse | null {
  return useSyncExternalStore(subscribe, () => state);
}

/** Now, ticking every second while `on`. */
export function useTicking(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/** "59:37" or "1:02:05". */
export function clockLeft(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
