// Requires `npm run dev:deps` and `npm run db:migrate` first.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { loadConfig } from '../src/config.js';
import { createPool, inTransaction } from '../src/lib/db.js';
import { createAuthService } from '../src/services/auth.js';
import { assertNoActiveBonus, createBonusService, forfeitDepositBonus, grantWelcomeBonus, settleBonusPart } from '../src/services/bonus.js';
import { createReferralService, rewardDeposit, shortName, voidDepositReward, type ReferralService } from '../src/services/referrals.js';

const envFile = fileURLToPath(new URL('../../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const DOMAIN = 'referrals-int.traderoom.test';
let pool: pg.Pool;
let referrals: ReferralService;

const register = (name: string, opts: { code?: string; ip?: string } = {}) =>
  createAuthService(pool).register(
    { email: `u-${randomUUID()}@${DOMAIN}`, password: 'senha-de-teste-123', name, referralCode: opts.code },
    { ip: opts.ip ?? null },
  );

const codeOf = async (id: string) =>
  (await pool.query<{ c: string }>('select referral_code as c from users where id = $1', [id])).rows[0]!.c;
const referrerOf = async (id: string) =>
  (await pool.query<{ r: string | null }>('select referred_by as r from users where id = $1', [id])).rows[0]!.r;
const realBalance = async (id: string) =>
  Number((await pool.query<{ b: string }>(`select balance_cents as b from accounts where user_id = $1 and kind = 'real'`, [id])).rows[0]!.b);

/** A paid deposit of `usdCents`, as the payment webhook leaves it, with the reward step it runs. */
async function paidDeposit(userId: string, usdCents: number): Promise<string> {
  return inTransaction(pool, async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `insert into deposits (user_id, amount_cents, status, credited_cents, paid_at, fx_rate) values ($1, $2, 'paid', $3, now(), 5)
       returning id`,
      [userId, usdCents * 5, usdCents],
    );
    const id = rows[0]!.id;
    await c.query(`update accounts set balance_cents = balance_cents + $2 where user_id = $1 and kind = 'real'`, [userId, usdCents]);
    await rewardDeposit(c, { id, userId, creditedUsdCents: usdCents });
    await grantWelcomeBonus(c, { id, userId, creditedUsdCents: usdCents });
    return id;
  });
}

beforeAll(async () => {
  pool = createPool(loadConfig());
  referrals = createReferralService(pool);
});

afterAll(async () => {
  const users = `select id from users where email like '%@${DOMAIN}'`;
  await pool.query(`delete from referral_rewards where referrer_id in (${users}) or referred_id in (${users})`);
  await pool.query(`delete from bonuses where user_id in (${users})`);
  await pool.query(`delete from ledger where user_id in (${users})`);
  await pool.query(`delete from orders where user_id in (${users})`);
  await pool.query(`delete from deposits where user_id in (${users})`);
  await pool.query(`update users set referred_by = null where email like '%@${DOMAIN}'`);
  await pool.query(`delete from users where email like '%@${DOMAIN}'`);
  await pool.end();
});

describe('invite links', () => {
  it('every user gets an 8-character code; signing up with it links the friend', async () => {
    const ana = await register('Ana Lucia Nunes', { ip: '10.0.0.1' });
    const code = await codeOf(ana.id);
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    const bia = await register('Bia Souza', { code: code.toLowerCase(), ip: '10.0.0.2' });
    expect(await referrerOf(bia.id)).toBe(ana.id);
  });

  it('an unknown code or one used from the inviter’s own IP signs up unlinked, without an error', async () => {
    const ana = await register('Ana', { ip: '10.0.0.3' });
    const ghost = await register('Fantasma', { code: 'ZZZZZZZZ', ip: '10.0.0.4' });
    expect(await referrerOf(ghost.id)).toBeNull();
    const twin = await register('Ana de novo', { code: await codeOf(ana.id), ip: '10.0.0.3' });
    expect(await referrerOf(twin.id)).toBeNull();
  });
});

describe('US$ 10 on the friend’s first deposit', () => {
  it('pays the referrer once, when the first deposit is paid', async () => {
    const ana = await register('Ana Lucia Nunes', { ip: '10.0.1.1' });
    const bia = await register('Bia Souza', { code: await codeOf(ana.id), ip: '10.0.1.2' });
    await paidDeposit(bia.id, 2_000);
    expect(await realBalance(ana.id)).toBe(1_000);
    await paidDeposit(bia.id, 54_321); // later deposits earn nothing more
    expect(await realBalance(ana.id)).toBe(1_000);

    const s = await referrals.summary(ana.id);
    expect(s).toMatchObject({ earnedCents: 1_000, pendingCents: 0, rewardCents: 1_000 });
    expect(s.friends).toEqual([expect.objectContaining({ name: 'Bia S.', deposited: true, earnedCents: 1_000, pendingCents: 0 })]);
    const { rows } = await pool.query<{ kind: string; note: string }>(`select kind, note from ledger where user_id = $1 order by created_at`, [ana.id]);
    expect(rows).toEqual([{ kind: 'referral', note: 'Indicação: primeiro depósito de Bia S.' }]);
  });

  it('a reversed first deposit takes the US$ 10 back, and the next deposit earns it again; users without a referrer owe nothing', async () => {
    const ana = await register('Ana', { ip: '10.0.3.1' });
    const bia = await register('Bia', { code: await codeOf(ana.id), ip: '10.0.3.2' });
    const dep = await paidDeposit(bia.id, 20_000);
    expect(await realBalance(ana.id)).toBe(1_000);
    await inTransaction(pool, (c) => voidDepositReward(c, dep));
    expect(await realBalance(ana.id)).toBe(0);
    expect((await referrals.summary(ana.id)).earnedCents).toBe(0);
    await paidDeposit(bia.id, 5_000);
    expect(await realBalance(ana.id)).toBe(1_000);

    const solo = await register('Solo', { ip: '10.0.3.3' });
    await paidDeposit(solo.id, 20_000);
    expect((await pool.query('select 1 from referral_rewards where referred_id = $1', [solo.id])).rowCount).toBe(0);
  });
});

describe('welcome bonus of a referred friend', () => {
  const bonus = () => createBonusService(pool);
  const friend = async (tag: string) => {
    const ana = await register('Ana', { ip: `10.1.${tag}.1` });
    return register('Bia', { code: await codeOf(ana.id), ip: `10.1.${tag}.2` });
  };
  const wallet = async (id: string) => (await bonus().state(id)).current?.balanceCents ?? 0;
  const volume = (id: string, stake: number) =>
    inTransaction(pool, (c) => settleBonusPart(c, id, { stakeCents: stake, bonusStakeCents: 0, creditCents: 0, counts: true }));

  it.each([
    [9_999, 0],
    [10_000, 2_500],
    [50_000, 25_000],
    [100_000, 100_000],
  ])('first deposit of %i cents puts %i cents in the bonus wallet, not in the real balance', async (dep, expected) => {
    const bia = await friend(String(dep % 250));
    await paidDeposit(bia.id, dep);
    expect(await realBalance(bia.id)).toBe(dep);
    expect(await wallet(bia.id)).toBe(expected);
  });

  it('only on the first deposit, and only for referred clients', async () => {
    const bia = await friend('50');
    expect((await bonus().state(bia.id)).eligible).toBe(true);
    await paidDeposit(bia.id, 20_000);
    await paidDeposit(bia.id, 100_000);
    expect(await wallet(bia.id)).toBe(5_000);
    expect((await bonus().state(bia.id)).eligible).toBe(false);

    const solo = await register('Solo', { ip: '10.1.51.1' });
    expect((await bonus().state(solo.id)).eligible).toBe(false);
    await paidDeposit(solo.id, 100_000);
    expect(await wallet(solo.id)).toBe(0);
  });

  it('holds withdrawals until the rollover; then the bonus wallet can be transferred to the real balance', async () => {
    const bia = await friend('60');
    await paidDeposit(bia.id, 10_000); // bonus US$ 25 → volume US$ 1,250
    const tryWithdraw = () => inTransaction(pool, (c) => assertNoActiveBonus(c, bia.id));
    await expect(tryWithdraw()).rejects.toThrow(/Faltam US\$ 1\.250,00/);
    await expect(bonus().transfer(bia.id)).rejects.toThrow(/bônus concluídos/);
    await volume(bia.id, 100_000);
    await expect(tryWithdraw()).rejects.toThrow(/Faltam US\$ 250,00/);
    await volume(bia.id, 30_000);
    await expect(tryWithdraw()).resolves.toBeUndefined();
    expect((await bonus().state(bia.id)).current).toMatchObject({ status: 'completed', wageredCents: 125_000, balanceCents: 2_500 });

    const s = await bonus().transfer(bia.id);
    expect(s.current).toBeNull();
    expect(s.history[0]).toMatchObject({ status: 'transferred', balanceCents: 0 });
    expect(await realBalance(bia.id)).toBe(12_500);
    const { rows } = await pool.query<{ kind: string }>(`select kind from ledger where user_id = $1 and kind = 'bonus_transfer'`, [bia.id]);
    expect(rows).toHaveLength(1);
  });

  it('cancelling empties the bonus wallet for good and frees withdrawals', async () => {
    const bia = await friend('70');
    await paidDeposit(bia.id, 50_000);
    const s = await bonus().cancel(bia.id);
    expect(s.current).toBeNull();
    expect(s.history[0]).toMatchObject({ status: 'cancelled', balanceCents: 0 });
    expect(await realBalance(bia.id)).toBe(50_000);
    await expect(inTransaction(pool, (c) => assertNoActiveBonus(c, bia.id))).resolves.toBeUndefined();
    await expect(bonus().cancel(bia.id)).rejects.toThrow(/não tem bônus ativo/);
  });

  it('a reversed deposit cancels its bonus', async () => {
    const bia = await friend('80');
    const dep = await paidDeposit(bia.id, 10_000);
    await inTransaction(pool, (c) => forfeitDepositBonus(c, dep));
    expect((await bonus().state(bia.id)).current).toBeNull();
  });
});

describe('shortName', () => {
  it('keeps the first name and the last initial', () => {
    expect(shortName('Ana Lucia Nunes')).toBe('Ana N.');
    expect(shortName('  joão  ')).toBe('joão');
    expect(shortName('')).toBe('Amigo');
  });
});
