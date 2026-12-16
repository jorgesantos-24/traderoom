// "Análise do ativo" of a VIP M1 entry: the confluences for and against the direction the reversal picker chose.
// It explains the entry, it does not choose it. Pure: whole 1-minute candles of the platform's price (oldest first)
// and, when available, Binance 1-minute volumes.

import { ema, rsi, type Direction } from './signal-strategy.js';

export type Risk = 'bom' | 'moderado' | 'arriscado';
export type Mark = 'favor' | 'contra' | 'neutro';

export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface Confluence {
  key: string;
  mark: Mark;
  text: string;
  /** What the group sees: a few words. */
  short: string;
}

export interface Analysis {
  /** Why this asset and direction (the picker's own reason). */
  reason: string;
  /** The same in one short line, for the group. */
  shortReason: string;
  items: Confluence[];
  favor: number;
  contra: number;
  neutro: number;
  risk: Risk;
  metrics: Record<string, number | null>;
}

/** Candles needed: the picker's 61 closes (one hour of returns). More (up to 120) feed EMA 50 and order blocks. */
export const ANALYSIS_MIN_BARS = 31;
export const ANALYSIS_BARS = 120;

const pct = (v: number, digits = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(digits).replace('.', ',')}%`;
const times = (v: number) => `${v.toFixed(1).replace('.', ',')}x`;
const priceFmt = new Intl.NumberFormat('pt-BR', { maximumSignificantDigits: 6 });
const price = (v: number) => priceFmt.format(v);

function sma(values: readonly number[], n: number): number | null {
  if (values.length < n) return null;
  return values.slice(-n).reduce((s, x) => s + x, 0) / n;
}

/** MACD 12/26/9: line, signal and histogram of the last two candles; null under 35 closes. */
export function macd(closes: readonly number[]): { hist: number; prevHist: number; line: number; signal: number; prevLine: number; prevSignal: number } | null {
  if (closes.length < 35) return null;
  const e12 = ema(closes, 12);
  const e26 = ema(closes, 26);
  const line = closes.map((_, i) => e12[i]! - e26[i]!).slice(25);
  const sig = ema(line, 9);
  const n = line.length - 1;
  return { line: line[n]!, signal: sig[n]!, prevLine: line[n - 1]!, prevSignal: sig[n - 1]!, hist: line[n]! - sig[n]!, prevHist: line[n - 1]! - sig[n - 1]! };
}

/** Bollinger 20/2 of the last close, and its width against the average width of the 20 candles before. */
export function bollinger(closes: readonly number[], n = 20, k = 2): { mid: number; upper: number; lower: number; widthRatio: number | null } | null {
  if (closes.length < n) return null;
  const band = (end: number) => {
    const w = closes.slice(end - n, end);
    const mid = w.reduce((s, x) => s + x, 0) / n;
    const sd = Math.sqrt(w.reduce((s, x) => s + (x - mid) ** 2, 0) / n);
    return { mid, sd };
  };
  const { mid, sd } = band(closes.length);
  let widthRatio: number | null = null;
  if (closes.length >= 2 * n) {
    let sum = 0;
    for (let e = closes.length - n; e < closes.length; e++) sum += band(e).sd;
    const avg = sum / n;
    if (avg > 0) widthRatio = sd / avg;
  }
  return { mid, upper: mid + k * sd, lower: mid - k * sd, widthRatio };
}

/** Stochastic 14/3: %K of the last candle and %D (3-candle average of %K). */
export function stochastic(bars: readonly Bar[], n = 14, d = 3): { k: number; d: number } | null {
  if (bars.length < n + d - 1) return null;
  const ks: number[] = [];
  for (let end = bars.length - d + 1; end <= bars.length; end++) {
    const w = bars.slice(end - n, end);
    const hi = Math.max(...w.map((b) => b.h));
    const lo = Math.min(...w.map((b) => b.l));
    ks.push(hi === lo ? 50 : ((w.at(-1)!.c - lo) / (hi - lo)) * 100);
  }
  return { k: ks.at(-1)!, d: ks.reduce((s, x) => s + x, 0) / ks.length };
}

/** Average range of the last 14 candles (a simple ATR). */
function atr(bars: readonly Bar[], n = 14): number {
  const w = bars.slice(-n);
  return w.reduce((s, b) => s + (b.h - b.l), 0) / w.length;
}

/**
 * Most recent order block of the given side still intact: for 'supply', the last up candle before a down impulse
 * (the next 3 candles close at least 1.5 ATR under its low) that no later close went above; 'demand' mirrored.
 * The newest 3 candles cannot form one (their impulse is not complete).
 */
export function orderBlock(bars: readonly Bar[], side: 'supply' | 'demand', range: number): { low: number; high: number; age: number } | null {
  const n = bars.length;
  for (let i = n - 4; i >= Math.max(0, n - 100); i--) {
    const b = bars[i]!;
    const next = bars.slice(i + 1, i + 4);
    if (side === 'supply') {
      if (b.c <= b.o || b.l - Math.min(...next.map((x) => x.c)) < 1.5 * range) continue;
      if (bars.slice(i + 4, n - 1).some((x) => x.c > b.h)) continue;
    } else {
      if (b.c >= b.o || Math.max(...next.map((x) => x.c)) - b.h < 1.5 * range) continue;
      if (bars.slice(i + 4, n - 1).some((x) => x.c < b.l)) continue;
    }
    return { low: b.l, high: b.h, age: n - 1 - i };
  }
  return null;
}

/**
 * Confluences of the entry the reversal picker chose (`direction` goes against the last 15 minutes). `bars` are
 * whole 1-minute candles, oldest first; `volumes` the matching closed Binance 1-minute volumes. Null when the
 * candles cannot support a reading (the same cases where the picker gives up).
 */
/**
 * Ways to say why, for the group, so a session does not repeat one sentence: `p` is the 15-minute change with its
 * sign, `a` the same without it (for wordings that already say up or down). Strong ones (a move at least twice the usual) for a stretch that big. Up moves (the entry sells) and down
 * moves (it buys) have their own.
 */
const REASONS: Record<'up' | 'down', Record<'normal' | 'strong', ReadonlyArray<(p: string, a: string) => string>>> = {
  up: {
    normal: [
      (_p, a) => `Subiu ${a} em 15 min: preço esticado para cima`,
      (_p, a) => `Subiu ${a} nos últimos 15 min: entrada contra o movimento`,
      (p) => `${p} em 15 min: compradores exageraram`,
      (_p, a) => `Subida de ${a} em 15 min: espaço para recuar`,
      (_p, a) => `Alta de ${a} em 15 min: esperamos o recuo`,
    ],
    strong: [
      (_p, a) => `Disparou ${a} em 15 min: sinal de exaustão`,
      (_p, a) => `Alta forte de ${a} em 15 min: muito esticado`,
      (p) => `${p} em 15 min, bem acima do normal: hora de vender o exagero`,
    ],
  },
  down: {
    normal: [
      (_p, a) => `Caiu ${a} em 15 min: preço esticado para baixo`,
      (_p, a) => `Caiu ${a} nos últimos 15 min: entrada contra o movimento`,
      (p) => `${p} em 15 min: vendedores exageraram`,
      (_p, a) => `Queda de ${a} em 15 min: espaço para repique`,
      (_p, a) => `Queda de ${a} em 15 min: esperamos o repique`,
    ],
    strong: [
      (_p, a) => `Despencou ${a} em 15 min: sinal de exaustão`,
      (_p, a) => `Queda forte de ${a} em 15 min: muito esticado`,
      (p) => `${p} em 15 min, bem abaixo do normal: hora de comprar o exagero`,
    ],
  },
};

/**
 * `variant` picks which wording of the reason the group sees (the entry's number in the session, so consecutive
 * entries read differently); the analysis itself does not depend on it.
 */
export function analyzeEntry(direction: Direction, bars: readonly Bar[], volumes?: readonly number[] | null, variant = 0): Analysis | null {
  if (bars.length < ANALYSIS_MIN_BARS) return null;
  const closes = bars.map((b) => b.c);
  const hour = closes.slice(-61);
  const rets: number[] = [];
  for (let i = 1; i < hour.length; i++) rets.push(Math.log(hour[i]! / hour[i - 1]!));
  const vol = Math.sqrt(rets.reduce((s, x) => s + x * x, 0) / rets.length);
  const last = bars.at(-1)!;
  const move = Math.log(last.c / closes.at(-16)!);
  if (vol === 0 || move === 0) return null;
  const sell = direction === 'put';
  const up = move > 0;
  const range = atr(bars);
  const stretch = Math.abs(move) / (vol * Math.sqrt(15));
  const move15Pct = (Math.exp(move) - 1) * 100;
  const items: Confluence[] = [];
  const add = (key: string, mark: Mark, text: string, short = text) => items.push({ key, mark, text, short });
  const metrics: Record<string, number | null> = { move15Pct, stretch, atr: range };

  const pool = REASONS[up ? 'up' : 'down'][stretch >= 2 ? 'strong' : 'normal'];
  const shortReason = pool[Math.abs(Math.trunc(variant)) % pool.length]!(pct(move15Pct), pct(Math.abs(move15Pct)).slice(1));
  const reason = `${up ? 'subiu' : 'caiu'} ${pct(move15Pct)} em 15 min, o movimento mais esticado entre os ativos (${times(stretch)} o típico da última hora): ${sell ? 'VENDA' : 'COMPRA'} buscando a correção.`;

  // RSI 14
  const r = rsi(closes);
  metrics.rsi = r;
  if (r !== null) {
    const rs = Math.round(r);
    const extreme = sell ? r >= 70 : r <= 30;
    const wrongSide = sell ? r < 50 : r > 50;
    if (extreme) add('rsi', 'favor', `RSI ${rs}: ${sell ? 'sobrecomprado' : 'sobrevendido'}`, `RSI ${rs} ${sell ? 'sobrecomprado' : 'sobrevendido'}`);
    else if (wrongSide) add('rsi', 'contra', `RSI ${rs}: sem ${sell ? 'sobrecompra' : 'sobrevenda'} para corrigir`, `RSI ${rs} sem ${sell ? 'sobrecompra' : 'sobrevenda'}`);
    else add('rsi', 'neutro', `RSI ${rs}: sem exagero claro`);
  }

  // MACD 12/26/9: momentum of the move the entry fades.
  const m = macd(closes);
  if (m) {
    metrics.macdHist = m.hist;
    const crossed = sell ? m.prevLine >= m.prevSignal && m.line < m.signal : m.prevLine <= m.prevSignal && m.line > m.signal;
    const fading = sell ? m.hist < m.prevHist : m.hist > m.prevHist;
    if (crossed) add('macd', 'favor', `MACD cruzou para ${sell ? 'baixo' : 'cima'} da linha de sinal`, `MACD cruzou para ${sell ? 'baixo' : 'cima'}`);
    else if (fading) add('macd', 'favor', `MACD: força ${sell ? 'compradora' : 'vendedora'} perdendo ritmo`, 'MACD perdendo força');
    else add('macd', 'contra', `MACD: ${sell ? 'alta' : 'queda'} ainda acelerando`, `MACD ainda ${sell ? 'subindo' : 'caindo'}`);
  }

  // Bollinger 20/2: where the price is, and whether the bands are blowing open.
  const bb = bollinger(closes);
  if (bb) {
    metrics.bbWidthRatio = bb.widthRatio;
    if (sell ? last.h >= bb.upper : last.l <= bb.lower) add('bollinger', 'favor', `Bollinger: preço tocou a banda ${sell ? 'superior' : 'inferior'}`, `Tocou a banda ${sell ? 'superior' : 'inferior'}`);
    else if (sell ? last.c > bb.mid : last.c < bb.mid) add('bollinger', 'neutro', `Bollinger: preço na metade de ${sell ? 'cima' : 'baixo'}, sem tocar a banda`);
    else add('bollinger', 'contra', `Bollinger: preço já do outro lado da média`, `${sell ? 'Abaixo' : 'Acima'} da média de Bollinger`);
    if (bb.widthRatio !== null) {
      if (bb.widthRatio >= 1.8) add('volatility', 'contra', `Bandas abrindo forte (${times(bb.widthRatio)}): mercado em expansão, cara de rompimento`, 'Bandas abrindo forte');
      else if (bb.widthRatio <= 0.7) add('volatility', 'neutro', 'Bandas estreitas: mercado calmo');
      else add('volatility', 'neutro', 'Volatilidade dentro do normal');
    }
  }

  // Stochastic 14/3
  const st = stochastic(bars);
  if (st) {
    metrics.stochK = st.k;
    const k = Math.round(st.k);
    const turning = sell ? st.k < st.d : st.k > st.d;
    if (sell ? st.k >= 80 : st.k <= 20) {
      add(
        'stochastic',
        'favor',
        `Estocástico ${k}: ${sell ? 'sobrecomprado' : 'sobrevendido'}${turning ? `, virando para ${sell ? 'baixo' : 'cima'}` : ''}`,
        `Estocástico ${k} ${sell ? 'sobrecomprado' : 'sobrevendido'}`,
      );
    } else if (sell ? st.k <= 20 : st.k >= 80) {
      add('stochastic', 'contra', `Estocástico ${k}: ${sell ? 'sobrevendido' : 'sobrecomprado'}`, `Estocástico ${k} ${sell ? 'sobrevendido' : 'sobrecomprado'}`);
    } else {
      add('stochastic', 'neutro', `Estocástico ${k}: zona neutra`);
    }
  }

  // Trend as the chart shows it at the entry: EMA 50 of every candle, its slope over the last 10 and which side of it
  // the price is. Up only when it rises with the price above it, down mirrored; anything else (flat under a quarter
  // of the average range, or price and slope disagreeing) is sideways. It used to leave the last 15 minutes out,
  // and then a sell after a rally could read "a favor da tendência" while the chart plainly showed an uptrend.
  if (closes.length >= 60) {
    const e50 = ema(closes, 50);
    const slope = e50.at(-1)! - e50.at(-11)!;
    const line = e50.at(-1)!;
    metrics.ema50Slope = slope;
    metrics.ema50Gap = last.c - line;
    const dir = Math.abs(slope) < 0.25 * range ? null : slope > 0 && last.c > line ? 'alta' : slope < 0 && last.c < line ? 'baixa' : null;
    if (!dir) add('trend', 'neutro', 'Tendência no gráfico (EMA 50): lateral');
    else if ((dir === 'baixa') === sell) add('trend', 'favor', `Tendência de ${dir} no gráfico (EMA 50): a entrada segue a tendência`, 'A favor da tendência');
    else add('trend', 'contra', `Tendência de ${dir} no gráfico (EMA 50): a entrada vai contra`, `Contra a tendência de ${dir}`);
  }

  // Order blocks: sitting in one of the entry's side helps; in one of the other side hurts.
  const near = (z: { low: number; high: number }) => last.c >= z.low - 0.25 * range && last.c <= z.high + 0.25 * range;
  const mine = orderBlock(bars, sell ? 'supply' : 'demand', range);
  const theirs = orderBlock(bars, sell ? 'demand' : 'supply', range);
  if (mine && near(mine)) add('orderBlock', 'favor', `Preço em order block de ${sell ? 'venda' : 'compra'} (${price(mine.low)} – ${price(mine.high)})`, `Em order block de ${sell ? 'venda' : 'compra'}`);
  else if (theirs && near(theirs)) add('orderBlock', 'contra', `Preço em order block de ${sell ? 'compra' : 'venda'} (${price(theirs.low)} – ${price(theirs.high)})`, `Em order block de ${sell ? 'compra' : 'venda'}`);
  else add('orderBlock', 'neutro', 'Sem order block perto do preço');

  // Support / resistance: the extreme of the candles before the last 15 minutes.
  const prior = bars.slice(0, -15);
  if (prior.length >= 15) {
    const mins = prior.length;
    if (sell) {
      const top = Math.max(...prior.map((b) => b.h));
      if (last.c > top) add('level', 'contra', `Fechou acima da máxima dos ${mins} min anteriores (${price(top)}): rompimento`, 'Rompeu a máxima recente');
      else if (last.h >= top - 0.5 * range) add('level', 'favor', `Testando a resistência da máxima de ${mins} min (${price(top)})`, 'Testando resistência');
      else add('level', 'neutro', 'Longe das máximas recentes');
    } else {
      const floor = Math.min(...prior.map((b) => b.l));
      if (last.c < floor) add('level', 'contra', `Fechou abaixo da mínima dos ${mins} min anteriores (${price(floor)}): rompimento`, 'Rompeu a mínima recente');
      else if (last.l <= floor + 0.5 * range) add('level', 'favor', `Testando o suporte da mínima de ${mins} min (${price(floor)})`, 'Testando suporte');
      else add('level', 'neutro', 'Longe das mínimas recentes');
    }
  }

  // Volume (Binance): the last 5 minutes against the ones before.
  if (volumes && volumes.length >= 20) {
    const v = volumes.slice(-60);
    const recent = v.slice(-5).reduce((s, x) => s + x, 0) / 5;
    const before = v.slice(0, -5).reduce((s, x) => s + x, 0) / (v.length - 5);
    if (before > 0) {
      const ratio = recent / before;
      metrics.volumeRatio = ratio;
      if (ratio >= 1.5) add('volume', 'contra', `Volume ${times(ratio)} acima da média: força real no movimento`, `Volume forte (${times(ratio)})`);
      else if (ratio <= 0.8) add('volume', 'favor', `Volume caindo (${times(ratio)} da média): movimento perdendo força`, 'Volume caindo');
      else add('volume', 'neutro', `Volume na média (${times(ratio)})`);
    }
  }

  // Price action of the last candle.
  const span = last.h - last.l;
  const body = Math.abs(last.c - last.o);
  const wick = sell ? last.h - Math.max(last.o, last.c) : Math.min(last.o, last.c) - last.l;
  const withMove = sell ? last.c > last.o : last.c < last.o;
  if (span > 0 && wick >= 0.5 * span && span >= 0.3 * range) add('candle', 'favor', `Pavio de rejeição na última vela (${sell ? 'em cima' : 'embaixo'})`, `Pavio de rejeição ${sell ? 'em cima' : 'embaixo'}`);
  else if (span > 0 && withMove && body >= 0.7 * span && span >= range) add('candle', 'contra', `Última vela de ${sell ? 'alta' : 'queda'} forte, sem rejeição`, `Vela de ${sell ? 'alta' : 'queda'} forte`);
  else add('candle', 'neutro', 'Última vela sem sinal claro');

  // Candles in a row with the move.
  let streak = 0;
  for (let i = bars.length - 1; i >= 0 && (up ? bars[i]!.c > bars[i]!.o : bars[i]!.c < bars[i]!.o); i--) streak++;
  metrics.streak = streak;
  if (streak >= 6) add('streak', 'contra', `${streak} velas de ${up ? 'alta' : 'queda'} seguidas: fluxo insistente`, `${streak} velas de ${up ? 'alta' : 'queda'} seguidas`);
  else if (streak >= 3) add('streak', 'neutro', `${streak} velas de ${up ? 'alta' : 'queda'} seguidas`);

  const favor = items.filter((i) => i.mark === 'favor').length;
  const contra = items.filter((i) => i.mark === 'contra').length;
  const neutro = items.length - favor - contra;
  return { reason, shortReason, items, favor, contra, neutro, risk: riskOf(favor, contra), metrics };
}

/** Bom: at least 3 more for than against, and at most 1 against. Moderado: more for than against. Arriscado: the rest. */
export function riskOf(favor: number, contra: number): Risk {
  if (favor - contra >= 3 && contra <= 1) return 'bom';
  return favor > contra ? 'moderado' : 'arriscado';
}
