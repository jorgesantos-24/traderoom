import type pg from 'pg';
import {
  couponBonusCents,
  ErrorCode,
  type AdminCouponInput,
  type AdminCouponView,
  type CouponsResponse,
  type CouponView,
} from '@traderoom/shared';
import { inTransaction } from '../lib/db.js';
import { AppError } from '../lib/errors.js';

/**
 * Deposit bonus coupons. The client picks one when making a deposit (checked then, against the
 * deposit's value in dollars) and, once the deposit is paid, the bonus goes to the bonus wallet
 * (checked again, since the coupon or the client's bonuses may have changed meanwhile).
 */

interface CouponRow {
  id: number;
  code: string;
  pct: number;
  min_deposit_cents: string;
  max_bonus_cents: string;
  rollover_multiplier: number;
  valid_until: Date | null;
  max_uses: number | null;
  first_deposit_only: boolean;
  active: boolean;
  featured: boolean;
  sort: number;
  created_at: Date;
  uses: string;
}

const COLS = `c.id, c.code, c.pct, c.min_deposit_cents, c.max_bonus_cents, c.rollover_multiplier, c.valid_until, c.max_uses,
  c.first_deposit_only, c.active, c.featured, c.sort, c.created_at,
  (select count(*) from bonuses b where b.coupon_id = c.id) as uses`;

const usd = (c: number) => `US$ ${(c / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const base = (r: CouponRow) => ({
  code: r.code,
  pct: r.pct,
  minDepositCents: Number(r.min_deposit_cents),
  maxBonusCents: Number(r.max_bonus_cents),
  rolloverMultiplier: r.rollover_multiplier,
  validUntil: r.valid_until?.toISOString() ?? null,
  firstDepositOnly: r.first_deposit_only,
  featured: r.featured,
});

const adminView = (r: CouponRow): AdminCouponView => ({
  ...base(r),
  id: r.id,
  maxUses: r.max_uses,
  uses: Number(r.uses),
  active: r.active,
  sort: r.sort,
  createdAt: r.created_at.toISOString(),
});

const notFound = () => new AppError(404, ErrorCode.NotFound, 'Cupom não encontrado.');

/** Why this client cannot use the coupon on a deposit of `usdCents`, or null when they can. */
async function refusal(c: pg.PoolClient | pg.Pool, userId: string, r: CouponRow, usdCents: number, depositId?: string): Promise<string | null> {
  if (!r.active) return 'Cupom não encontrado.';
  if (r.valid_until && r.valid_until.getTime() <= Date.now()) return 'Este cupom expirou e não pode mais ser usado.';
  if (r.max_uses !== null && Number(r.uses) >= r.max_uses) return 'Este cupom esgotou.';
  const u = await c.query<{ used: boolean; open: boolean; deposited: boolean }>(
    `select exists (select 1 from bonuses where user_id = $1 and coupon_id = $2) as used,
            exists (select 1 from bonuses where user_id = $1 and status in ('active', 'completed')) as open,
            exists (select 1 from deposits where user_id = $1 and status in ('paid', 'reversed') and id is distinct from $3::uuid) as deposited`,
    [userId, r.id, depositId ?? null],
  );
  const s = u.rows[0]!;
  if (s.used) return 'Este cupom já foi utilizado e não vai gerar novo bônus.';
  if (s.open) return 'Você já tem um bônus aberto. Conclua, transfira ou cancele o bônus atual antes de usar outro cupom.';
  if (r.first_deposit_only && s.deposited) return 'Este cupom é válido apenas para o primeiro depósito.';
  if (usdCents < Number(r.min_deposit_cents)) {
    return `Este cupom exige depósito mínimo de ${usd(Number(r.min_deposit_cents))} para aplicar o bônus.`;
  }
  return null;
}

/** Inside the deposit-creation transaction: the coupon's id, or a 400 saying why it cannot be used. */
export async function checkCoupon(c: pg.PoolClient, userId: string, code: string, depositUsdCents: number): Promise<number> {
  const { rows } = await c.query<CouponRow>(`select ${COLS} from bonus_coupons c where c.code = $1`, [code.trim().toUpperCase()]);
  const r = rows[0];
  if (!r) throw notFound();
  const why = await refusal(c, userId, r, depositUsdCents);
  if (why) throw new AppError(400, ErrorCode.ValidationFailed, `couponCode: ${why}`);
  return r.id;
}

/**
 * Inside the transaction that marks a deposit paid: gives the coupon's bonus. False (no bonus) when
 * the coupon can no longer be used, e.g. it ran out or the client opened another bonus meanwhile.
 */
export async function grantCouponBonus(
  c: pg.PoolClient,
  deposit: { id: string; userId: string; creditedUsdCents: number; couponId: number },
): Promise<boolean> {
  const { rows } = await c.query<CouponRow>(`select ${COLS} from bonus_coupons c where c.id = $1 for update of c`, [deposit.couponId]);
  const r = rows[0];
  if (!r || (await refusal(c, deposit.userId, r, deposit.creditedUsdCents, deposit.id))) return false;
  const amount = couponBonusCents(base(r), deposit.creditedUsdCents);
  if (amount <= 0) return false;
  await c.query(
    `insert into bonuses (user_id, deposit_id, coupon_id, pct, amount_cents, balance_cents, rollover_target_cents)
     values ($1, $2, $3, $4, $5, $5, $6)`,
    [deposit.userId, deposit.id, r.id, r.pct, amount, amount * r.rollover_multiplier],
  );
  return true;
}

export interface CouponService {
  /** Coupons the client can pick now, for the popup and the deposit dialog. */
  list(userId: string): Promise<CouponsResponse>;
  adminList(): Promise<AdminCouponView[]>;
  create(adminId: string, input: AdminCouponInput): Promise<AdminCouponView>;
  update(adminId: string, id: number, input: AdminCouponInput): Promise<AdminCouponView>;
}

export function createCouponService(pool: pg.Pool): CouponService {
  const audit = (c: pg.PoolClient, adminId: string, action: string, payload: Record<string, unknown>) =>
    c.query('insert into admin_audit (admin_id, action, payload) values ($1, $2, $3)', [adminId, action, JSON.stringify(payload)]);
  const one = async (c: pg.PoolClient | pg.Pool, id: number) => {
    const { rows } = await c.query<CouponRow>(`select ${COLS} from bonus_coupons c where c.id = $1`, [id]);
    if (!rows[0]) throw notFound();
    return adminView(rows[0]);
  };
  const params = (i: AdminCouponInput) => [
    i.code,
    i.pct,
    i.minDepositCents,
    i.maxBonusCents,
    i.rolloverMultiplier,
    i.validUntil,
    i.maxUses,
    i.firstDepositOnly,
    i.active,
    i.featured,
    i.sort,
  ];
  const taken = (err: unknown) => (err as { code?: string }).code === '23505';

  return {
    async list(userId) {
      const { rows } = await pool.query<CouponRow & { used: boolean }>(
        `select ${COLS}, exists (select 1 from bonuses b where b.user_id = $1 and b.coupon_id = c.id) as used
           from bonus_coupons c
          where c.active and (c.valid_until is null or c.valid_until > now())
            and (c.max_uses is null or (select count(*) from bonuses b where b.coupon_id = c.id) < c.max_uses)
            and (not c.first_deposit_only
                 or not exists (select 1 from deposits d where d.user_id = $1 and d.status in ('paid', 'reversed')))
          order by c.sort, c.pct`,
        [userId],
      );
      const open = await pool.query(`select 1 from bonuses where user_id = $1 and status in ('active', 'completed') limit 1`, [userId]);
      const coupons: CouponView[] = rows.map((r) => ({ ...base(r), used: r.used }));
      return { coupons, hasOpenBonus: (open.rowCount ?? 0) > 0 };
    },

    async adminList() {
      const { rows } = await pool.query<CouponRow>(`select ${COLS} from bonus_coupons c order by c.active desc, c.sort, c.id`);
      return rows.map(adminView);
    },

    async create(adminId, input) {
      try {
        return await inTransaction(pool, async (c) => {
          const { rows } = await c.query<{ id: number }>(
            `insert into bonus_coupons (code, pct, min_deposit_cents, max_bonus_cents, rollover_multiplier, valid_until, max_uses,
                                        first_deposit_only, active, featured, sort)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
            params(input),
          );
          const id = rows[0]!.id;
          await audit(c, adminId, 'coupon.create', { couponId: id, ...input });
          return one(c, id);
        });
      } catch (err) {
        if (taken(err)) throw new AppError(409, ErrorCode.Conflict, 'code: já existe um cupom com esse código.');
        throw err;
      }
    },

    async update(adminId, id, input) {
      try {
        return await inTransaction(pool, async (c) => {
          const res = await c.query(
            `update bonus_coupons set code = $1, pct = $2, min_deposit_cents = $3, max_bonus_cents = $4, rollover_multiplier = $5,
                    valid_until = $6, max_uses = $7, first_deposit_only = $8, active = $9, featured = $10, sort = $11
              where id = $12`,
            [...params(input), id],
          );
          if (!res.rowCount) throw notFound();
          await audit(c, adminId, 'coupon.update', { couponId: id, ...input });
          return one(c, id);
        });
      } catch (err) {
        if (taken(err)) throw new AppError(409, ErrorCode.Conflict, 'code: já existe um cupom com esse código.');
        throw err;
      }
    },
  };
}
