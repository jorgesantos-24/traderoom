import type pg from 'pg';
import { ErrorCode, type ActiveBoosterView, type AdminBoosterInput, type AdminBoosterView, type BoostersResponse } from '@traderoom/shared';
import { inTransaction } from '../lib/db.js';
import { AppError } from '../lib/errors.js';

/**
 * Boosters: a higher payout on real-account orders for a few minutes, bought from the real balance
 * (the welcome one is free, once per client). One runs at a time; its terms are copied at purchase.
 */

interface BoosterRow {
  id: number;
  name: string;
  kind: 'add' | 'fixed';
  pct: number;
  price_cents: string;
  duration_min: number;
  once_per_user: boolean;
  featured: boolean;
  active: boolean;
  sort: number;
  created_at: Date;
  sold: string;
}

const COLS = `b.id, b.name, b.kind, b.pct, b.price_cents, b.duration_min, b.once_per_user, b.featured, b.active, b.sort, b.created_at,
  (select count(*) from user_boosters u where u.booster_id = b.id) as sold`;

const base = (r: BoosterRow) => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  pct: r.pct,
  priceCents: Number(r.price_cents),
  durationMin: r.duration_min,
  oncePerUser: r.once_per_user,
  featured: r.featured,
});

const adminView = (r: BoosterRow): AdminBoosterView => ({
  ...base(r),
  active: r.active,
  sort: r.sort,
  sold: Number(r.sold),
  createdAt: r.created_at.toISOString(),
});

const usd = (c: number) => `US$ ${(c / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The client's running booster with its id (for the order it raises), or null. */
export async function activeBooster(
  c: pg.PoolClient | pg.Pool,
  userId: string,
): Promise<(ActiveBoosterView & { id: string }) | null> {
  const { rows } = await c.query<{ id: string; name: string; kind: 'add' | 'fixed'; pct: number; starts_at: Date; ends_at: Date }>(
    `select id, name, kind, pct, starts_at, ends_at from user_boosters
      where user_id = $1 and ends_at > now() order by ends_at desc limit 1`,
    [userId],
  );
  const r = rows[0];
  if (!r) return null;
  return { id: r.id, name: r.name, kind: r.kind, pct: r.pct, startsAt: r.starts_at.toISOString(), endsAt: r.ends_at.toISOString() };
}

export interface BoosterService {
  list(userId: string): Promise<BoostersResponse>;
  buy(userId: string, boosterId: number): Promise<BoostersResponse>;
  adminList(): Promise<AdminBoosterView[]>;
  create(adminId: string, input: AdminBoosterInput): Promise<AdminBoosterView>;
  update(adminId: string, id: number, input: AdminBoosterInput): Promise<AdminBoosterView>;
}

export function createBoosterService(pool: pg.Pool): BoosterService {
  const notFound = () => new AppError(404, ErrorCode.NotFound, 'Booster não encontrado.');
  const audit = (c: pg.PoolClient, adminId: string, action: string, payload: Record<string, unknown>) =>
    c.query('insert into admin_audit (admin_id, action, payload) values ($1, $2, $3)', [adminId, action, JSON.stringify(payload)]);
  const one = async (c: pg.PoolClient, id: number) => {
    const { rows } = await c.query<BoosterRow>(`select ${COLS} from boosters b where b.id = $1`, [id]);
    if (!rows[0]) throw notFound();
    return adminView(rows[0]);
  };
  const params = (i: AdminBoosterInput) => [i.name, i.kind, i.pct, i.priceCents, i.durationMin, i.oncePerUser, i.featured, i.active, i.sort];

  const list = async (userId: string): Promise<BoostersResponse> => {
    const { rows } = await pool.query<BoosterRow & { used: boolean }>(
      `select ${COLS}, exists (select 1 from user_boosters u where u.user_id = $1 and u.booster_id = b.id) as used
         from boosters b where b.active order by b.sort, b.id`,
      [userId],
    );
    const active = await activeBooster(pool, userId);
    return {
      boosters: rows.map((r) => ({ ...base(r), used: r.once_per_user && r.used })),
      active: active && { name: active.name, kind: active.kind, pct: active.pct, startsAt: active.startsAt, endsAt: active.endsAt },
    };
  };

  return {
    list,

    async buy(userId, boosterId) {
      await inTransaction(pool, async (c) => {
        // The real account's lock also serializes two purchases of the same client.
        const acc = await c.query<{ b: string }>(`select balance_cents as b from accounts where user_id = $1 and kind = 'real' for update`, [
          userId,
        ]);
        if (!acc.rows[0]) throw new AppError(404, ErrorCode.NotFound, 'Conta real não encontrada.');
        const { rows } = await c.query<BoosterRow>(`select ${COLS} from boosters b where b.id = $1 and b.active`, [boosterId]);
        const b = rows[0];
        if (!b) throw notFound();
        if (await activeBooster(c, userId)) throw new AppError(409, ErrorCode.Conflict, 'Aguarde o booster ativo expirar.');
        if (b.once_per_user) {
          const used = await c.query('select 1 from user_boosters where user_id = $1 and booster_id = $2 limit 1', [userId, b.id]);
          if (used.rowCount) throw new AppError(409, ErrorCode.Conflict, 'Você já usou este booster.');
        }
        const price = Number(b.price_cents);
        const balance = Number(acc.rows[0].b);
        if (price > balance) {
          throw new AppError(400, ErrorCode.InsufficientBalance, `Saldo real insuficiente: este booster custa ${usd(price)}.`);
        }
        const ins = await c.query<{ id: string }>(
          `insert into user_boosters (user_id, booster_id, name, kind, pct, price_cents, ends_at)
           values ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7)) returning id`,
          [userId, b.id, b.name, b.kind, b.pct, price, b.duration_min],
        );
        if (price > 0) {
          await c.query(`update accounts set balance_cents = $2 where user_id = $1 and kind = 'real'`, [userId, balance - price]);
          await c.query(
            `insert into ledger (user_id, delta_cents, balance_after, kind, note, account) values ($1, $2, $3, 'booster', $4, 'real')`,
            [userId, -price, balance - price, `Booster ${b.name} (${b.kind === 'add' ? '+' : ''}${b.pct}% por ${b.duration_min} min)`],
          );
        }
        return ins.rows[0]!.id;
      });
      return list(userId);
    },

    async adminList() {
      const { rows } = await pool.query<BoosterRow>(`select ${COLS} from boosters b order by b.active desc, b.sort, b.id`);
      return rows.map(adminView);
    },

    async create(adminId, input) {
      return inTransaction(pool, async (c) => {
        const { rows } = await c.query<{ id: number }>(
          `insert into boosters (name, kind, pct, price_cents, duration_min, once_per_user, featured, active, sort)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
          params(input),
        );
        const id = rows[0]!.id;
        await audit(c, adminId, 'booster.create', { boosterId: id, ...input });
        return one(c, id);
      });
    },

    async update(adminId, id, input) {
      return inTransaction(pool, async (c) => {
        const res = await c.query(
          `update boosters set name = $1, kind = $2, pct = $3, price_cents = $4, duration_min = $5, once_per_user = $6,
                  featured = $7, active = $8, sort = $9
            where id = $10`,
          [...params(input), id],
        );
        if (!res.rowCount) throw notFound();
        await audit(c, adminId, 'booster.update', { boosterId: id, ...input });
        return one(c, id);
      });
    },
  };
}
