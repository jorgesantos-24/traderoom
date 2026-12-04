import type pg from 'pg';
import { creditCents, decideOutcome, type AccountKind, type Direction, type OrderStatus } from '@traderoom/shared';
import { bonusShare, settleBonusPart } from './bonus.js';

/** A close price must come from a snapshot taken at most this long before expiry (spec: 3 s). */
export const CLOSE_PRICE_WINDOW_MS = 3000;
/**
 * The relay stamps a snapshot just before every whole second (SNAPSHOT_LEAD_MS = 50 ms). One this close
 * to the expiry is the price on screen at 0: the order settles as soon as it is in Postgres.
 */
export const CLOSE_SNAPSHOT_MS = 250;
/**
 * Without that snapshot (late insert, stale feed), wait at most this long after expiry, then settle
 * on the latest snapshot inside the window (or void without one).
 */
export const SETTLE_GRACE_MS = 1500;

export type SettleResult =
  | { kind: 'settled'; status: Exclude<OrderStatus, 'open'>; creditCents: number; userId: string; expiresAtMs: number }
  | { kind: 'already_settled' }
  | { kind: 'not_due' }
  | { kind: 'missing' };

export const VOID_NOTES = {
  noPrice: 'Sem cotação no vencimento; valor devolvido.',
  tie: 'Empate; valor devolvido.',
} as const;

/**
 * Settles one order in a single transaction. Locks the order row and requires
 * status = 'open', so running it twice (or in parallel) credits at most once.
 */
export async function settleOrder(pool: pg.Pool, orderId: string, nowMs: number): Promise<SettleResult> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows } = await client.query<{
      user_id: string;
      account: AccountKind;
      asset_id: number;
      direction: Direction;
      stake_cents: string;
      bonus_stake_cents: string;
      payout_pct: number;
      open_price: string;
      status: OrderStatus;
      opens_at: Date;
      expires_at: Date;
    }>(
      `select user_id, account, asset_id, direction, stake_cents, bonus_stake_cents, payout_pct, open_price::text as open_price, status,
              opens_at, expires_at
         from orders where id = $1 for update`,
      [orderId],
    );
    const o = rows[0];
    if (!o) {
      await client.query('rollback');
      return { kind: 'missing' };
    }
    if (o.status !== 'open') {
      await client.query('rollback');
      return { kind: 'already_settled' };
    }
    if (o.expires_at.getTime() > nowMs) {
      await client.query('rollback');
      return { kind: 'not_due' };
    }

    // Latest snapshot at or before expiry, no older than the window. The close is always the price
    // the screen showed (`price_snapshots.price`), on OTC and market assets alike, whether the order
    // was opened before an override or on its manipulated price: that is what the client saw. Call wins
    // when its entry is below that close, put when it is above, and an equal close is a tie (stake
    // refunded) — see decideOutcome. `price_snapshots.real_price` and `orders.override_id` never
    // choose the column: they are kept for diagnostics and audit only.
    const closeCol = 'price';
    const snap = await client.query<{ price: string; captured_at: Date }>(
      `select ${closeCol}::text as price, captured_at from price_snapshots
        where asset_id = $1 and captured_at <= $2 and captured_at >= $2 - make_interval(secs => $3)
        order by captured_at desc limit 1`,
      [o.asset_id, o.expires_at, CLOSE_PRICE_WINDOW_MS / 1000],
    );
    const last = snap.rows[0];
    if (
      (!last || last.captured_at.getTime() < o.expires_at.getTime() - CLOSE_SNAPSHOT_MS) &&
      nowMs < o.expires_at.getTime() + SETTLE_GRACE_MS
    ) {
      // The snapshot of the close is not in yet: try again on the next tick.
      await client.query('rollback');
      return { kind: 'not_due' };
    }
    const closePrice = last?.price ?? null;
    const status = closePrice === null ? 'void' : decideOutcome(o.direction, o.open_price, closePrice);
    const stake = Number(o.stake_cents);
    const credit = creditCents(status, stake, o.payout_pct);

    await client.query(`update orders set status = $2, close_price = $3, settled_at = now() where id = $1 and status = 'open'`, [
      orderId,
      status,
      closePrice,
    ]);

    // Bonus wallet: the share of the stake it paid gets the same share of the credit back, and won or
    // lost real-account orders count toward the rollover (ties and voids do not).
    const bonusStake = Number(o.bonus_stake_cents);
    const realCredit = credit - bonusShare(credit, stake, bonusStake);
    if (o.account === 'real') {
      await settleBonusPart(client, o.user_id, {
        stakeCents: stake,
        bonusStakeCents: bonusStake,
        creditCents: credit,
        counts: status === 'won' || status === 'lost',
      });
    }

    if (realCredit > 0) {
      const acc = await client.query<{ balance_cents: string }>(
        'select balance_cents from accounts where user_id = $1 and kind = $2 for update',
        [o.user_id, o.account],
      );
      const balance = Number(acc.rows[0]?.balance_cents ?? NaN);
      if (!Number.isFinite(balance)) throw new Error(`account missing for user ${o.user_id}`);
      const after = balance + realCredit;
      await client.query('update accounts set balance_cents = $2 where user_id = $1 and kind = $3', [o.user_id, after, o.account]);
      const note = status === 'void' ? (closePrice === null ? VOID_NOTES.noPrice : VOID_NOTES.tie) : null;
      await client.query(
        `insert into ledger (user_id, order_id, delta_cents, balance_after, kind, note, account)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [o.user_id, orderId, realCredit, after, status === 'won' ? 'payout' : 'refund', note, o.account],
      );
    }
    await client.query('commit');
    return { kind: 'settled', status, creditCents: credit, userId: o.user_id, expiresAtMs: o.expires_at.getTime() };
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
