import type pg from 'pg';
import { BONUS_ROLLOVER, ErrorCode, welcomeBonusPct, type BonusState, type BonusStatus, type BonusView } from '@traderoom/shared';
import { inTransaction } from '../lib/db.js';
import { AppError } from '../lib/errors.js';

/**
 * Welcome bonus of a referred friend, in a bonus wallet apart from the real balance. On the
 * friend's first paid deposit (US$ 100 or more) 25%, 50% or 100% of it goes to the bonus wallet.
 * Real-account orders take their stake from the real balance first and from the bonus wallet for
 * the rest, and their result returns to each wallet in that proportion. While the bonus is active,
 * withdrawals are held until the real-account volume reaches BONUS_ROLLOVER times the bonus; then
 * it is completed and the client transfers the bonus wallet to the real balance. Cancelling it
 * (any time while active) empties the bonus wallet for good.
 */

const usd = (c: number) => `US$ ${(c / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The client's open bonus wallet (active or completed), locked, in the caller's transaction. */
export async function lockOpenBonus(c: pg.PoolClient, userId: string): Promise<{ id: string; status: BonusStatus; balance: number } | null> {
  const { rows } = await c.query<{ id: string; status: BonusStatus; balance_cents: string }>(
    `select id, status, balance_cents from bonuses where user_id = $1 and status in ('active', 'completed') for update`,
    [userId],
  );
  const b = rows[0];
  return b ? { id: b.id, status: b.status, balance: Number(b.balance_cents) } : null;
}

/** Inside the transaction that marks a deposit paid, after the deposit is credited. */
export async function grantWelcomeBonus(c: pg.PoolClient, deposit: { id: string; userId: string; creditedUsdCents: number }): Promise<void> {
  const { rows } = await c.query<{ referred: boolean; earlier: boolean; had: boolean }>(
    `select u.referred_by is not null as referred,
            exists (select 1 from deposits d where d.user_id = u.id and d.id <> $2 and d.status in ('paid', 'reversed')) as earlier,
            exists (select 1 from bonuses b where b.user_id = u.id) as had
       from users u where u.id = $1`,
    [deposit.userId, deposit.id],
  );
  const u = rows[0];
  if (!u || !u.referred || u.earlier || u.had) return;
  const pct = welcomeBonusPct(deposit.creditedUsdCents);
  if (pct <= 0) return;
  const amount = Math.floor((deposit.creditedUsdCents * pct) / 100);
  await c.query(
    `insert into bonuses (user_id, deposit_id, pct, amount_cents, balance_cents, rollover_target_cents) values ($1, $2, $3, $4, $4, $5)`,
    [deposit.userId, deposit.id, pct, amount, amount * BONUS_ROLLOVER],
  );
}

/** Inside the transaction that reverses a deposit: the bonus it earned is cancelled. */
export async function forfeitDepositBonus(c: pg.PoolClient, depositId: string): Promise<void> {
  await c.query(
    `update bonuses set status = 'cancelled', balance_cents = 0, ended_at = now()
      where deposit_id = $1 and status in ('active', 'completed')`,
    [depositId],
  );
}

/**
 * Inside the settlement transaction of a real-account order: returns the bonus part of its credit
 * to the bonus wallet (dropped if the bonus was cancelled meanwhile) and, for a won or lost order,
 * counts its stake toward the rollover.
 */
export async function settleBonusPart(
  c: pg.PoolClient,
  userId: string,
  o: { stakeCents: number; bonusStakeCents: number; creditCents: number; counts: boolean },
): Promise<void> {
  const bonusCredit = bonusShare(o.creditCents, o.stakeCents, o.bonusStakeCents);
  const volume = o.counts ? o.stakeCents : 0;
  if (bonusCredit === 0 && volume === 0) return;
  await c.query(
    `update bonuses
        set balance_cents = balance_cents + $2,
            wagered_cents = case when status = 'active' then least(wagered_cents + $3, rollover_target_cents) else wagered_cents end,
            status = case when status = 'active' and wagered_cents + $3 >= rollover_target_cents then 'completed' else status end,
            completed_at = case when status = 'active' and wagered_cents + $3 >= rollover_target_cents then now() else completed_at end
      where user_id = $1 and status in ('active', 'completed')`,
    [userId, bonusCredit, volume],
  );
}

/** Share of a settlement's credit that goes to the bonus wallet (the real balance gets the rest). */
export function bonusShare(creditCents: number, stakeCents: number, bonusStakeCents: number): number {
  return bonusStakeCents > 0 && creditCents > 0 ? Math.floor((creditCents * bonusStakeCents) / stakeCents) : 0;
}

/** Inside the withdrawal transaction: refuses while a bonus is active. */
export async function assertNoActiveBonus(c: pg.PoolClient, userId: string): Promise<void> {
  const { rows } = await c.query<{ target: string; wagered: string }>(
    `select rollover_target_cents as target, wagered_cents as wagered from bonuses where user_id = $1 and status = 'active'`,
    [userId],
  );
  const b = rows[0];
  if (!b) return;
  const left = Number(b.target) - Number(b.wagered);
  throw new AppError(
    409,
    ErrorCode.Conflict,
    `Com bônus ativo, o saque fica bloqueado até a conclusão do volume de negociação. Faltam ${usd(left)} em operações na conta real. Você também pode cancelar o bônus.`,
  );
}

interface BonusRow {
  id: string;
  status: BonusStatus;
  pct: number;
  coupon_code: string | null;
  amount_cents: string;
  balance_cents: string;
  rollover_target_cents: string;
  wagered_cents: string;
  created_at: Date;
  completed_at: Date | null;
  ended_at: Date | null;
}

const view = (r: BonusRow): BonusView => ({
  id: r.id,
  status: r.status,
  pct: r.pct,
  couponCode: r.coupon_code,
  amountCents: Number(r.amount_cents),
  balanceCents: Number(r.balance_cents),
  rolloverTargetCents: Number(r.rollover_target_cents),
  wageredCents: Number(r.wagered_cents),
  createdAt: r.created_at.toISOString(),
  completedAt: r.completed_at?.toISOString() ?? null,
  endedAt: r.ended_at?.toISOString() ?? null,
});

export interface BonusService {
  state(userId: string): Promise<BonusState>;
  /** Cancels the active bonus: the bonus wallet is emptied and withdrawals reopen. Irreversible. */
  cancel(userId: string): Promise<BonusState>;
  /** Moves a completed bonus wallet to the real balance. */
  transfer(userId: string): Promise<BonusState>;
}

export function createBonusService(pool: pg.Pool): BonusService {
  const state = async (userId: string): Promise<BonusState> => {
    const { rows } = await pool.query<BonusRow>(
      `select b.id, b.status, b.pct, k.code as coupon_code, b.amount_cents, b.balance_cents, b.rollover_target_cents, b.wagered_cents,
              b.created_at, b.completed_at, b.ended_at
         from bonuses b left join bonus_coupons k on k.id = b.coupon_id
        where b.user_id = $1 order by b.created_at desc limit 50`,
      [userId],
    );
    const el = await pool.query<{ eligible: boolean }>(
      `select u.referred_by is not null
              and not exists (select 1 from deposits d where d.user_id = u.id and d.status in ('paid', 'reversed'))
              and not exists (select 1 from bonuses b where b.user_id = u.id) as eligible
         from users u where u.id = $1`,
      [userId],
    );
    const history = rows.map(view);
    return {
      current: history.find((b) => b.status === 'active' || b.status === 'completed') ?? null,
      history,
      eligible: el.rows[0]?.eligible ?? false,
    };
  };

  return {
    state,

    async cancel(userId) {
      await inTransaction(pool, async (c) => {
        await c.query(`select 1 from accounts where user_id = $1 and kind = 'real' for update`, [userId]);
        const b = await lockOpenBonus(c, userId);
        if (!b || b.status !== 'active') throw new AppError(404, ErrorCode.NotFound, 'Você não tem bônus ativo.');
        await c.query(`update bonuses set status = 'cancelled', balance_cents = 0, ended_at = now() where id = $1`, [b.id]);
      });
      return state(userId);
    },

    async transfer(userId) {
      await inTransaction(pool, async (c) => {
        const acc = await c.query<{ b: string }>(`select balance_cents as b from accounts where user_id = $1 and kind = 'real' for update`, [userId]);
        const b = await lockOpenBonus(c, userId);
        if (!b || b.status !== 'completed') {
          throw new AppError(409, ErrorCode.Conflict, 'A transferência fica disponível para bônus concluídos e ainda não transferidos.');
        }
        const open = await c.query(`select 1 from orders where user_id = $1 and status = 'open' and bonus_stake_cents > 0 limit 1`, [userId]);
        if (open.rowCount) {
          throw new AppError(409, ErrorCode.Conflict, 'Feche todas as operações abertas vinculadas a este bônus antes de transferir.');
        }
        if (b.balance > 0) {
          const after = Number(acc.rows[0]?.b ?? 0) + b.balance;
          await c.query(`update accounts set balance_cents = $2 where user_id = $1 and kind = 'real'`, [userId, after]);
          await c.query(
            `insert into ledger (user_id, delta_cents, balance_after, kind, note, account) values ($1, $2, $3, 'bonus_transfer', $4, 'real')`,
            [userId, b.balance, after, 'Bônus concluído: transferido da carteira bônus'],
          );
        }
        await c.query(`update bonuses set status = 'transferred', balance_cents = 0, ended_at = now() where id = $1`, [b.id]);
      });
      return state(userId);
    },
  };
}
