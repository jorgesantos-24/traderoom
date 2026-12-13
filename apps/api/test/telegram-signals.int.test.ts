// Requires `npm run dev:deps` and `npm run db:migrate` first.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import type pg from 'pg';
import { Registry } from '@traderoom/shared';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/lib/db.js';
import type { TelegramClient } from '../src/lib/telegram.js';
import { WEEKLY_POSTS, brtAt, brtDay } from '../src/worker/signal-strategy.js';
import { M1_ROOM, SIGNAL_DEFAULTS, TelegramSignals } from '../src/worker/telegram-signals.js';

const envFile = fileURLToPath(new URL('../../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const SYMBOL = 'ZZSIGUSDT';
const DAY = '2030-01-02';
const START = brtAt(DAY, 9);
let pool: pg.Pool;
let assetId: number;

async function clean(): Promise<void> {
  await pool.query('delete from telegram_signals where day = $1', [DAY]);
  await pool.query('delete from telegram_signal_sessions where day = $1', [DAY]);
}

beforeAll(async () => {
  pool = createPool(loadConfig());
  const { rows } = await pool.query<{ id: number }>(
    `insert into assets (symbol, display, binance_stream, enabled, sort) values ($1, 'ZZSIG/USD', 'zzsigusdt@bookTicker', true, 9995)
     on conflict (symbol) do update set enabled = true returning id`,
    [SYMBOL],
  );
  assetId = rows[0]!.id;
  await clean();
  await pool.query('delete from price_snapshots where asset_id = $1', [assetId]);
  // A steady uptrend every 5 s from 210 min before the session (40 five-minute candles) to 100 min after it.
  await pool.query(
    `insert into price_snapshots (asset_id, price, captured_at)
     select $1, 100 + n * 0.001 + (case when n % 7 = 0 then -0.002 else 0 end), $2::timestamptz + n * interval '5 seconds'
       from generate_series(0, 3720) n`,
    [assetId, new Date(START - 210 * 60_000)],
  );
});

afterAll(async () => {
  await clean();
  await pool.query('delete from price_snapshots where asset_id = $1', [assetId]);
  await pool.query('delete from assets where id = $1', [assetId]);
  await pool.end();
});

describe('TelegramSignals', () => {
  it('runs a whole session once: reminder, announcement, 4 M5 signals, their results and the report', async () => {
    const sent: Array<{ id: number; text: string; replyTo: number | null }> = [];
    const telegram: TelegramClient = {
      send: async (text, o) => {
        const id = sent.length + 1;
        sent.push({ id, text, replyTo: o?.replyTo ?? null });
        return id;
      },
      sendPhoto: async (url, caption) => {
        const id = sent.length + 1;
        sent.push({ id, text: `[photo ${url}] ${caption}`, replyTo: null });
        return id;
      },
      sendSticker: async (fileId, o) => {
        const id = sent.length + 1;
        sent.push({ id, text: `[sticker ${fileId}]`, replyTo: o?.replyTo ?? null });
        return id;
      },
    };
    const scores: string[] = [];
    const showcase: TelegramClient = { send: async (text) => (scores.push(text), scores.length), sendPhoto: async () => 0, sendSticker: async () => 0 };
    let now = START - 16 * 60_000;
    const signals = new TelegramSignals(
      { pool, telegram, showcase, log: Fastify({ logger: false }).log, metrics: new Registry(), now: () => now },
      { ...SIGNAL_DEFAULTS, symbols: [SYMBOL], links: { signupUrl: 'https://x.test/register' }, publicOrigin: 'https://x.test', weeklyPosts: [] },
    );
    for (; now <= START + 90 * 60_000; now += 15_000) await signals.tick();
    // A restart replaying the same minutes posts nothing new.
    const before = sent.length;
    for (now = START - 16 * 60_000; now <= START + 90 * 60_000; now += 60_000) await signals.tick();
    expect(sent.length).toBe(before);

    expect(sent[0]!.text).toContain('[photo https://x.test/telegram/manha.jpg] ');
    expect(sent[0]!.text).toContain('Em <b>10 minutos</b> começa a sessão da <b>Manhã</b>');
    expect(sent[1]!.text).toContain('Iniciando sessão da <b>Manhã</b>');
    const posted = sent.filter((m) => m.text.includes('OPERAÇÃO CONFIRMADA'));
    expect(posted.map((m) => m.text.match(/Entrada às: <b>(\d\d:\d\d)/)![1])).toEqual(['09:05', '09:15', '09:25', '09:35']);
    expect(posted.every((m) => m.text.includes('COMPRA') && m.text.includes('5 MINUTOS (M5)'))).toBe(true);
    expect(posted[0]!.text).toContain('1ª Proteção às: 09:10');
    expect(posted[0]!.text).toContain('2ª Proteção às: 09:15');
    const results = sent.filter((m) => m.text.startsWith('[sticker '));
    expect(results.every((m) => m.text === `[sticker ${SIGNAL_DEFAULTS.resultStickers.win}]`)).toBe(true);
    // Each win sticker is followed by the "Green" cheer.
    expect(results.every((m) => sent[m.id]!.text === '<b>Green</b> ✅✅✅✅✅')).toBe(true);
    expect(results.map((m) => m.replyTo)).toEqual(posted.map((m) => m.id));
    const report = sent.at(-1)!.text;
    expect(report).toContain('Relatório da Sessão Manhã');
    expect(report).toContain('Wins: <b>4</b>');
    expect(report).toContain('Taxa de acerto: <b>100%</b>');
    // The same report and the period's score go to the open channel once (the restart above posted nothing more).
    expect(scores).toHaveLength(2);
    expect(scores[0]).toBe(`💎 <b>RESULTADO DA SESSÃO VIP DAS 09:00</b>\n\n${report}`);
    expect(scores[1]).toContain('RESULTADO DA MANHÃ');
    expect(scores[1]).toContain('PLACAR DA MANHÃ: 4 × 0');
    expect(scores[1]).toContain('@JorgeTrader25');

    const { rows } = await pool.query('select result, result_step, message_id from telegram_signals where day = $1 order by seq', [DAY]);
    expect(rows).toEqual(posted.map((m) => ({ result: 'win', result_step: 0, message_id: String(m.id) })));
  });

  it('drops a signal Telegram did not take: no result for it, a fresh entry later', async () => {
    await clean();
    const sent: Array<{ id: number; text: string; replyTo: number | null }> = [];
    let failNextSignal = true;
    const push = (text: string, replyTo: number | null) => (sent.push({ id: sent.length + 1, text, replyTo }), sent.length);
    const telegram: TelegramClient = {
      send: async (text, o) => {
        if (failNextSignal && text.includes('OPERAÇÃO CONFIRMADA')) {
          failNextSignal = false;
          throw new Error('telegram sendMessage failed: fetch failed (ECONNRESET)');
        }
        return push(text, o?.replyTo ?? null);
      },
      sendPhoto: async (_url, caption) => push(caption, null),
      sendSticker: async (fileId, o) => push(`[sticker ${fileId}]`, o?.replyTo ?? null),
    };
    let now = START - 16 * 60_000;
    const signals = new TelegramSignals(
      { pool, telegram, log: Fastify({ logger: false }).log, metrics: new Registry(), now: () => now },
      { ...SIGNAL_DEFAULTS, symbols: [SYMBOL], links: { signupUrl: 'https://x.test/register' }, publicOrigin: 'https://x.test', weeklyPosts: [] },
    );
    for (; now <= START + 90 * 60_000; now += 15_000) await signals.tick();

    const posted = sent.filter((m) => m.text.includes('OPERAÇÃO CONFIRMADA'));
    expect(posted).toHaveLength(4);
    // The failed post was dropped and tried again 20 s later, still in time for the 09:05 entry.
    expect(posted[0]!.text).toContain('Entrada às: <b>09:05');
    const results = sent.filter((m) => m.text.startsWith('[sticker '));
    expect(results.map((m) => m.replyTo)).toEqual(posted.map((m) => m.id));
    const { rows } = await pool.query('select message_id from telegram_signals where day = $1 order by seq', [DAY]);
    expect(rows.map((r) => r.message_id)).toEqual(posted.map((m) => String(m.id)));
  });

  it('stops the session at 2 losses: stop message and score, no more signals, no report', async () => {
    await clean();
    for (const seq of [1, 2]) {
      await pool.query(
        `insert into telegram_signals (day, session, seq, asset_id, display, direction, entry_at, expiry_sec, gales, result, result_step, resolved_at)
         values ($1, 'manha', $2, $3, 'ZZSIG/USD', 'put', $4, 60, 2, 'loss', 2, now())`,
        [DAY, seq, assetId, new Date(START + (seq * 20 - 15) * 60_000)],
      );
    }
    await pool.query(`insert into telegram_signal_sessions (day, session, reminded_at, announced_at) values ($1, 'manha', now(), now())`, [DAY]);
    const sent: string[] = [];
    const scores: string[] = [];
    let now = START + 40 * 60_000;
    const signals = new TelegramSignals(
      {
        pool,
        telegram: { send: async (text) => (sent.push(text), sent.length), sendPhoto: async () => 0, sendSticker: async () => 0 },
        showcase: { send: async (text) => (scores.push(text), scores.length), sendPhoto: async () => 0, sendSticker: async () => 0 },
        log: Fastify({ logger: false }).log,
        metrics: new Registry(),
        now: () => now,
      },
      { ...SIGNAL_DEFAULTS, symbols: [SYMBOL], links: { signupUrl: 'https://x.test/register' }, publicOrigin: 'https://x.test', weeklyPosts: [] },
    );
    for (; now <= START + 90 * 60_000; now += 15_000) await signals.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('STOP LOSS ATINGIDO');
    expect(sent[0]).toContain('Loss: <b>2</b>');
    expect(scores).toHaveLength(2);
    expect(scores[0]).toBe(`💎 <b>RESULTADO DA SESSÃO VIP DAS 09:00</b>\n\n${sent[0]}`);
    expect(scores[1]).toContain('PLACAR DA MANHÃ: 0 × 2');
    expect(scores[1]).toContain('(stop loss)');
    const { rows } = await pool.query('select count(*)::int n from telegram_signals where day = $1', [DAY]);
    expect(rows[0].n).toBe(2);
  });

  it('posts the 21:00 VIP photo and the Corujão photo once each at 21:00 on Monday, Wednesday and Thursday', async () => {
    await clean();
    await pool.query('delete from telegram_posts where day = $1', [DAY]);
    const photos: Array<[string, string]> = [];
    let now = brtAt(DAY, 20, 58); // 2030-01-02 is a Wednesday
    const signals = new TelegramSignals(
      {
        pool,
        telegram: { send: async () => 1, sendPhoto: async (url, caption) => (photos.push([url, caption]), photos.length), sendSticker: async () => 1 },
        log: Fastify({ logger: false }).log,
        metrics: new Registry(),
        now: () => now,
      },
      { ...SIGNAL_DEFAULTS, symbols: [SYMBOL], links: { signupUrl: 'https://x.test/register' }, publicOrigin: 'https://x.test/', weeklyPosts: WEEKLY_POSTS },
    );
    for (; now <= brtAt(DAY, 21, 10); now += 15_000) await signals.tick();
    expect(photos.map((p) => p[0])).toEqual(['https://x.test/telegram/m1-21.jpg', 'https://x.test/telegram/corujao.jpg']);
    expect(photos[0]![1]).toContain('SESSÃO DAS 21:00');
    expect(photos[1]![1]).toContain('Daqui a <b>1 hora</b>');
    expect(photos[1]![1]).toContain('@JorgeTrader25');
    await pool.query('delete from telegram_posts where day = $1', [DAY]);
  });

  it('skips a post on its notDays and keeps it on the other days', async () => {
    await clean();
    const next = brtDay(brtAt(DAY, 12) + 86_400_000);
    await pool.query('delete from telegram_posts where day = any($1::date[])', [[DAY, next]]);
    const photos: string[] = [];
    let now = 0;
    const signals = new TelegramSignals(
      {
        pool,
        telegram: { send: async () => 1, sendPhoto: async (_url, caption) => (photos.push(caption), photos.length), sendSticker: async () => 1 },
        log: Fastify({ logger: false }).log,
        metrics: new Registry(),
        now: () => now,
      },
      {
        ...SIGNAL_DEFAULTS,
        sessions: [],
        symbols: [SYMBOL],
        links: { signupUrl: 'https://x.test/register' },
        publicOrigin: 'https://x.test',
        weeklyPosts: [{ key: 'zz_skip', weekdays: [0, 1, 2, 3, 4, 5, 6], notDays: [DAY], hour: 11, minute: 0, photoPath: '/x.jpg', caption: 'skip test' }],
      },
    );
    for (const d of [DAY, next]) for (now = brtAt(d, 10, 59); now <= brtAt(d, 11, 5); now += 15_000) await signals.tick();
    expect(photos).toEqual(['skip test']);
    const { rows } = await pool.query<{ day: Date }>("select day from telegram_posts where key = 'zz_skip'");
    expect(rows.map((r) => r.day.toISOString().slice(0, 10))).toEqual([next]);
    await pool.query("delete from telegram_posts where key = 'zz_skip'");
  });

  it('posts the report of each VIP session, and the Madrugada result (00 + 03 together) once, with its image, when the 03:00 session ends', async () => {
    await clean();
    const insert = async (session: string, hour: number, results: string[]) => {
      for (const [i, result] of results.entries()) {
        await pool.query(
          `insert into telegram_signals (day, session, seq, asset_id, display, direction, entry_at, expiry_sec, gales, result, result_step, resolved_at)
           values ($1, $2, $3, $4, 'ZZSIG/USD', 'call', $5, 60, 2, $6, 0, now())`,
          [DAY, session, i + 1, assetId, new Date(brtAt(DAY, hour, 5 + i * 4)), result],
        );
      }
      await pool.query(`insert into telegram_signal_sessions (day, session, reminded_at, announced_at) values ($1, $2, now(), now())`, [DAY, session]);
    };
    await insert('m1_madrugada', 0, [...Array(9).fill('win'), 'loss']);
    await insert('m1_03', 3, Array(10).fill('win'));
    const photos: Array<[string, string]> = [];
    const texts: string[] = [];
    let now = brtAt(DAY, 3, 50);
    const signals = new TelegramSignals(
      {
        pool,
        telegram: { send: async () => 1, sendPhoto: async () => 1, sendSticker: async () => 1 },
        showcase: { send: async (t) => (texts.push(t), 1), sendPhoto: async (url, caption) => (photos.push([url, caption]), 1), sendSticker: async () => 1 },
        log: Fastify({ logger: false }).log,
        metrics: new Registry(),
        now: () => now,
      },
      { ...M1_ROOM.options, symbols: [SYMBOL], links: { signupUrl: 'https://x.test/register' }, publicOrigin: 'https://x.test' },
    );
    for (; now <= brtAt(DAY, 4, 0); now += 15_000) await signals.tick();
    // Each session's own report first, then the period's result with its image.
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain('RESULTADO DA SESSÃO VIP DAS 00:00');
    expect(texts[0]).toContain('Wins: <b>9</b>');
    expect(texts[1]).toContain('RESULTADO DA SESSÃO VIP DAS 03:00');
    expect(texts[1]).toContain('Wins: <b>10</b>');
    expect(photos).toHaveLength(1);
    expect(photos[0]![0]).toBe('https://x.test/telegram/resultado-madrugada.jpg');
    expect(photos[0]![1]).toContain('Sessão das 00:00: ✅ <b>9 × 1</b>');
    expect(photos[0]![1]).toContain('Sessão das 03:00: ✅ <b>10 × 0</b>');
    expect(photos[0]![1]).toContain('PLACAR DA MADRUGADA: 19 × 1');
  });

  it('VIP room: nothing before startsAt, then M1 entries against the move, and the 2nd loss ends the session', async () => {
    await clean();
    const start = brtAt(DAY, 14);
    await pool.query(
      `insert into price_snapshots (asset_id, price, captured_at)
       select $1, 200 + n * 0.001 + (case when n % 7 = 0 then -0.002 else 0 end), $2::timestamptz + n * interval '5 seconds'
         from generate_series(0, 2000) n`,
      [assetId, new Date(start - 75 * 60_000)],
    );
    const sent: string[] = [];
    const telegram: TelegramClient = {
      send: async (t) => sent.push(t),
      sendPhoto: async (_url, caption) => sent.push(caption),
      sendSticker: async (id) => sent.push(`[sticker ${id}]`),
    };
    const klineCalls: Array<{ symbol: string; interval: string; limit: number; before?: number }> = [];
    const run = async (startsAt: number) => {
      let now = start - 16 * 60_000;
      const signals = new TelegramSignals(
        {
          pool,
          telegram,
          log: Fastify({ logger: false }).log,
          metrics: new Registry(),
          now: () => now,
          klines: async (symbol, interval, limit, before) => {
            klineCalls.push({ symbol, interval, limit, before });
            return Array.from({ length: limit }, (_, i) => ({ t: before! - (limit - i) * 60_000, o: 1, h: 1, l: 1, c: 1, v: i >= limit - 5 ? 30 : 10 }));
          },
        },
        { ...M1_ROOM.options, startsAt, symbols: [SYMBOL], links: { signupUrl: 'https://x.test/register' }, publicOrigin: 'https://x.test' },
      );
      for (; now <= start + 89 * 60_000; now += 5_000) await signals.tick();
    };
    await run(start + 1);
    expect(sent).toEqual([]);

    await run(start);
    const posted = sent.filter((m) => m.includes('OPERAÇÃO CONFIRMADA'));
    // The price only rises: every entry sells against it and loses, so the session ends at the 2nd loss.
    expect(posted).toHaveLength(2);
    expect(posted.every((m) => m.includes('VENDA') && m.includes('1 MINUTO (M1)') && m.includes('2ª Proteção'))).toBe(true);
    expect(posted[0]).toContain('Entrada às: <b>14:05');
    // Right after each signal, unchanged, its analysis: reason, confluences (volume from Binance, closed minutes only) and risk.
    expect(posted.every((m) => !m.includes('🔍') && !m.includes('Risco:'))).toBe(true);
    const analyses = sent.filter((m) => m.startsWith('🔍'));
    expect(analyses).toHaveLength(2);
    for (const p of posted) expect(sent[sent.indexOf(p) + 1]).toMatch(/^🔍 <b>ZZSIG\/USD<\/b> · 🔴 VENDA \d\d:\d\d\n🎯 Risco: /);
    expect(analyses.every((m) => /📍 .*[\d,]+% em 15 min/.test(m) && m.includes('🔴 Volume forte (3,0x)'))).toBe(true);
    expect(analyses.every((m) => /🎯 Risco: (🟢 <b>BOM|🟡 <b>MODERADO|🔴 <b>ARRISCADO)<\/b>/.test(m))).toBe(true);
    expect(klineCalls.every((k) => k.symbol === SYMBOL && k.interval === '1m' && k.limit === 120 && k.before! % 60_000 === 0)).toBe(true);
    const { rows: kept } = await pool.query<{ risk: string; insight: { items: unknown[]; metrics: { volumeRatio: number; stretch: number } } }>(
      "select risk, insight from telegram_signals where day = $1 and session like 'm1%' order by seq",
      [DAY],
    );
    expect(kept).toHaveLength(2);
    expect(kept.every((k) => ['bom', 'moderado', 'arriscado'].includes(k.risk) && k.insight.metrics.volumeRatio === 3 && k.insight.metrics.stretch > 0 && k.insight.items.length >= 8)).toBe(true);
    expect(sent.filter((m) => m === `[sticker ${SIGNAL_DEFAULTS.resultStickers.loss}]`)).toHaveLength(2);
    expect(sent.filter((m) => m.includes('STOP LOSS ATINGIDO'))).toHaveLength(1);
    expect(sent.at(-1)).toContain('STOP LOSS ATINGIDO');
    expect(sent.at(-1)).toContain('Loss: <b>2</b>');
    expect(sent.at(-1)).toContain('Total de operações: <b>2</b>');
  }, 60_000);
});
