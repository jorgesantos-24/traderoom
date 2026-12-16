import { describe, expect, it } from 'vitest';
import { analyzeEntry, bollinger, macd, orderBlock, riskOf, stochastic, type Bar } from '../src/worker/signal-insight.js';
import { analysisText, analyzeReversal, signalText } from '../src/worker/signal-strategy.js';

/** Candles from closes: each opens at the previous close, with `wick` above and below the body. */
function bars(closes: readonly number[], wick = 0.0002): Bar[] {
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1]!;
    return { t: i * 60_000, o, h: Math.max(o, c) * (1 + wick), l: Math.min(o, c) * (1 - wick), c };
  });
}

/** `n` closes: a zigzag with `drift` per minute, then `last` per minute for the final 15. */
function closes(n: number, drift: number, last: number): number[] {
  const out = [100];
  for (let i = 1; i < n; i++) out.push(out[i - 1]! * Math.exp((i % 2 ? 1 : -1) * 0.0004 + (i >= n - 15 ? last : drift)));
  return out;
}

const by = (a: NonNullable<ReturnType<typeof analyzeEntry>>, key: string) => a.items.find((i) => i.key === key);

describe('indicators', () => {
  it('macd, bollinger and stochastic follow the move', () => {
    const up = closes(120, 0, 0.002);
    const m = macd(up)!;
    expect(m.line).toBeGreaterThan(0);
    expect(macd(up.slice(0, 34))).toBeNull();
    const bb = bollinger(up)!;
    expect(bb.upper).toBeGreaterThan(bb.mid);
    expect(bb.widthRatio).toBeGreaterThan(1);
    expect(stochastic(bars(up))!.k).toBeGreaterThan(80);
  });

  it('finds an intact order block: the last up candle before a down impulse', () => {
    const range = 0.1;
    const b: Bar[] = [];
    for (let i = 0; i < 30; i++) b.push({ t: i, o: 100, h: 100.05, l: 99.95, c: 100 });
    // Up candle at 30, then a sharp drop and a slow climb back into its zone.
    b.push({ t: 30, o: 100, h: 100.3, l: 100, c: 100.25 });
    for (const c of [99.9, 99.6, 99.5, 99.6, 99.8, 100.0, 100.1]) b.push({ t: b.length, o: b.at(-1)!.c, h: Math.max(b.at(-1)!.c, c) + 0.02, l: Math.min(b.at(-1)!.c, c) - 0.02, c });
    const ob = orderBlock(b, 'supply', range)!;
    expect(ob).toMatchObject({ low: 100, high: 100.3 });
    // The 99.6 → 99.5 down candle before the climb back is a demand block.
    const demand = orderBlock(b, 'demand', range)!;
    expect(demand.low).toBeCloseTo(99.48, 9);
    expect(demand.high).toBeCloseTo(99.62, 9);
    // A close above it invalidates it.
    b.splice(-1, 0, { t: 99, o: 100, h: 100.5, l: 100, c: 100.4 });
    expect(orderBlock(b, 'supply', range)).toBeNull();
  });
});

describe('analyzeEntry', () => {
  it('gives the picker reason and marks a stretched rise as favorable for a sell', () => {
    // A steady 15-minute rise that speeds up in the last 3 candles.
    const c = closes(120, 0, 0.0015).map((v, i) => (i >= 117 ? v * Math.exp(0.003 * (i - 116)) : v));
    const a = analyzeEntry('put', bars(c))!;
    expect(a.metrics.stretch).toBeCloseTo(analyzeReversal(1, c)!.strength, 10);
    expect(a.reason).toMatch(/^subiu \+[\d,]+% em 15 min, o movimento mais esticado entre os ativos \([\d,]+x o típico da última hora\): VENDA buscando a correção\.$/);
    expect(by(a, 'rsi')).toMatchObject({ mark: 'favor' });
    expect(by(a, 'rsi')!.text).toContain('sobrecomprado');
    expect(by(a, 'bollinger')).toMatchObject({ mark: 'favor', text: 'Bollinger: preço tocou a banda superior' });
    expect(by(a, 'stochastic')!.mark).toBe('favor');
    // Every candle of the last 15 rose: a long streak counts against.
    expect(by(a, 'streak')).toMatchObject({ mark: 'contra' });
    // No volumes: no volume line.
    expect(by(a, 'volume')).toBeUndefined();
    expect(a.favor + a.contra + a.neutro).toBe(a.items.length);
  });

  it('reads volume and trend for and against', () => {
    const flat = Array(115).fill(10);
    const surge = analyzeEntry('put', bars(closes(120, 0.0004, 0.0015)), [...flat, 30, 30, 30, 30, 30])!;
    expect(by(surge, 'volume')).toMatchObject({ mark: 'contra', text: 'Volume 3,0x acima da média: força real no movimento' });
    expect(by(surge, 'trend')).toMatchObject({ mark: 'contra', text: 'Tendência de alta no gráfico (EMA 50): a entrada vai contra', short: 'Contra a tendência de alta' });
    // A steady fall with a small bounce that stays under the EMA 50: the chart still shows a downtrend.
    const fade = analyzeEntry('put', bars(closes(120, -0.0012, 0.0004)), [...flat, 5, 5, 5, 5, 5])!;
    expect(by(fade, 'volume')).toMatchObject({ mark: 'favor', text: 'Volume caindo (0,5x da média): movimento perdendo força' });
    expect(by(fade, 'trend')).toMatchObject({ mark: 'favor', text: 'Tendência de baixa no gráfico (EMA 50): a entrada segue a tendência', short: 'A favor da tendência' });
    expect(fade.favor - fade.contra).toBeGreaterThan(surge.favor - surge.contra);
  });

  it('reads the trend at the entry, not before the move (SOL sell of 15/12 21:34)', () => {
    // A fall, a flat bottom, then a 15-minute rally that lifts the price above a rising EMA 50. Before the rally the
    // EMA was still falling; the old reading called this sell "a favor da tendência".
    const c: number[] = [];
    for (let i = 0; i < 120; i++) c.push(i < 40 ? 100 - i * 0.05 : i < 105 ? 98 + (i % 2) * 0.01 : 98 + (i - 104) * 0.08);
    const a = analyzeEntry('put', bars(c))!;
    expect(by(a, 'trend')).toMatchObject({ mark: 'contra', short: 'Contra a tendência de alta' });
    expect(a.metrics.ema50Gap).toBeGreaterThan(0);
  });

  it('mirrors for a buy, and gives up where the picker does', () => {
    const a = analyzeEntry('call', bars(closes(120, 0, -0.0015)))!;
    expect(a.reason).toContain('caiu');
    expect(a.reason).toContain('COMPRA');
    expect(a.shortReason).toContain('% em 15 min');
    // The wording changes from one entry to the next; the analysis does not.
    const bs = bars(closes(120, 0, 0.0015));
    const texts = [0, 1, 2, 3, 4].map((v) => analyzeEntry('put', bs, null, v)!);
    expect(new Set(texts.map((t) => t.shortReason)).size).toBeGreaterThan(2);
    expect(texts.every((t) => t.risk === texts[0]!.risk && t.items.length === texts[0]!.items.length)).toBe(true);
    expect(texts.every((t) => !t.shortReason.includes('correção'))).toBe(true);
    expect(a.items.filter((i) => i.mark !== 'neutro').every((i) => i.short.length > 0 && i.short.length <= 30)).toBe(true);
    expect(by(a, 'rsi')!.text).toContain('sobrevendido');
    expect(analyzeEntry('put', bars(Array(61).fill(100)))).toBeNull();
    expect(analyzeEntry('put', bars(closes(30, 0, 0.001)))).toBeNull();
  });
});

describe('riskOf', () => {
  it('is bom with a clear lead and at most one against, moderado with any lead, arriscado otherwise', () => {
    expect(riskOf(4, 1)).toBe('bom');
    expect(riskOf(3, 0)).toBe('bom');
    expect(riskOf(5, 2)).toBe('moderado');
    expect(riskOf(3, 1)).toBe('moderado');
    expect(riskOf(2, 1)).toBe('moderado');
    expect(riskOf(2, 2)).toBe('arriscado');
    expect(riskOf(1, 3)).toBe('arriscado');
    expect(riskOf(0, 0)).toBe('arriscado');
  });
});

describe('texts', () => {
  const entryAt = Date.UTC(2030, 0, 2, 17, 5);

  it('writes the short analysis: risk first, green then red, no neutral ones, the reason last', () => {
    const txt = analysisText(
      {
        shortReason: 'Subiu <muito>',
        items: [
          { mark: 'contra', short: 'MACD ainda subindo' },
          { mark: 'neutro', short: 'Volume na média' },
          { mark: 'favor', short: 'RSI 74 sobrecomprado' },
        ],
        risk: 'arriscado',
      },
    );
    expect(txt).toBe(
      ['📊 <b>ANÁLISE DO ATIVO</b>', '🧭 Indicadores: ⚖️ <b>DIVIDIDOS</b>', '', '🟢 RSI 74 sobrecomprado', '🔴 MACD ainda subindo', '', '📍 Subiu &lt;muito&gt;'].join('\n'),
    );
  });

  it('says the market is calm when nothing is for or against, and shows each risk level', () => {
    const calm = analysisText({ shortReason: 'x', items: [{ mark: 'neutro', short: 'Volume na média' }], risk: 'arriscado' });
    expect(calm).toContain('⚪ Mercado calmo, sem sinais fortes');
    expect(calm).not.toContain('Volume na média');
    expect(calm).not.toContain('BTC');
    const a = { shortReason: 'x', items: [] };
    expect(analysisText({ ...a, risk: 'bom' })).toContain('🧭 Indicadores: ✅ <b>A FAVOR</b>');
    expect(analysisText({ ...a, risk: 'moderado' })).toContain('🧭 Indicadores: 🟡 <b>EQUILIBRADOS</b>');
    expect(analysisText({ ...a, risk: 'arriscado' })).toContain('🧭 Indicadores: ⚖️ <b>DIVIDIDOS</b>');
  });

  it('leaves the signal itself as it always was', () => {
    const txt = signalText({ display: 'BTC/USD', direction: 'put', entryAt, expirySec: 60, gales: 2 }, { signupUrl: 'https://x.test/register' });
    expect(txt).not.toContain('🔍');
    expect(txt).not.toContain('Risco:');
  });
});
