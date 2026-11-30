import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function stubStorage(saved?: string) {
  const data = new Map<string, string>(saved === undefined ? [] : [['traderoom:theme', saved]]);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  });
  return data;
}

beforeEach(() => {
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('theme', () => {
  it('is neon until the user picks classic', async () => {
    stubStorage();
    expect((await import('./theme')).getTheme()).toBe('neon');
  });

  it('ignores an unknown saved value', async () => {
    stubStorage('blue');
    expect((await import('./theme')).getTheme()).toBe('neon');
  });

  it('opens with the saved theme and its chart colours', async () => {
    stubStorage('classic');
    const t = await import('./theme');
    expect(t.getTheme()).toBe('classic');
    expect(t.chartColors().up).toBe('#00b535');
  });

  it('saves the choice and switches the chart colours', async () => {
    const data = stubStorage();
    const t = await import('./theme');
    t.setTheme('classic');
    expect(data.get(t.THEME_KEY)).toBe('classic');
    expect(t.chartColors().down).toBe('#d74a37');
    t.setTheme('neon');
    expect(data.get(t.THEME_KEY)).toBe('neon');
    expect(t.chartColors().down).toBe('#f0405a');
  });

  it('still switches when storage is blocked', async () => {
    const blocked = () => {
      throw new Error('blocked');
    };
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked });
    const t = await import('./theme');
    expect(t.getTheme()).toBe('neon');
    t.setTheme('classic');
    expect(t.getTheme()).toBe('classic');
  });
});
