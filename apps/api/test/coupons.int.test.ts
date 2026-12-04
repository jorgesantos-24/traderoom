// Requires `npm run dev:deps` and `npm run db:migrate` first.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { couponBonusCents, type AdminCouponInput } from '@traderoom/shared';
import { loadConfig } from '../src/config.js';
import { createPool, inTransaction } from '../src/lib/db.js';
import { checkCoupon, createCouponService, grantCouponBonus, type CouponService } from '../src/services/coupons.js';
import { createBonusService } from '../src/services/bonus.js';

const envFile = fileURLToPath(new URL('../../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const DOMAIN = 'coupons-int.traderoom.test';
const TAG = randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
let pool: pg.Pool;
let coupons: CouponService;
let adminId: string;

const coupon = (o: Partial<AdminCouponInput> = {}): AdminCouponInput => ({
  code: `T${TAG}${Math.floor(Math.random() * 1e6)}`,
  pct: 300,
  minDepositCents: 30_000,
  maxBonusCents: 300_000,
  rolloverMultiplier: 120,
  validUntil: null,
  maxUses: null,
  firstDepositOnly: false,
  active: true,
  featured: false,
  sort: 0,
  ...o,
});

async function newUser(role = 'user'): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `insert into users (email, password_hash, name, role) values ($1, '!', 'Cupom', $2) returning id`,
    [`u-${randomUUID()}@${DOMAIN}`, role],
  );
  const id = rows[0]!.id;
  await pool.query(`insert into accounts (user_id, kind) values ($1, 'real'), ($1, 'demo')`, [id]);
  return id;
}

/** A deposit made with `code` (checked as the API does) and then paid with `usdCents`. */
async function depositWith(userId: string, code: string, usdCents: number): Promise<boolean> {
  return inTransaction(pool, async (c) => {
    const couponId = await checkCoupon(c, userId, code, usdCents);
    const { rows } = await c.query<{ id: string }>(
      `insert into deposits (user_id, amount_cents, status, credited_cents, paid_at, fx_rate, coupon_id)
       values ($1, $2, 'paid', $3, now(), 5, $4) returning id`,
      [userId, usdCents * 5, usdCents, couponId],
    );
    return grantCouponBonus(c, { id: rows[0]!.id, userId, creditedUsdCents: usdCents, couponId });
  });
}

const wallet = async (id: string) => (await createBonusService(pool).state(id)).current;

beforeAll(async () => {
  pool = createPool(loadConfig());
  coupons = createCouponService(pool);
  adminId = await newUser('admin');
});

afterAll(async () => {
  const users = `select id from users where email like '%@${DOMAIN}'`;
  await pool.query(`delete from bonuses where user_id in (${users})`);
  await pool.query(`delete from deposits where user_id in (${users})`);
  await pool.query(`delete from admin_audit where admin_id in (${users})`);
  await pool.query(`delete from bonus_coupons where code like $1`, [`T${TAG}%`]);
  await pool.query(`delete from users where email like $1`, [`%@${DOMAIN}`]);
  await pool.end();
});

describe('couponBonusCents', () => {
  it('pays pct% of the deposit, capped at the maximum, nothing below the minimum', () => {
    const c = { pct: 300, minDepositCents: 30_000, maxBonusCents: 300_000 };
    expect(couponBonusCents(c, 29_999)).toBe(0);
    expect(couponBonusCents(c, 50_000)).toBe(150_000);
    expect(couponBonusCents(c, 200_000)).toBe(300_000);
  });
});

describe('deposit coupons', () => {
  it('ships the four popup coupons: the bigger the bonus, the bigger the rollover', async () => {
    const { rows } = await pool.query<{ code: string; pct: number; rollover_multiplier: number }>(
      `select code, pct, rollover_multiplier from bonus_coupons where code like 'BONUS%' order by pct`,
    );
    expect(rows).toEqual([
      { code: 'BONUS100', pct: 100, rollover_multiplier: 60 },
      { code: 'BONUS200', pct: 200, rollover_multiplier: 80 },
      { code: 'BONUS300', pct: 300, rollover_multiplier: 100 },
      { code: 'BONUS500', pct: 500, rollover_multiplier: 120 },
    ]);
  });

  it('a paid deposit with a coupon fills the bonus wallet; the rollover is 120x the bonus', async () => {
    const c = await coupons.create(adminId, coupon());
    const bia = await newUser();
    expect(await depositWith(bia, c.code, 50_000)).toBe(true);
    expect(await wallet(bia)).toMatchObject({ pct: 300, amountCents: 150_000, balanceCents: 150_000, rolloverTargetCents: 18_000_000 });
    expect((await coupons.adminList()).find((x) => x.id === c.id)?.uses).toBe(1);
  });

  it('refuses with the reason: unknown, below the minimum, expired, used, while a bonus is open, sold out', async () => {
    const bia = await newUser();
    const c = await coupons.create(adminId, coupon());
    await expect(depositWith(bia, 'NAOEXISTE1', 50_000)).rejects.toThrow('Cupom não encontrado.');
    await expect(depositWith(bia, c.code, 29_999)).rejects.toThrow(/depósito mínimo de US\$ 300,00/);
    const old = await coupons.create(adminId, coupon({ validUntil: new Date(Date.now() - 60_000).toISOString() }));
    await expect(depositWith(bia, old.code, 50_000)).rejects.toThrow(/expirou/);

    await depositWith(bia, c.code, 50_000);
    const other = await coupons.create(adminId, coupon());
    await expect(depositWith(bia, other.code, 50_000)).rejects.toThrow(/já tem um bônus aberto/);
    await createBonusService(pool).cancel(bia);
    await expect(depositWith(bia, c.code, 50_000)).rejects.toThrow(/já foi utilizado/);

    const once = await coupons.create(adminId, coupon({ maxUses: 1 }));
    await depositWith(await newUser(), once.code, 50_000);
    await expect(depositWith(await newUser(), once.code, 50_000)).rejects.toThrow(/esgotou/);
  });

  it('first-deposit coupons only work on the first deposit', async () => {
    const first = await coupons.create(adminId, coupon({ firstDepositOnly: true }));
    const bia = await newUser();
    await pool.query(`insert into deposits (user_id, amount_cents, status, credited_cents, paid_at, fx_rate) values ($1, 5000, 'paid', 1000, now(), 5)`, [bia]);
    await expect(depositWith(bia, first.code, 50_000)).rejects.toThrow(/apenas para o primeiro depósito/);
    expect((await coupons.list(bia)).coupons.some((x) => x.code === first.code)).toBe(false);
  });

  it('lists active coupons for the client and marks an open bonus', async () => {
    const bia = await newUser();
    const hidden = await coupons.create(adminId, coupon({ active: false }));
    const shown = await coupons.create(adminId, coupon({ featured: true }));
    let res = await coupons.list(bia);
    expect(res.coupons.some((x) => x.code === hidden.code)).toBe(false);
    expect(res.coupons.find((x) => x.code === shown.code)).toMatchObject({ featured: true, used: false });
    expect(res.hasOpenBonus).toBe(false);
    await depositWith(bia, shown.code, 50_000);
    res = await coupons.list(bia);
    expect(res.hasOpenBonus).toBe(true);
    expect(res.coupons.find((x) => x.code === shown.code)?.used).toBe(true);
  });

  it('admin: a code is unique and edits are kept', async () => {
    const c = await coupons.create(adminId, coupon());
    await expect(coupons.create(adminId, coupon({ code: c.code }))).rejects.toThrow(/já existe um cupom/);
    const edited = await coupons.update(adminId, c.id, coupon({ code: c.code, pct: 150, active: false }));
    expect(edited).toMatchObject({ pct: 150, active: false });
  });
});
