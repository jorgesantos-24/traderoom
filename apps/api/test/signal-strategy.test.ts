import { describe, expect, it } from 'vitest';
import {
  analyze,
  brtAt,
  brtDay,
  brtHHMM,
  brtWeekday,
  decideSignal,
  ema,
  nextEntryAt,
  pickSignal,
  reportText,
  rsi,
  signalText,
  SESSIONS,
  vipResultText,
  WEEKLY_POSTS,
} from '../src/worker/signal-strategy.js';

const up = Array.from({ length: 60 }, (_, i) => 100 + i + (i % 3 === 0 ? -0.6 : 0));
const down = up.map((v) => 300 - v);

describe('indicators', () => {
  it('ema starts at the first value and follows the series', () => {
    const e = ema([10, 10, 10, 20], 3);
    expect(e[0]).toBe(10);
    expect(e[3]).toBe(15);
  });

  it('rsi is high in an uptrend, low in a downtrend, null without data', () => {
    expect(rsi(up)!).toBeGreaterThan(70);
    expect(rsi(down)!).toBeLessThan(30);
    expect(rsi([1, 2, 3])).toBeNull();
  });
});

describe('analyze / pickSignal', () => {
  it('reads the trend direction', () => {
    expect(analyze(1, up)?.direction).toBe('call');
    expect(analyze(2, down)?.direction).toBe('put');
  });

  it('needs 30 closes and a moving market', () => {
    expect(analyze(1, up.slice(0, 20))).toBeNull();
    expect(analyze(1, Array(40).fill(5))).toBeNull();
  });

  it('prefers confirmed candidates, then strength, and avoids assets already used', () => {
    const a = { assetId: 1, direction: 'call' as const, strength: 5, confirmed: false };
    const b = { assetId: 2, direction: 'put' as const, strength: 1, confirmed: true };
    const c = { assetId: 3, direction: 'put' as const, strength: 2, confirmed: true };
    expect(pickSignal([a, b, null])?.assetId).toBe(2);
    expect(pickSignal([a, b, c])?.assetId).toBe(3);
    expect(pickSignal([a, b, c], new Set([3]))?.assetId).toBe(2);
    expect(pickSignal([a], new Set([1]))?.assetId).toBe(1);
    expect(pickSignal([null])).toBeNull();
  });
});

describe('decideSignal', () => {
  const w = { open: 1, close: 2 };
  const l = { open: 2, close: 1 };
  const t = { open: 1, close: 1 };

  it('wins directly or on a protection', () => {
    expect(decideSignal('call', 2, [w])).toEqual({ result: 'win', step: 0 });
    expect(decideSignal('put', 2, [w, l])).toEqual({ result: 'win', step: 1 });
    expect(decideSignal('call', 2, [l, t, w])).toEqual({ result: 'win', step: 2 });
  });

  it('waits while protections remain', () => {
    expect(decideSignal('call', 2, [])).toBeNull();
    expect(decideSignal('call', 2, [l])).toBeNull();
    expect(decideSignal('call', 2, [l, l])).toBeNull();
  });

  it('loses, draws or voids on the last step', () => {
    expect(decideSignal('call', 2, [l, l, l])).toEqual({ result: 'loss', step: 2 });
    expect(decideSignal('call', 0, [t])).toEqual({ result: 'draw', step: 0 });
    expect(decideSignal('call', 2, [l, null])).toEqual({ result: 'void', step: 1 });
  });
});

describe('schedule and texts', () => {
  it('puts the next entry on the next 5-minute mark at least 2 minutes after the previous result', () => {
    const grid = 5 * 60_000;
    const at = (h: number, m: number, s = 0) => brtAt('2030-01-02', h, m) + s * 1000;
    // Result at 09:10 (win at the entry) → base 09:12 → entry 09:15, posted at 09:10.
    expect(brtHHMM(nextEntryAt(at(9, 12), at(9, 10, 3), grid, 60_000))).toBe('09:15');
    // First entry already on the grid stays.
    expect(brtHHMM(nextEntryAt(at(9, 5), at(9, 3, 3), grid, 60_000))).toBe('09:05');
    // Late worker: less than a minute before the mark → the following mark.
    expect(brtHHMM(nextEntryAt(at(9, 15), at(9, 14, 30), grid, 60_000))).toBe('09:20');
  });

  it('uses Brasília time', () => {
    const at = brtAt('2030-01-02', 8, 10);
    expect(new Date(at).toISOString()).toBe('2030-01-02T11:10:00.000Z');
    expect(brtHHMM(at)).toBe('08:10');
    expect(brtDay(Date.parse('2030-01-03T02:59:00Z'))).toBe('2030-01-02');
    expect(brtDay(Date.parse('2030-01-03T03:00:00Z'))).toBe('2030-01-03');
    expect(brtWeekday('2026-11-23')).toBe(1);
    expect(brtWeekday('2030-01-02')).toBe(3);
  });

  it('formats a signal with its protections', () => {
    const txt = signalText(
      { display: 'BTC/USDT', direction: 'put', entryAt: brtAt('2030-01-02', 18, 50), expirySec: 300, gales: 2 },
      { signupUrl: 'https://x.test/register' },
    );
    expect(txt).toContain('Entrada às: <b>18:50</b>');
    expect(txt).toContain('5 MINUTOS');
    expect(txt).toContain('VENDA');
    expect(txt).toContain('1ª Proteção às: 18:55');
    expect(txt).toContain('2ª Proteção às: 19:00');
    expect(txt).toContain('href="https://x.test/register"');
  });

  it('reports the real hit rate', () => {
    const e = new Date(brtAt('2030-01-02', 8, 10));
    const txt = reportText(
      'Manhã',
      '2030-01-02',
      [
        { display: 'BTC/USDT', entry_at: e, direction: 'call', result: 'win', result_step: 0 },
        { display: 'ETH/USDT', entry_at: e, direction: 'put', result: 'win', result_step: 1 },
        { display: 'SOL/USDT', entry_at: e, direction: 'put', result: 'loss', result_step: 2 },
        { display: 'XRP/USDT', entry_at: e, direction: 'call', result: 'draw', result_step: 2 },
      ],
      { signupUrl: 'https://x.test' },
    );
    expect(txt).toContain('Wins: <b>2</b>');
    expect(txt).toContain('Loss: <b>1</b>');
    expect(txt).toContain('Total de operações: <b>4</b>');
    expect(txt).toContain('Taxa de acerto: <b>67%</b>');
    expect(txt).toContain('02/01');
    // Lines show only the outcome: no direction, no protection step.
    expect(txt).toContain('08:10 ETH/USDT ✅\n');
    expect(txt).toContain('08:10 SOL/USDT ❌\n');
    expect(txt).not.toMatch(/prot\.|🟢|🔴/);
  });
});

describe('channel schedule', () => {
  it('runs the open sessions at 09 and 15 and posts each VIP session photo at its start', () => {
    expect(SESSIONS.filter((s) => !s.days).map((s) => s.hour)).toEqual([9, 15]);
    const at = (key: string) => {
      const p = WEEKLY_POSTS.find((w) => w.key === key)!;
      return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
    };
    const vip = WEEKLY_POSTS.filter((w) => w.key.startsWith('vip_') && !w.days);
    expect(vip.map((w) => at(w.key))).toEqual(['00:00', '03:00', '06:00', '11:00', '14:00', '17:00', '21:00']);
    expect(vip.map((w) => w.photoPath)).toEqual(['00', '03', '06', '11', '14', '17', '21'].map((h) => `/telegram/m1-${h}.jpg`));
    expect(vip[1]!.caption).toContain('SESSÃO DAS 03:00');
    for (const w of vip) {
      expect(w.caption).toContain('@JorgeTrader25');
      expect(w.caption.length).toBeLessThanOrEqual(1024); // Telegram photo caption limit
    }
    expect(['live_08', 'live_13', 'live_20'].map(at)).toEqual(['07:50', '12:50', '19:50']);
    expect(at('corujao_now')).toBe('22:00');
    for (const p of WEEKLY_POSTS.filter((w) => w.key.startsWith('corujao'))) {
      expect(p.caption).toContain('@JorgeTrader25');
    }
    expect(new Set(WEEKLY_POSTS.map((w) => w.key)).size).toBe(WEEKLY_POSTS.length);
    // The VIP room skips its 11:00 session on 2026-12-13, so the channel gets no invitation for it that day.
    expect(vip.filter((w) => w.notDays).map((w) => [w.key, w.notDays])).toEqual([['vip_11_now', ['2026-12-13']]]);
  });

  it('writes the VIP period result: each session, the total (draws left out) and the stop loss', () => {
    const w = (n: number) => Array.from({ length: n }, () => ({ result: 'win' }));
    const txt = vipResultText('Madrugada', '2030-01-02', [
      { hour: 0, rows: [...w(9), { result: 'loss' }], stopped: false },
      { hour: 3, rows: [...w(8), { result: 'draw' }, { result: 'win' }], stopped: false },
    ]);
    expect(txt).toContain('🌙 <b>RESULTADO DA MADRUGADA</b> — 02/01');
    expect(txt).toContain('Sessão das 00:00: ✅ <b>9 × 1</b> ❌');
    expect(txt).toContain('Sessão das 03:00: ✅ <b>9 × 0</b> ❌');
    expect(txt).toContain('PLACAR DA MADRUGADA: 18 × 1');
    expect(txt).toContain('Assertividade: <b>95%</b>');
    expect(txt).toContain('@JorgeTrader25');
    expect(txt).not.toContain('stop loss');
    expect(txt.length).toBeLessThanOrEqual(1024); // photo caption limit
    expect(vipResultText('Noite', '2030-01-02', [{ hour: 21, rows: [{ result: 'loss' }, { result: 'loss' }], stopped: true }])).toContain('(stop loss)');
  });
});

describe('reversal picker', () => {
  // 61 closes with a small zigzag, then the last 15 minutes drift by `drift` per minute.
  const closes = (drift: number) => {
    const out = [100];
    for (let i = 1; i < 61; i++) out.push(out[i - 1]! * Math.exp((i % 2 ? 1 : -1) * 0.0002 + (i > 45 ? drift : 0)));
    return out;
  };

  it('goes against the last 15 minutes, with the same formula as the backtest', async () => {
    const { analyzeReversal } = await import('../src/worker/signal-strategy.js');
    const up = closes(0.001);
    const r = up.slice(1).map((c, i) => Math.log(c / up[i]!));
    const vol = Math.sqrt(r.reduce((n, x) => n + x * x, 0) / 60);
    const got = analyzeReversal(1, up)!;
    expect(got.direction).toBe('put');
    expect(got.strength).toBeCloseTo(Math.abs(Math.log(up[60]! / up[45]!)) / (vol * Math.sqrt(15)), 10);
    expect(analyzeReversal(1, closes(-0.001))!.direction).toBe('call');
  });

  it('picks the most stretched asset and skips flat or short history', async () => {
    const { analyzeReversal, pickSignal } = await import('../src/worker/signal-strategy.js');
    expect(analyzeReversal(1, Array(61).fill(100))).toBeNull();
    expect(analyzeReversal(1, closes(0.001).slice(-30))).toBeNull();
    const pick = pickSignal([analyzeReversal(1, closes(0.0001)), analyzeReversal(2, closes(-0.002)), null]);
    expect(pick).toMatchObject({ assetId: 2, direction: 'call' });
  });
});

describe('M1 room', () => {
  it('runs 10 M1 entries with 2 protections every ~3 hours on the 1-minute grid, with its own session keys', async () => {
    const { M1_ROOM, SIGNAL_DEFAULTS } = await import('../src/worker/telegram-signals.js');
    const hours = M1_ROOM.options.sessions.map((s) => s.hour);
    expect(hours).toEqual([0, 3, 6, 11, 14, 17, 21]);
    // Clear of the lives (08, 13, 20) and of the open sessions (09, 15), with an hour for each session.
    for (const busy of [8, 9, 13, 15, 20]) expect(hours).not.toContain(busy);
    for (const h of hours) expect(hours).not.toContain(h + 1);
    expect(new Set(M1_ROOM.options.sessions.map((s) => s.key)).size).toBe(hours.length);
    // The last session of each period (same name) carries the period's result image, and every image exists.
    const { existsSync } = await import('node:fs');
    const pub = (p: string) => new URL(`../../web/public${p}`, import.meta.url);
    const periods = new Map(M1_ROOM.options.sessions.map((s) => [s.name, s]));
    expect([...periods.values()].map((s) => s.resultPhoto)).toEqual(['madrugada', 'manha', 'tarde', 'noite'].map((n) => `/telegram/resultado-${n}.jpg`));
    for (const s of M1_ROOM.options.sessions) {
      for (const p of [s.reminderPhoto, s.resultPhoto]) if (p) expect(existsSync(pub(p)), p).toBe(true);
    }
    expect(M1_ROOM.options).toMatchObject({ expirySec: 60, gales: 2, entriesPerSession: 10, gridMs: 60_000, room: 'm1', picker: 'reversal', stopLoss: 2 });
    // Paused on 2026-12-13 until its 14:00 (BRT) session.
    expect(M1_ROOM.options.startsAt).toBe(Date.parse('2026-12-13T17:00:00Z'));
    // The official channel keeps the trend picker and its stop loss.
    expect(SIGNAL_DEFAULTS).toMatchObject({ picker: 'trend', stopLoss: 2 });
    expect(M1_ROOM.options.weeklyPosts).toEqual([]);
    const channelKeys = new Set(SIGNAL_DEFAULTS.sessions.map((s) => s.key));
    expect(M1_ROOM.options.sessions.some((s) => channelKeys.has(s.key))).toBe(false);
  });
});
