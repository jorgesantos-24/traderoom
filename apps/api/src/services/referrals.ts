import type pg from 'pg';
import { REFERRAL_REWARD_CENTS, type ReferralSummary } from '@traderoom/shared';

/**
 * "Indique e ganhe": a friend who signs up through someone's invite link is linked to them, and
 * when the friend's first deposit is paid, a fixed US$ 10 goes to that person's real balance;
 * if that deposit is later reversed, the US$ 10 is taken back. (Rewards from before this rule
 * were 1% of every deposit; they stay as they were.)
 */

/** "Ana Lucia Nunes" → "Ana N.": enough for the referrer to recognise a friend, no more. */
export function shortName(full: string): string {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'Amigo';
  const first = parts[0] as string;
  const last = parts.length > 1 ? (parts.at(-1) as string) : '';
  return last ? `${first} ${last[0]?.toUpperCase()}.` : first;
}

/**
 * Inside the signup transaction: link the new user to the owner of `code`. An unknown code, the
 * user's own, or an inviter who signed up from the same IP leaves the account unlinked, silently:
 * the signup itself must never fail because of an invite link.
 */
export async function linkReferrer(c: pg.PoolClient, newUserId: string, code: string | undefined, ip: string | null): Promise<void> {
  const clean = code?.trim().toUpperCase();
  if (!clean || !/^[A-Z0-9]{4,32}$/.test(clean)) return;
  const { rows } = await c.query<{ id: string; signup_ip: string | null }>(
    'select id, host(signup_ip) as signup_ip from users where referral_code = $1',
    [clean],
  );
  const referrer = rows[0];
  if (!referrer || referrer.id === newUserId) return;
  if (ip && referrer.signup_ip && referrer.signup_ip === ip) return;
  await c.query('update users set referred_by = $2 where id = $1 and referred_by is null', [newUserId, referrer.id]);
}

/** Credits every pending reward of this friend to their referrer, in the caller's transaction. */
async function payPendingIn(c: pg.PoolClient, referredId: string): Promise<number> {
  const { rows } = await c.query<{ id: string; referrer_id: string; amount_cents: string; name: string }>(
    `select r.id, r.referrer_id, r.amount_cents, u.name
       from referral_rewards r join users u on u.id = r.referred_id
      where r.referred_id = $1 and r.status = 'pending'
      order by r.created_at
      for update of r`,
    [referredId],
  );
  for (const r of rows) {
    const amount = Number(r.amount_cents);
    const acc = await c.query<{ balance_cents: string }>(
      `select balance_cents from accounts where user_id = $1 and kind = 'real' for update`,
      [r.referrer_id],
    );
    if (!acc.rows[0]) continue;
    const after = Number(acc.rows[0].balance_cents) + amount;
    await c.query(`update accounts set balance_cents = $2 where user_id = $1 and kind = 'real'`, [r.referrer_id, after]);
    await c.query(
      `insert into ledger (user_id, delta_cents, balance_after, kind, note, account) values ($1, $2, $3, 'referral', $4, 'real')`,
      [r.referrer_id, amount, after, `Indicação: primeiro depósito de ${shortName(r.name)}`],
    );
    await c.query(`update referral_rewards set status = 'paid', paid_at = now() where id = $1`, [r.id]);
  }
  return rows.length;
}

/**
 * Inside the transaction that marks a deposit paid: if it is the friend's first rewarded deposit,
 * pays the referrer the fixed reward right away. A friend who already earned their referrer
 * something (now or under the old 1% rule) earns nothing more; one whose rewarded deposit was
 * reversed can earn it again with the next one.
 */
export async function rewardDeposit(c: pg.PoolClient, deposit: { id: string; userId: string; creditedUsdCents: number }): Promise<void> {
  if (deposit.creditedUsdCents <= 0) return;
  // Locks the friend's row, so two deposits paid at the same time cannot both be the first.
  const { rows } = await c.query<{ referred_by: string | null }>('select referred_by from users where id = $1 for update', [deposit.userId]);
  const referrer = rows[0]?.referred_by;
  if (!referrer) return;
  const earned = await c.query(`select 1 from referral_rewards where referred_id = $1 and status in ('pending', 'paid') limit 1`, [deposit.userId]);
  if (earned.rowCount) return;
  const amount = REFERRAL_REWARD_CENTS;
  await c.query(
    `insert into referral_rewards (referrer_id, referred_id, deposit_id, amount_cents) values ($1, $2, $3, $4)
     on conflict (deposit_id) do nothing`,
    [referrer, deposit.userId, deposit.id, amount],
  );
  await payPendingIn(c, deposit.userId);
}

/**
 * Inside the transaction that reverses a deposit: its reward is voided and, if it was paid, taken
 * back from the referrer's real balance (as far as there is balance left).
 */
export async function voidDepositReward(c: pg.PoolClient, depositId: string): Promise<void> {
  const { rows } = await c.query<{ id: string; referrer_id: string; amount_cents: string; status: string; name: string }>(
    `select r.id, r.referrer_id, r.amount_cents, r.status, u.name
       from referral_rewards r join users u on u.id = r.referred_id
      where r.deposit_id = $1 and r.status in ('pending', 'paid')
      for update of r`,
    [depositId],
  );
  const r = rows[0];
  if (!r) return;
  await c.query(`update referral_rewards set status = 'void' where id = $1`, [r.id]);
  if (r.status !== 'paid') return;
  const acc = await c.query<{ b: string }>(`select balance_cents as b from accounts where user_id = $1 and kind = 'real' for update`, [r.referrer_id]);
  const balance = Number(acc.rows[0]?.b ?? 0);
  const take = Math.min(Number(r.amount_cents), Math.max(0, balance));
  if (take <= 0) return;
  await c.query(`update accounts set balance_cents = $2 where user_id = $1 and kind = 'real'`, [r.referrer_id, balance - take]);
  await c.query(
    `insert into ledger (user_id, delta_cents, balance_after, kind, note, account) values ($1, $2, $3, 'referral', $4, 'real')`,
    [r.referrer_id, -take, balance - take, `Indicação estornada: depósito de ${shortName(r.name)} foi estornado`],
  );
}

export interface ReferralService {
  summary(userId: string): Promise<ReferralSummary>;
}

export function createReferralService(pool: pg.Pool): ReferralService {
  return {
    async summary(userId) {
      const me = await pool.query<{ referral_code: string }>('select referral_code from users where id = $1', [userId]);
      const code = me.rows[0]?.referral_code ?? '';
      const { rows } = await pool.query<{
        name: string;
        joined_at: Date;
        deposited: boolean;
        earned: string;
        pending: string;
      }>(
        `select u.name, u.created_at as joined_at,
                exists (select 1 from deposits d where d.user_id = u.id and d.status in ('paid', 'reversed')) as deposited,
                coalesce((select sum(amount_cents) from referral_rewards r where r.referred_id = u.id and r.referrer_id = $1 and r.status = 'paid'), 0) as earned,
                coalesce((select sum(amount_cents) from referral_rewards r where r.referred_id = u.id and r.referrer_id = $1 and r.status = 'pending'), 0) as pending
           from users u
          where u.referred_by = $1
          order by u.created_at desc
          limit 200`,
        [userId],
      );
      const friends = rows.map((r) => ({
        name: shortName(r.name),
        joinedAt: r.joined_at.toISOString(),
        deposited: r.deposited,
        earnedCents: Number(r.earned),
        pendingCents: Number(r.pending),
      }));
      const tot = await pool.query<{ earned: string; pending: string }>(
        `select coalesce(sum(amount_cents) filter (where status = 'paid'), 0) as earned,
                coalesce(sum(amount_cents) filter (where status = 'pending'), 0) as pending
           from referral_rewards where referrer_id = $1`,
        [userId],
      );
      return {
        code,
        rewardCents: REFERRAL_REWARD_CENTS,
        earnedCents: Number(tot.rows[0]?.earned ?? 0),
        pendingCents: Number(tot.rows[0]?.pending ?? 0),
        friends,
      };
    },
  };
}
