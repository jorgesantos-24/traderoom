import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { Counter, Registry } from '@traderoom/shared';
import type { TelegramClient } from '../lib/telegram.js';
import type { KlinesFetcher } from '../lib/binance.js';
import { ANALYSIS_BARS, analyzeEntry, type Analysis, type Bar } from './signal-insight.js';
import {
  SCHEDULE_DEFAULTS,
  SESSIONS,
  WEEKLY_POSTS,
  M1_SESSIONS,
  brtWeekday,
  nextEntryAt,
  REVERSAL_CLOSES,
  analyze,
  analyzeReversal,
  analysisText,
  announceText,
  reminderText,
  brtAt,
  brtDay,
  decideSignal,
  pickSignal,
  reportText,
  resultText,
  signalText,
  stopLossText,
  vipResultText,
  vipSessionText,
  type Direction,
  type Links,
  type ScheduleOptions,
  type Session,
  type StepPrices,
  type WeeklyPost,
} from './signal-strategy.js';

export interface SignalOptions extends ScheduleOptions {
  /** Name of the chat in logs and metrics (one instance per chat). */
  room: string;
  /** Sessions of this chat; their keys must be unique across chats (they key the state tables). */
  sessions: readonly Session[];
  /** Sessions that start before this instant (epoch ms) do not run. */
  startsAt?: number;
  /**
   * trend: EMA/RSI on candles as long as the expiry, rotating the assets. reversal: against the most
   * stretched 15-minute move of any asset, on whole 1-minute candles.
   */
  picker: 'trend' | 'reversal';
  /** Symbols the signals may use (enabled ones only). */
  symbols: readonly string[];
  expirySec: number;
  gales: number;
  tickMs: number;
  /** Losses that end a session early (0 = never). */
  stopLoss: number;
  links: Links;
  /** Site origin for photo URLs (https://kydeninvest.com). */
  publicOrigin: string;
  weeklyPosts: readonly WeeklyPost[];
  /** Sticker file_ids posted instead of the result text (draws and voids keep the text). */
  resultStickers: { win: string; loss: string };
  /** After each signal, a second message with its analysis (reason, confluences, risk); reversal picker only. */
  insights?: boolean;
  /** Entries before this instant (epoch ms) go out without the analysis. */
  insightsFrom?: number;
}

export interface SignalDeps {
  pool: pg.Pool;
  telegram: TelegramClient;
  log: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
  metrics: Registry;
  now?: () => number;
  /** Open channel: gets each session's result when it ends, and the period's score after its last one (set for the VIP M1 room only). */
  showcase?: TelegramClient;
  /** Binance 1-minute volumes for the analysis; without it the analysis leaves volume out. */
  klines?: KlinesFetcher;
}

/** A snapshot counts as the price at t only if it is at most this old (same rule as settlement). */
const PRICE_WINDOW_SEC = 10;
/** Wait after a step ends so its closing snapshot is in the database. */
const SETTLE_DELAY_MS = 3_000;
/** The announcement is only posted in the first minutes of a session (not after a long downtime). */
const ANNOUNCE_WINDOW_MS = 4 * 60_000;
/** The reminder goes out this long before a session starts. */
const REMINDER_BEFORE_MS = 10 * 60_000;
/** Sent right after the win sticker. */
const WIN_CHEER = '<b>Green</b> ✅✅✅✅✅';
/** A signal is not posted when its entry is closer than this. */
const MIN_NOTICE_MS = 60_000;
/** Candles (of the signal's expiry) read for the analysis; it needs at least 30. */
const ANALYSIS_CANDLES = 40;
/** After a signal that could not be delivered, wait this long before trying a new one. */
const SIGNAL_RETRY_PAUSE_MS = 20_000;

/**
 * Posts the daily signals to Telegram: per session an announcement, one signal before each entry,
 * the real result of each signal (platform prices, same rule as order settlement) as a reply to it,
 * and a report once all are decided. State lives in Postgres; each message is claimed by a row
 * before sending, so restarts never repeat one (a send that fails is logged and skipped; a signal
 * that fails is dropped, so no result goes out for an entry nobody saw).
 */
export class TelegramSignals {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly sent: Counter;
  private readonly failed: Counter;
  private readonly keys: string[];
  /** Per day/session: no new signal before this time, after one could not be delivered. */
  private readonly signalRetryAt = new Map<string, number>();

  constructor(
    private readonly deps: SignalDeps,
    private readonly opts: SignalOptions,
  ) {
    let c = COUNTERS.get(deps.metrics);
    if (!c) {
      c = {
        sent: deps.metrics.counter('telegram_messages_sent_total', 'Messages posted to the Telegram signals chats.'),
        failed: deps.metrics.counter('telegram_messages_failed_total', 'Telegram signal messages that failed to send.'),
      };
      COUNTERS.set(deps.metrics, c);
    }
    this.sent = c.sent;
    this.failed = c.failed;
    this.keys = opts.sessions.map((s) => s.key);
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** One pass over today's sessions. Never throws. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.now();
      const day = brtDay(now);
      // Today's sessions, plus yesterday's still running past midnight and tomorrow's 00:00 one whose
      // reminder goes out at 23:50 today.
      const slackMs = (this.opts.sessionMaxMin + 60) * 60_000;
      const sessionsOn = (d: string) =>
        this.opts.sessions
          .filter((s) => !s.days || s.days.includes(d))
          .map((s) => ({ s, day: d, start: brtAt(d, s.hour) }))
          .filter((r) => r.start >= (this.opts.startsAt ?? 0));
      const runs = [
        ...sessionsOn(brtDay(now - 86_400_000)).filter((r) => now < r.start + slackMs),
        ...sessionsOn(day),
        ...sessionsOn(brtDay(now + 86_400_000)).filter((r) => now >= r.start - REMINDER_BEFORE_MS),
      ];
      for (const { s, day: d, start } of runs) {
        if (now >= start - REMINDER_BEFORE_MS && now < start - REMINDER_BEFORE_MS + ANNOUNCE_WINDOW_MS) await this.remind(d, s.key, s.name, s.reminderPhoto);
        if (now < start) continue;
        if (now < start + ANNOUNCE_WINDOW_MS) await this.announce(d, s.key, s.name, s.announcePhoto);
        if (now < start + this.opts.sessionMaxMin * 60_000) await this.next(d, s.key, start, now);
      }
      for (const p of this.opts.weeklyPosts) {
        const at = brtAt(day, p.hour, p.minute);
        if (p.weekdays.includes(brtWeekday(day)) && (!p.days || p.days.includes(day)) && now >= at && now < at + ANNOUNCE_WINDOW_MS) await this.weekly(day, p);
      }
      await this.resolve(now);
      for (const { s, day: d, start } of runs) {
        if (now >= start) await this.stopLoss(d, s.key, s.name);
      }
      for (const { s, day: d, start } of runs) {
        if (now >= start) await this.report(d, s.key, s.name, now >= start + this.opts.sessionMaxMin * 60_000);
      }
    } catch (err) {
      this.deps.log.error({ err }, 'telegram signals tick failed');
    } finally {
      this.running = false;
    }
  }

  private async send(what: string, text: string, replyTo?: number | null): Promise<number | null> {
    try {
      const id = await this.deps.telegram.send(text, { replyTo });
      this.sent.inc({ kind: what, room: this.opts.room });
      return id;
    } catch (err) {
      this.failed.inc({ kind: what, room: this.opts.room });
      this.deps.log.error({ err: (err as Error).message, what, room: this.opts.room }, 'telegram send failed');
      return null;
    }
  }

  private async remind(day: string, session: string, name: string, photo?: string): Promise<void> {
    const r = await this.deps.pool.query(
      `insert into telegram_signal_sessions (day, session, reminded_at) values ($1, $2, now())
       on conflict (day, session) do update set reminded_at = now() where telegram_signal_sessions.reminded_at is null
       returning 1`,
      [day, session],
    );
    if (r.rowCount) await this.photoOrText('reminder', photo ?? null, reminderText(name));
  }

  private async weekly(day: string, p: WeeklyPost): Promise<void> {
    const r = await this.deps.pool.query('insert into telegram_posts (day, key) values ($1, $2) on conflict do nothing returning 1', [day, p.key]);
    if (!r.rowCount) return;
    await this.photoOrText(`post_${p.key}`, p.photoPath, p.caption);
  }

  /** Photo with the text as caption; if the photo fails, the text alone. */
  private async photoOrText(what: string, photoPath: string | null, text: string): Promise<void> {
    if (photoPath) {
      try {
        await this.deps.telegram.sendPhoto(`${this.opts.publicOrigin.replace(/\/$/, '')}${photoPath}`, text);
        this.sent.inc({ kind: what, room: this.opts.room });
        return;
      } catch (err) {
        this.failed.inc({ kind: `${what}_photo`, room: this.opts.room });
        this.deps.log.warn({ err: (err as Error).message, what }, 'telegram photo failed; sending the text only');
      }
    }
    await this.send(what, text);
  }

  private async announce(day: string, session: string, name: string, photo?: string): Promise<void> {
    const r = await this.deps.pool.query(
      `insert into telegram_signal_sessions (day, session, announced_at) values ($1, $2, now())
       on conflict (day, session) do update set announced_at = now() where telegram_signal_sessions.announced_at is null
       returning 1`,
      [day, session],
    );
    if (r.rowCount) await this.photoOrText('announce', photo ?? null, announceText(name));
  }

  /**
   * Posts the session's next signal when it is due: the first one `leadMs` before start + firstEntryMin,
   * each later one as soon as the previous result is out (entry on the next 5-minute mark at least
   * `leadMs` after that result).
   */
  private async next(day: string, session: string, start: number, now: number): Promise<void> {
    const { rows } = await this.deps.pool.query<{ entry_at: Date; expiry_sec: number; gales: number; result: string | null; result_step: number | null }>(
      'select entry_at, expiry_sec, gales, result, result_step from telegram_signals where day = $1 and session = $2 order by seq',
      [day, session],
    );
    if (rows.length >= this.opts.entriesPerSession || rows.some((r) => r.result === null)) return;
    const last = rows.at(-1);
    // The previous signal ended when its deciding step closed; the next one is posted right then.
    const base = last
      ? last.entry_at.getTime() + ((last.result_step ?? last.gales) + 1) * last.expiry_sec * 1000 + this.opts.leadMs
      : start + this.opts.firstEntryMin * 60_000;
    if (now < base - this.opts.leadMs) return;
    await this.post(day, session, rows.length + 1, nextEntryAt(base, now, this.opts.gridMs, MIN_NOTICE_MS));
  }

  private async post(day: string, session: string, seq: number, entryAt: number): Promise<void> {
    if (this.now() < (this.signalRetryAt.get(`${day}/${session}`) ?? 0)) return;
    const exists = await this.deps.pool.query('select 1 from telegram_signals where day = $1 and session = $2 and seq = $3', [day, session, seq]);
    if (exists.rowCount) return;
    // Stopped sessions post nothing more; and a signal waits for the previous one's result, so the stop
    // loss is known before the next entry goes out.
    const gate = await this.deps.pool.query<{ stopped: boolean; open: boolean; losses: number }>(
      `select exists (select 1 from telegram_signal_sessions where day = $1 and session = $2 and stopped_at is not null) as stopped,
              exists (select 1 from telegram_signals where day = $1 and session = $2 and seq < $3 and result is null) as open,
              (select count(*)::int from telegram_signals where day = $1 and session = $2 and result = 'loss') as losses`,
      [day, session, seq],
    );
    const g = gate.rows[0];
    if (!g || g.stopped || g.open || (this.opts.stopLoss > 0 && g.losses >= this.opts.stopLoss)) return;

    const { rows: assets } = await this.deps.pool.query<{ id: number; symbol: string; display: string }>(
      'select id, symbol, display from assets where enabled and symbol = any($1::text[])',
      [this.opts.symbols],
    );
    if (assets.length === 0) {
      this.deps.log.warn({ symbols: this.opts.symbols }, 'telegram signals: no enabled asset to use');
      return;
    }
    const now = this.now();
    const reversal = this.opts.picker === 'reversal';
    // Trend: closes of candles as long as the expiry (M5 → 5-minute candles), the one still forming included.
    // Reversal: whole 1-minute candles only.
    const bucketMs = reversal ? 60_000 : this.opts.expirySec * 1000;
    const until = reversal ? Math.floor(now / bucketMs) * bucketMs : now;
    const count = reversal ? REVERSAL_CLOSES : ANALYSIS_CANDLES;
    const { rows: candles } = await this.deps.pool.query<{ asset_id: number; c: string }>(
      `select asset_id, (array_agg(price order by captured_at desc))[1]::text as c
         from price_snapshots
        where asset_id = any($1::int[]) and captured_at >= $2 and captured_at < $3
        group by asset_id, date_bin(make_interval(secs => $4), captured_at, timestamptz 'epoch')
        order by asset_id, date_bin(make_interval(secs => $4), captured_at, timestamptz 'epoch')`,
      [assets.map((a) => a.id), new Date(until - count * bucketMs), new Date(until), bucketMs / 1000],
    );
    const closes = new Map<number, number[]>();
    for (const c of candles) {
      const list = closes.get(c.asset_id) ?? [];
      list.push(Number(c.c));
      closes.set(c.asset_id, list);
    }
    const { rows: used } = await this.deps.pool.query<{ asset_id: number }>(
      'select asset_id from telegram_signals where day = $1 and session = $2',
      [day, session],
    );
    const pick = reversal
      ? pickSignal(assets.map((a) => analyzeReversal(a.id, closes.get(a.id) ?? [])))
      : pickSignal(
          assets.map((a) => analyze(a.id, closes.get(a.id) ?? [])),
          new Set(used.map((u) => u.asset_id)),
        );
    if (!pick) {
      this.deps.log.warn({ day, session, seq }, 'telegram signals: no asset with enough price history; entry skipped');
      return;
    }
    const asset = assets.find((a) => a.id === pick.assetId)!;
    const display = asset.display;
    const insight = this.opts.insights && reversal && entryAt >= (this.opts.insightsFrom ?? 0) ? await this.analysis(pick.assetId, asset.symbol, pick.direction, until, seq) : null;
    const ins = await this.deps.pool.query<{ id: string }>(
      `insert into telegram_signals (day, session, seq, asset_id, display, direction, entry_at, expiry_sec, gales, risk, insight)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (day, session, seq) do nothing returning id`,
      [day, session, seq, pick.assetId, display, pick.direction, new Date(entryAt), this.opts.expirySec, this.opts.gales, insight?.risk ?? null, insight ? JSON.stringify(insight) : null],
    );
    const id = ins.rows[0]?.id;
    if (!id) return;
    const text = signalText({ display, direction: pick.direction, entryAt, expirySec: this.opts.expirySec, gales: this.opts.gales }, this.opts.links);
    const messageId = await this.send('signal', text);
    if (messageId === null) {
      // Nobody saw this entry: drop it so no result is posted for it and the score leaves it out. A later
      // tick picks a fresh entry (after a short pause, so an outage is not hammered every tick).
      await this.deps.pool.query('delete from telegram_signals where id = $1', [id]);
      this.signalRetryAt.set(`${day}/${session}`, this.now() + SIGNAL_RETRY_PAUSE_MS);
      this.deps.log.warn({ room: this.opts.room, day, session, seq, display }, 'telegram signal not delivered; entry dropped');
      return;
    }
    await this.deps.pool.query('update telegram_signals set message_id = $2 where id = $1', [id, messageId]);
    if (insight) await this.send('analysis', analysisText({ display, direction: pick.direction, entryAt }, insight));
    this.deps.log.info({ room: this.opts.room, day, session, seq, display, direction: pick.direction, strength: pick.strength, confirmed: pick.confirmed }, 'telegram signal posted');
  }

  /**
   * Analysis of the chosen entry from the platform's own whole 1-minute candles (the last ANALYSIS_BARS), with
   * Binance volumes when they come in time (without them the analysis leaves volume out).
   */
  private async analysis(assetId: number, symbol: string, direction: Direction, until: number, seq: number): Promise<Analysis | null> {
    let volumes: number[] | null = null;
    if (this.deps.klines) {
      try {
        // Only closed minutes, like the candles.
        volumes = (await this.deps.klines(symbol, '1m', ANALYSIS_BARS, until)).map((c) => c.v);
      } catch (err) {
        this.deps.log.warn({ err: (err as Error).message, symbol }, 'telegram signal analysis: no volumes');
      }
    }
    try {
      const { rows } = await this.deps.pool.query<{ t: Date; o: string; h: string; l: string; c: string }>(
        `select date_bin('1 minute', captured_at, timestamptz 'epoch') as t,
                (array_agg(price order by captured_at))[1]::text as o, max(price)::text as h, min(price)::text as l,
                (array_agg(price order by captured_at desc))[1]::text as c
           from price_snapshots
          where asset_id = $1 and captured_at >= $2 and captured_at < $3
          group by 1 order by 1`,
        [assetId, new Date(until - ANALYSIS_BARS * 60_000), new Date(until)],
      );
      const bars: Bar[] = rows.map((r) => ({ t: r.t.getTime(), o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c) }));
      return analyzeEntry(direction, bars, volumes, seq);
    } catch (err) {
      this.deps.log.error({ err: (err as Error).message, symbol }, 'telegram signal analysis failed');
      return null;
    }
  }

  private async priceAt(assetId: number, t: number): Promise<number | null> {
    const { rows } = await this.deps.pool.query<{ price: string }>(
      `select price::text as price from price_snapshots
        where asset_id = $1 and captured_at <= $2 and captured_at >= $2 - make_interval(secs => $3)
        order by captured_at desc limit 1`,
      [assetId, new Date(t), PRICE_WINDOW_SEC],
    );
    return rows[0] ? Number(rows[0].price) : null;
  }

  private async resolve(now: number): Promise<void> {
    const { rows } = await this.deps.pool.query<{
      id: string;
      asset_id: number;
      display: string;
      direction: Direction;
      entry_at: Date;
      expiry_sec: number;
      gales: number;
      message_id: string | null;
    }>(
      `select id, asset_id, display, direction, entry_at, expiry_sec, gales, message_id
         from telegram_signals where result is null and entry_at <= $1 and session = any($2::text[]) order by entry_at`,
      [new Date(now), this.keys],
    );
    for (const s of rows) {
      const entry = s.entry_at.getTime();
      const stepMs = s.expiry_sec * 1000;
      const steps: Array<StepPrices | null> = [];
      for (let k = 0; k <= s.gales; k++) {
        const end = entry + (k + 1) * stepMs;
        if (now < end + SETTLE_DELAY_MS) break;
        const open = await this.priceAt(s.asset_id, entry + k * stepMs);
        const close = await this.priceAt(s.asset_id, end);
        steps.push(open === null || close === null ? null : { open, close });
      }
      const decided = decideSignal(s.direction, s.gales, steps);
      if (!decided) continue;
      const upd = await this.deps.pool.query(
        `update telegram_signals set result = $2, result_step = $3, resolved_at = now() where id = $1 and result is null`,
        [s.id, decided.result, decided.step],
      );
      if (!upd.rowCount) continue;
      await this.postResult(s.display, decided.result, decided.step, s.message_id ? Number(s.message_id) : null);
      this.deps.log.info({ id: s.id, display: s.display, ...decided }, 'telegram signal resolved');
    }
  }

  /** Win and loss go out as a sticker only (reply to the signal); if the sticker fails, the text. */
  private async postResult(display: string, result: string, step: number | null, replyTo: number | null): Promise<void> {
    const sticker = result === 'win' ? this.opts.resultStickers.win : result === 'loss' ? this.opts.resultStickers.loss : null;
    if (sticker) {
      try {
        await this.deps.telegram.sendSticker(sticker, { replyTo });
        this.sent.inc({ kind: 'result', room: this.opts.room });
        if (result === 'win') await this.send('green', WIN_CHEER);
        return;
      } catch (err) {
        this.failed.inc({ kind: 'result_sticker', room: this.opts.room });
        this.deps.log.warn({ err: (err as Error).message, result }, 'telegram sticker failed; sending the text');
      }
    }
    await this.send('result', resultText({ display, result, result_step: step }), replyTo);
  }

  private async sessionRows(day: string, session: string) {
    const { rows } = await this.deps.pool.query<{
      display: string;
      entry_at: Date;
      direction: Direction;
      result: string | null;
      result_step: number | null;
    }>('select display, entry_at, direction, result, result_step from telegram_signals where day = $1 and session = $2 order by seq', [day, session]);
    return rows;
  }

  private async stopLoss(day: string, session: string, name: string): Promise<void> {
    if (this.opts.stopLoss <= 0) return;
    const rows = await this.sessionRows(day, session);
    const losses = rows.filter((r) => r.result === 'loss').length;
    if (losses < this.opts.stopLoss) return;
    const claim = await this.deps.pool.query(
      `insert into telegram_signal_sessions (day, session, stopped_at, reported_at) values ($1, $2, now(), now())
       on conflict (day, session) do update set stopped_at = now(), reported_at = coalesce(telegram_signal_sessions.reported_at, now())
       where telegram_signal_sessions.stopped_at is null
       returning 1`,
      [day, session],
    );
    if (!claim.rowCount) return;
    const done = rows.filter((r): r is (typeof rows)[number] & { result: string } => r.result !== null);
    const text = stopLossText(name, day, done, losses, this.opts.links);
    await this.send('stop_loss', text);
    await this.showcaseSession(session, text);
    await this.showcase(session, day);
    this.deps.log.info({ day, session, losses }, 'telegram signals: stop loss reached');
  }

  /** Once every entry is decided (all of them, or fewer when the session ran out of time). */
  private async report(day: string, session: string, name: string, timeUp: boolean): Promise<void> {
    const rows = await this.sessionRows(day, session);
    if (rows.length === 0 || rows.some((r) => r.result === null)) return;
    if (rows.length < this.opts.entriesPerSession && !timeUp) return;
    const claim = await this.deps.pool.query(
      `insert into telegram_signal_sessions (day, session, reported_at) values ($1, $2, now())
       on conflict (day, session) do update set reported_at = now() where telegram_signal_sessions.reported_at is null
       returning 1`,
      [day, session],
    );
    if (!claim.rowCount) return;
    const done = rows as Array<(typeof rows)[number] & { result: string }>;
    const text = reportText(name, day, done, this.opts.links);
    await this.send('report', text);
    await this.showcaseSession(session, text);
    await this.showcase(session, day);
  }

  /** The room's own end-of-session message (report or stop loss), also posted in the open channel. */
  private async showcaseSession(session: string, text: string): Promise<void> {
    const ch = this.deps.showcase;
    const me = this.opts.sessions.find((s) => s.key === session);
    if (!ch || !me) return;
    try {
      await ch.send(vipSessionText(me.hour, text));
      this.sent.inc({ kind: 'vip_session_result', room: this.opts.room });
    } catch (err) {
      this.failed.inc({ kind: 'vip_session_result', room: this.opts.room });
      this.deps.log.error({ err: (err as Error).message, room: this.opts.room }, 'telegram vip session result failed');
    }
  }

  /**
   * After a session's report or stop-loss claim (so once per session): if it is the last session of its period
   * (same name, e.g. Madrugada 00 + 03), the period's result goes to the open channel, with its image if set.
   */
  private async showcase(session: string, day: string): Promise<void> {
    const ch = this.deps.showcase;
    const me = this.opts.sessions.find((s) => s.key === session);
    if (!ch || !me) return;
    const period = this.opts.sessions.filter((s) => s.name === me.name && (!s.days || s.days.includes(day))).sort((a, b) => a.hour - b.hour);
    if (period.at(-1)?.key !== session) return;
    const { rows } = await this.deps.pool.query<{ session: string; result: string | null; stopped: boolean }>(
      `select t.session, t.result, (s.stopped_at is not null) as stopped
         from telegram_signals t left join telegram_signal_sessions s on s.day = t.day and s.session = t.session
        where t.day = $1 and t.session = any($2::text[])`,
      [day, period.map((s) => s.key)],
    );
    const parts = period
      .map((s) => {
        const mine = rows.filter((r) => r.session === s.key);
        return { hour: s.hour, rows: mine.filter((r): r is typeof r & { result: string } => r.result !== null), stopped: mine.some((r) => r.stopped) };
      })
      .filter((p) => p.rows.length > 0);
    if (parts.length === 0) return;
    const text = vipResultText(me.name, day, parts);
    try {
      if (me.resultPhoto) {
        try {
          await ch.sendPhoto(`${this.opts.publicOrigin.replace(/\/$/, '')}${me.resultPhoto}`, text);
          this.sent.inc({ kind: 'vip_result', room: this.opts.room });
          return;
        } catch (err) {
          this.failed.inc({ kind: 'vip_result_photo', room: this.opts.room });
          this.deps.log.warn({ err: (err as Error).message }, 'telegram vip result photo failed; sending the text only');
        }
      }
      await ch.send(text);
      this.sent.inc({ kind: 'vip_result', room: this.opts.room });
    } catch (err) {
      this.failed.inc({ kind: 'vip_result', room: this.opts.room });
      this.deps.log.error({ err: (err as Error).message, room: this.opts.room }, 'telegram vip result failed');
    }
  }

}

/** Metric counters are registered once per registry and shared by every chat's instance. */
const COUNTERS = new WeakMap<Registry, { sent: Counter; failed: Counter }>();

export const SIGNAL_DEFAULTS = {
  ...SCHEDULE_DEFAULTS,
  room: 'channel',
  sessions: SESSIONS,
  picker: 'trend',
  // BNB and DOGE since 2026-12-04. Both pickers rank by the move against each asset's own volatility, so a
  // more volatile pair is not favored; an asset with too little recorded history is skipped until it has enough.
  symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT'],
  expirySec: 300,
  gales: 2,
  stopLoss: 2,
  tickMs: 5_000,
  weeklyPosts: WEEKLY_POSTS,
  resultStickers: {
    // "VITÓRIA WIN" and "MERCADO TURBULENTO", file_ids as received by @kydeninvestbot (only valid for this bot).
    win: 'CAACAgEAAxkBAAMGawUyzkfwvqXKtnHAKvBPROn6eegAAhUCAALDIzFH2mt5yl0JHtI9BA',
    loss: 'CAACAgEAAxkBAAMEawUyaWHYBhuYvyturA5xq0dWpZAAAsYAA1sOOUeMHxZsWVH4eD0E',
  },
} as const;

/**
 * "SINAIS APRIMORADO M1" channel (it replaced "SALA DE SINAIS M1", -1005834877864, on 2026-11-30): 00, 03, 06, 11, 14, 17 and 21 (70 a day), 10 M1 entries each with up to 2 protections, each
 * next entry on the next whole minute at least 2 minutes after the previous result. Reversal picker. The 2nd loss
 * ends the session (stop loss). No weekly posts.
 */
export const M1_ROOM = {
  // The bot must be an admin there. Null turns the room off.
  chatId: '-1005681845154' as string | null,
  options: {
    ...SIGNAL_DEFAULTS,
    room: 'm1',
    sessions: M1_SESSIONS,
    // The first session is the 21:00 one of 2026-11-30.
    startsAt: brtAt('2026-11-30', 21),
    picker: 'reversal',
    expirySec: 60,
    gales: 2,
    stopLoss: 2,
    entriesPerSession: 10,
    gridMs: 60_000,
    weeklyPosts: [],
    insights: true,
    // The analysis starts with the 14:00 session of 2026-12-13, after it is presented in the 13:00 live.
    insightsFrom: brtAt('2026-12-13', 14),
  },
} as const;
