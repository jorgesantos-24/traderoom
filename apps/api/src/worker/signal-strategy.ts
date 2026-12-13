// Pure parts of the Telegram signals: picking an asset and direction from 1-minute closes,
// deciding the result of a signal with protections, the schedule (Brasília time) and the texts.

import { escapeHtml } from '../lib/telegram.js';

export type Direction = 'call' | 'put';
export type SessionKey = 'manha' | 'tarde' | 'noite' | 'extra' | 'vip_manha' | 'vip_tarde' | 'vip_noite' | 'm1_manha' | 'm1_tarde' | 'm1_noite' | 'm1_madrugada'
  | 'm1_03' | 'm1_06' | 'm1_11' | 'm1_14' | 'm1_17' | 'm1_21';

// ---------------------------------------------------------------------------------------------
// Indicators

export function ema(values: readonly number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  let prev = values[0] ?? 0;
  for (let i = 0; i < values.length; i++) {
    prev = i === 0 ? values[0]! : values[i]! * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

/** Wilder's RSI of the last value; null without enough data. */
export function rsi(values: readonly number[], n = 14): number | null {
  if (values.length < n + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = values[i]! - values[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  for (let i = n + 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

export interface Candidate {
  assetId: number;
  direction: Direction;
  /** EMA gap in units of the average 1-minute move: how clear the trend is. */
  strength: number;
  /** Passed the RSI and momentum filters. */
  confirmed: boolean;
}

/**
 * Trend of one asset from its 1-minute closes (oldest first): EMA 9 against EMA 21, confirmed when
 * RSI 14 agrees without being stretched (call 50–70, put 30–50) and the last close is on the trend side
 * of EMA 9. Null without 30 closes or with a flat market.
 */
export function analyze(assetId: number, closes: readonly number[]): Candidate | null {
  if (closes.length < 30) return null;
  const e9 = ema(closes, 9);
  const e21 = ema(closes, 21);
  const last = closes.length - 1;
  const gap = e9[last]! - e21[last]!;
  let move = 0;
  for (let i = closes.length - 14; i <= last; i++) move += Math.abs(closes[i]! - closes[i - 1]!);
  move /= 14;
  if (move === 0 || gap === 0) return null;
  const direction: Direction = gap > 0 ? 'call' : 'put';
  const r = rsi(closes) ?? 50;
  const close = closes[last]!;
  const rsiOk = direction === 'call' ? r > 50 && r < 70 : r > 30 && r < 50;
  const momentumOk = direction === 'call' ? close > e9[last]! : close < e9[last]!;
  return { assetId, direction, strength: Math.abs(gap) / move, confirmed: rsiOk && momentumOk };
}

/** 1-minute closes `analyzeReversal` reads: 60 one-minute returns. */
export const REVERSAL_CLOSES = 61;

/**
 * Reversal, from whole 1-minute closes (oldest first): against the last 15 minutes' move. `strength` is
 * that move in units of what the last hour's volatility makes normal for 15 minutes, so the most stretched
 * asset wins. Null with under half an hour of closes or no move.
 */
export function analyzeReversal(assetId: number, closes: readonly number[]): Candidate | null {
  const list = closes.slice(-REVERSAL_CLOSES);
  if (list.length < 31) return null;
  let sum = 0;
  for (let i = 1; i < list.length; i++) sum += Math.log(list[i]! / list[i - 1]!) ** 2;
  const vol = Math.sqrt(sum / (list.length - 1));
  const move = Math.log(list.at(-1)! / list.at(-16)!);
  if (vol === 0 || move === 0) return null;
  return { assetId, direction: move > 0 ? 'put' : 'call', strength: Math.abs(move) / (vol * Math.sqrt(15)), confirmed: true };
}

/**
 * Best candidate: confirmed ones first, then the clearest trend. Assets in `avoid` (already used in this
 * session) are only taken when nothing else qualifies.
 */
export function pickSignal(candidates: ReadonlyArray<Candidate | null>, avoid: ReadonlySet<number> = new Set()): Candidate | null {
  const list = candidates.filter((c): c is Candidate => c !== null);
  const rank = (c: Candidate) => (c.confirmed ? 1_000_000 : 0) + (avoid.has(c.assetId) ? -2_000_000 : 0) + c.strength;
  list.sort((a, b) => rank(b) - rank(a));
  return list[0] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Result

export interface StepPrices {
  open: number;
  close: number;
}
export type SignalResult = { result: 'win'; step: number } | { result: 'loss' | 'draw' | 'void'; step: number | null };

/**
 * Result of a signal from the prices of its steps (entry, then each protection, same direction).
 * `steps` holds what is known so far, in order; null = no price for that step. Returns null while
 * undecided (no win yet and steps still to come). A tie is refunded on the platform, so it moves on to
 * the next protection; a tie on the last step is a draw.
 */
export function decideSignal(direction: Direction, gales: number, steps: ReadonlyArray<StepPrices | null>): SignalResult | null {
  for (let k = 0; k < steps.length && k <= gales; k++) {
    const s = steps[k];
    if (!s) return { result: 'void', step: k };
    const up = s.close > s.open;
    const down = s.close < s.open;
    if ((direction === 'call' && up) || (direction === 'put' && down)) return { result: 'win', step: k };
    if (k === gales) return { result: up || down ? 'loss' : 'draw', step: k };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Schedule (Brasília, UTC-3 all year since 2019)

const BRT_OFFSET_MS = -3 * 3_600_000;

/**
 * reminderPhoto: path under the site origin of the image sent with the 10-minute reminder.
 * days: only on these Brasília days (one-off sessions); announcePhoto: image sent with the start message.
 */
export interface Session {
  key: SessionKey;
  name: string;
  hour: number;
  reminderPhoto?: string;
  days?: readonly string[];
  announcePhoto?: string;
  /** VIP sessions: image of the period's result in the open channel (sessions with the same name form a period). */
  resultPhoto?: string;
}

export const SESSIONS: ReadonlyArray<Session> = [
  { key: 'manha', name: 'Manhã', hour: 9, reminderPhoto: '/telegram/manha.jpg' },
  { key: 'tarde', name: 'Tarde', hour: 15, reminderPhoto: '/telegram/tarde.jpg' },
  // Extra night session on 24/11 (the 21:00 one was taken by the 18:00 session of the old schedule).
  { key: 'extra', name: 'Noite', hour: 22, days: ['2026-11-24'], reminderPhoto: '/telegram/noite.jpg', announcePhoto: '/telegram/noite.jpg' },
];

/**
 * Sessions of the "SALA DE SINAIS M1" channel (the VIP times), about every 3 hours around the clock, clear of
 * the lives (08, 13, 20) and of the open channel's sessions (09, 15). Each takes 35–55 minutes. The 21:00 one may
 * run into the Corujão (22:00 Mon/Wed/Thu). The 07/12/18 keys of the old schedule are not reused, so a session
 * that already ran today never makes a moved one look done.
 */
export const M1_SESSIONS: ReadonlyArray<Session> = [
  // 00:00: its reminder goes out at 23:50 of the day before.
  { key: 'm1_madrugada', name: 'Madrugada', hour: 0, reminderPhoto: '/telegram/m1-00.jpg' },
  { key: 'm1_03', name: 'Madrugada', hour: 3, reminderPhoto: '/telegram/m1-03.jpg', resultPhoto: '/telegram/resultado-madrugada.jpg' },
  { key: 'm1_06', name: 'Manhã', hour: 6, reminderPhoto: '/telegram/m1-06.jpg' },
  { key: 'm1_11', name: 'Manhã', hour: 11, reminderPhoto: '/telegram/m1-11.jpg', resultPhoto: '/telegram/resultado-manha.jpg' },
  { key: 'm1_14', name: 'Tarde', hour: 14, reminderPhoto: '/telegram/m1-14.jpg' },
  { key: 'm1_17', name: 'Tarde', hour: 17, reminderPhoto: '/telegram/m1-17.jpg', resultPhoto: '/telegram/resultado-tarde.jpg' },
  { key: 'm1_21', name: 'Noite', hour: 21, reminderPhoto: '/telegram/m1-21.jpg', resultPhoto: '/telegram/resultado-noite.jpg' },
];

export interface ScheduleOptions {
  /** Minutes after the session start of the first entry. */
  firstEntryMin: number;
  /** Entries per session (fewer when the stop loss hits). */
  entriesPerSession: number;
  /** The first signal is posted this long before its entry; also the least pause between a result and the next entry. */
  leadMs: number;
  /** Entries fall on this grid (5 min: :00, :05, :10…). */
  gridMs: number;
  /** No new signal this long after the session start (a session that runs late is cut short). */
  sessionMaxMin: number;
}

/**
 * 4 entries per session (open channel: 09 and 15, 8 a day) on the 5-minute grid: the first at 09:05, each next one at the first 5-minute
 * mark at least 2 minutes after the previous result (win at 09:10 → 09:15), posted as soon as that
 * result is out.
 */
export const SCHEDULE_DEFAULTS: ScheduleOptions = { firstEntryMin: 5, entriesPerSession: 4, leadMs: 2 * 60_000, gridMs: 5 * 60_000, sessionMaxMin: 90 };

/**
 * Entry time of a session's next signal: the first `gridMs` mark at or after `base` (first entry, or the
 * previous result + the pause) that is still at least `minNoticeMs` away from now.
 */
export function nextEntryAt(base: number, now: number, gridMs: number, minNoticeMs: number): number {
  return Math.ceil(Math.max(base, now + minNoticeMs) / gridMs) * gridMs;
}

/** 'YYYY-MM-DD' of the Brasília day containing `ms`. */
export function brtDay(ms: number): string {
  return new Date(ms + BRT_OFFSET_MS).toISOString().slice(0, 10);
}

/** UTC instant of `hour`:00 Brasília time on `day`. */
export function brtAt(day: string, hour: number, minute = 0): number {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d, hour, minute) - BRT_OFFSET_MS;
}

export function brtHHMM(ms: number): string {
  return new Date(ms + BRT_OFFSET_MS).toISOString().slice(11, 16);
}

export function brtDDMM(day: string): string {
  return `${day.slice(8, 10)}/${day.slice(5, 7)}`;
}

// ---------------------------------------------------------------------------------------------
// Texts (Telegram HTML)

export interface Links {
  signupUrl: string;
}

const ORDINAL = ['1ª', '2ª', '3ª'];

function footer(links: Links): string {
  return `🔗 <a href="${escapeHtml(links.signupUrl)}">Cadastre-se na corretora!</a>`;
}

export function reminderText(sessionName: string): string {
  return `🔔 Em <b>10 minutos</b> começa a sessão da <b>${sessionName}</b>!

Prepare sua banca e fique de olho no canal. 📊`;
}

function expiryLabel(sec: number): string {
  const m = Math.round(sec / 60);
  return m === 1 ? '1 MINUTO (M1)' : `${m} MINUTOS (M${m})`;
}

/** Fixed weekly posts: on these Brasília weekdays (0 = Sunday) at hour:minute, a photo with a caption. */
export interface WeeklyPost {
  key: string;
  weekdays: readonly number[];
  /** Only on these Brasília days (one-off posts). */
  days?: readonly string[];
  /** Not on these Brasília days (a skipped session). */
  notDays?: readonly string[];
  hour: number;
  minute: number;
  /** Path under the site origin, e.g. /telegram/corujao.jpg. */
  photoPath: string | null;
  caption: string;
}

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const CORUJAO_DAYS = [1, 3, 4]; // Monday, Wednesday, Thursday
const LIVE_REMINDER = ['🔴 Em <b>10 minutos</b> começa a nossa <b>LIVE</b>!', '', 'Fique de olho no canal. 📲'].join('\n');
const CONTACT = ['Quer fazer parte? 👥', 'Manda mensagem agora para 👉 @JorgeTrader25'];
const CORUJAO_NOW = ['🦉 A <b>live do Corujão</b> já começou! Você vai querer perder? 👀🌙', '', ...CONTACT].join('\n');

/** Open channel post at the start of a VIP session (with that session's photo). */
export function vipStartText(hour: number): string {
  const hh = `${String(hour).padStart(2, '0')}:00`;
  return [
    `🚨 <b>COMEÇOU AGORA: SESSÃO DAS ${hh}</b> 🚨`,
    '',
    '🤖 A <b>IA VIP</b> entrou em ação no nosso grupo privado!',
    '',
    '🔥 <b>7 sessões por dia</b>, de madrugada até a noite',
    '🎯 <b>Até 10 entradas</b> em cada sessão',
    '🏆 <b>Placar de cada período</b> aqui no canal',
    '',
    'Vai ficar só de olho ou vem fazer parte? 👀',
    '',
    '💎 <b>Entre para o VIP</b>',
    'Manda mensagem agora para 👉 @JorgeTrader25',
  ].join('\n');
}

// Each VIP session: its photo + invitation in the channel at the start, its result when it ends (vipSessionText), and the period's result when its last session ends (vipResultText).
export const WEEKLY_POSTS: readonly WeeklyPost[] = [
  ...M1_SESSIONS.map((s): WeeklyPost => ({
    key: `vip_${String(s.hour).padStart(2, '0')}_now`,
    weekdays: EVERY_DAY,
    hour: s.hour,
    minute: 0,
    photoPath: s.reminderPhoto ?? null,
    caption: vipStartText(s.hour),
    // The VIP room skips its 11:00 session on 2026-12-13 (paused to announce the "Análise do ativo").
    ...(s.hour === 11 ? { notDays: ['2026-12-13'] } : {}),
  })),
  // Reminders 10 minutes before the lives at 08:00, 13:00 and 20:00.
  { key: 'live_08', weekdays: EVERY_DAY, hour: 7, minute: 50, photoPath: null, caption: LIVE_REMINDER },
  { key: 'live_13', weekdays: EVERY_DAY, hour: 12, minute: 50, photoPath: null, caption: LIVE_REMINDER },
  { key: 'live_20', weekdays: EVERY_DAY, hour: 19, minute: 50, photoPath: null, caption: LIVE_REMINDER },
  {
    key: 'corujao',
    weekdays: CORUJAO_DAYS,
    hour: 21,
    minute: 0,
    photoPath: '/telegram/corujao.jpg',
    caption: [
      '🦉 <b>SESSÃO DO CORUJÃO</b> 🌙',
      '',
      'Daqui a <b>1 hora</b> começa a sessão do Corujão com o <b>Trader Jorge</b>! Vamos atrás das <b>melhores movimentações do mercado</b>. 📈',
      '',
      'Quer fazer parte? 👥',
      'Manda mensagem agora para 👉 @JorgeTrader25',
    ].join('\n'),
  },
  { key: 'corujao_now', weekdays: CORUJAO_DAYS, hour: 22, minute: 0, photoPath: null, caption: CORUJAO_NOW },
  // One-off: launch of the 00:00 VIP session (40 operations a day).
  {
    key: 'vip_madrugada_launch',
    weekdays: EVERY_DAY,
    days: ['2026-11-26'],
    hour: 22,
    minute: 0,
    photoPath: '/telegram/m1-madrugada.jpg',
    caption: [
      '🚨 <b>NOVIDADE NO VIP: AGORA SÃO 40 OPERAÇÕES POR DIA</b> 🚨',
      '',
      'Quem está no nosso grupo VIP já sabe: o ritmo lá dentro é outro. E agora ficou ainda melhor. 👀',
      '',
      '🌙 Lançamos a <b>SESSÃO DA MADRUGADA</b>, à <b>meia-noite (horário de Brasília)</b>!',
      '',
      'Os horários do VIP ficam assim:',
      '☀️ 07h',
      '🌤 12h',
      '🌆 18h',
      '🌙 <b>00h (NOVA)</b>',
      '',
      'São <b>10 operações por sessão</b>, com até 2 proteções e resultado real postado. São <b>40 oportunidades por dia</b> para você operar no horário que encaixa na sua rotina. Trabalha de dia? A madrugada é sua. 💸',
      '',
      'Enquanto aqui no canal saem algumas entradas por dia, lá dentro o mercado não para. Cada sessão que você perde é uma chance que fica para trás.',
      '',
      '⚠️ A primeira Sessão da Madrugada é <b>HOJE, à meia-noite</b>.',
      '',
      ...CONTACT,
    ].join('\n'),
  },
];

/** Brasília weekday (0 = Sunday) of a 'YYYY-MM-DD' day. */
export function brtWeekday(day: string): number {
  return new Date(`${day}T12:00:00Z`).getUTCDay();
}

export function announceText(sessionName: string): string {
  return `⏳ Iniciando sessão da <b>${sessionName}</b> em alguns minutos...\n\nFique atento às entradas! 📊`;
}

export function signalText(s: { display: string; direction: Direction; entryAt: number; expirySec: number; gales: number }, links: Links): string {
  const analysis = s.direction === 'call' ? '🟢 COMPRA ⬆️' : '🔴 VENDA ⬇️';
  const lines = [
    '📊 <b>OPERAÇÃO CONFIRMADA</b> 📊',
    '',
    `📈 Ativo: <b>${escapeHtml(s.display)}</b>`,
    `⏰ Entrada às: <b>${brtHHMM(s.entryAt)}</b>`,
    `⌛ Expiração: <b>${expiryLabel(s.expirySec)}</b>`,
    `📌 Análise: <b>${analysis}</b>`,
  ];
  if (s.gales > 0) {
    lines.push('', `🛡 Até ${s.gales} ${s.gales === 1 ? 'proteção' : 'proteções'}, se necessário!`);
    for (let k = 1; k <= s.gales; k++) lines.push(`${ORDINAL[k - 1]} Proteção às: ${brtHHMM(s.entryAt + k * s.expirySec * 1000)}`);
    lines.push('Obs: entrar 1s antes dos horários acima.', '', '⚠️ Cada proteção aumenta o valor em risco. Opere com responsabilidade.');
  } else {
    lines.push('', 'Obs: entrar 1s antes do horário acima.');
  }
  lines.push('', footer(links));
  return lines.join('\n');
}

const MARK = { favor: '🟢', contra: '🔴', neutro: '⚪' } as const;
const RISK = { bom: '🟢 <b>BOM</b>', moderado: '🟡 <b>MODERADO</b>', arriscado: '🔴 <b>ARRISCADO</b>' } as const;

/**
 * Second message of a VIP M1 entry, right after the signal, short enough to read before entering: the risk first,
 * then only the confluences for (green) and against (red), and the reason in one line. Neutral ones stay out.
 */
export function analysisText(
  s: { display: string; direction: Direction; entryAt: number },
  a: { shortReason: string; items: ReadonlyArray<{ mark: 'favor' | 'contra' | 'neutro'; short: string }>; risk: 'bom' | 'moderado' | 'arriscado' },
): string {
  const strong = [...a.items.filter((i) => i.mark === 'favor'), ...a.items.filter((i) => i.mark === 'contra')];
  return [
    `🔍 <b>${escapeHtml(s.display)}</b> · ${s.direction === 'call' ? '🟢 COMPRA' : '🔴 VENDA'} ${brtHHMM(s.entryAt)}`,
    `🎯 Risco: ${RISK[a.risk]}`,
    '',
    ...(strong.length ? strong.map((i) => `${MARK[i.mark]} ${escapeHtml(i.short)}`) : ['⚪ Mercado calmo, sem sinais fortes']),
    '',
    `📍 ${escapeHtml(a.shortReason)}`,
  ].join('\n');
}

export function resultLabel(r: { result: string; result_step: number | null }): string {
  if (r.result === 'win') return r.result_step ? `✅ WIN na ${ORDINAL[r.result_step - 1]} proteção` : '✅ WIN';
  if (r.result === 'loss') return '❌ LOSS';
  if (r.result === 'draw') return '⚪ EMPATE (valor devolvido)';
  return '⚠️ ANULADA (sem cotação)';
}

export function resultText(r: { display: string; result: string; result_step: number | null }): string {
  return `<b>${resultLabel(r)}</b> — ${escapeHtml(r.display)}`;
}

type ReportRow = { display: string; entry_at: Date; direction: Direction; result: string; result_step: number | null };

export function reportText(sessionName: string, day: string, rows: ReadonlyArray<ReportRow>, links: Links): string {
  return summary(`📋 <b>Relatório da Sessão ${sessionName}</b> — ${brtDDMM(day)}`, rows, links);
}

export function stopLossText(sessionName: string, day: string, rows: ReadonlyArray<ReportRow>, losses: number, links: Links): string {
  const head = [
    '🛑 <b>STOP LOSS ATINGIDO</b> 🛑',
    '',
    `Batemos ${losses} loss e a sessão da <b>${sessionName}</b> foi encerrada por aqui. Gerenciamento em primeiro lugar!`,
    'Voltamos na próxima sessão. 💪',
    '',
    `📋 <b>Resumo da Sessão ${sessionName}</b> — ${brtDDMM(day)}`,
  ].join('\n');
  return summary(head, rows, links);
}

/**
 * A VIP session's report or stop-loss message as posted in the open channel: the same text under a title, since
 * that channel has its own sessions with the same names.
 */
export function vipSessionText(hour: number, text: string): string {
  return `💎 <b>RESULTADO DA SESSÃO VIP DAS ${String(hour).padStart(2, '0')}:00</b>\n\n${text}`;
}

const SESSION_EMOJI: Record<string, string> = { Madrugada: '🌙', Manhã: '☀️', Tarde: '🌤', Noite: '🌆' };

export interface VipPart {
  hour: number;
  rows: ReadonlyArray<{ result: string }>;
  /** Ended early at the stop loss. */
  stopped: boolean;
}

/**
 * Open channel post when the last VIP session of a period ends (Madrugada = 00 + 03, Manhã = 06 + 11…): each
 * session's score and the period's total (wins × losses; draws and voids left out), and the invitation.
 */
export function vipResultText(period: string, day: string, parts: readonly VipPart[]): string {
  const count = (rows: VipPart['rows'], r: string) => rows.filter((x) => x.result === r).length;
  const wins = parts.reduce((n, p) => n + count(p.rows, 'win'), 0);
  const losses = parts.reduce((n, p) => n + count(p.rows, 'loss'), 0);
  const decided = wins + losses;
  const lines = [
    `${SESSION_EMOJI[period] ?? '💎'} <b>RESULTADO DA ${period.toUpperCase()}</b> — ${brtDDMM(day)}`,
    '',
    '🤖 Resultado da nossa <b>IA VIP</b> no grupo privado:',
    '',
  ];
  for (const p of parts) {
    const hh = `${String(p.hour).padStart(2, '0')}:00`;
    lines.push(`⏰ Sessão das ${hh}: ✅ <b>${count(p.rows, 'win')} × ${count(p.rows, 'loss')}</b> ❌${p.stopped ? ' (stop loss)' : ''}`);
  }
  lines.push(
    '',
    `🏆 <b>PLACAR DA ${period.toUpperCase()}: ${wins} × ${losses}</b>`,
    `🎯 Assertividade: <b>${decided ? Math.round((wins / decided) * 100) : 0}%</b>`,
    '',
    'Lá dentro são <b>7 sessões por dia</b>, 24 horas, com entradas da IA e resultado real postado. 💸',
    '',
    'Quer fazer parte da nossa <b>IA VIP</b>? 💎',
    'Manda mensagem agora para 👉 @JorgeTrader25',
  );
  return lines.join('\n');
}

function summary(head: string, rows: ReadonlyArray<ReportRow>, links: Links): string {
  const wins = rows.filter((r) => r.result === 'win').length;
  const losses = rows.filter((r) => r.result === 'loss').length;
  const decided = wins + losses;
  const lines = [head, ''];
  for (const r of rows) {
    const icon = r.result === 'win' ? '✅' : r.result === 'loss' ? '❌' : r.result === 'draw' ? '⚪' : '⚠️';
    // Only the outcome: no direction, no protection step.
    lines.push(`${brtHHMM(r.entry_at.getTime())} ${escapeHtml(r.display)} ${icon}`);
  }
  lines.push(
    '',
    `✅ Wins: <b>${wins}</b>`,
    `❌ Loss: <b>${losses}</b>`,
    `📊 Total de operações: <b>${rows.length}</b>`,
    `🎯 Taxa de acerto: <b>${decided ? Math.round((wins / decided) * 100) : 0}%</b>`,
    '',
    footer(links),
  );
  return lines.join('\n');
}
