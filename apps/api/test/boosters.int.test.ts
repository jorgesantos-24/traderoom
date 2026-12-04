// Requires `npm run dev:deps` and `npm run db:migrate` first.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { boostedPayoutPct } from '@traderoom/shared';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/lib/db.js';
import { createBoosterService, type BoosterService } from '../src/services/boosters.js';

const envFile = fileURLToPath(new URL('../../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const DOMAIN = 'boosters-int.traderoom.test';
let pool: pg.Pool;
let svc: BoosterService;

async function newUser(realCents: number): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(`insert into users (email, password_hash, name) values ($1, '!', 'Booster') returning id`, [
    `u-${randomUUID()}@${DOMAIN}`,
  ]);
  const id = rows[0]!.id;
  await pool.query('insert into accounts (user_id) values ($1)', [id]);
  await pool.query(`update accounts set balance_cents = $2 where user_id = $1 and kind = 'real'`, [id, realCents]);
  return id;
}
const real = async (id: string) =>
  Number((await pool.query<{ b: string }>(`select balance_cents as b from accounts where user_id = $1 and kind = 'real'`, [id])).rows[0]!.b);
const idOf = async (name: string) => (await pool.query<{ id: number }>('select id from boosters where name = $1', [name])).rows[0]!.id;
const endAll = (id: string) => pool.query(`update user_boosters set ends_at = now() - interval '1 second' where user_id = $1`, [id]);

beforeAll(() => {
  pool = createPool(loadConfig());
  svc = createBoosterService(pool);
});

afterAll(async () => {
  const users = `select id from users where email like '%@${DOMAIN}'`;
  await pool.query(`delete from ledger where user_id in (${users})`);
  await pool.query(`delete from user_boosters where user_id in (${users})`);
  await pool.query(`delete from users where email like '%@${DOMAIN}'`);
  await pool.end();
});

describe('boosters', () => {
  it('lists the four shipped boosters', async () => {
    const { boosters, active } = await svc.list(await newUser(0));
    expect(boosters.map((b) => [b.name, b.kind, b.pct, b.priceCents, b.durationMin, b.featured])).toEqual([
      ['Boas-vindas', 'fixed', 90, 0, 60, false],
      ['Bronze', 'add', 4, 500, 5, false],
      ['Gold', 'add', 15, 1500, 10, true],
      ['Silver', 'add', 7, 2500, 20, false],
    ]);
    expect(active).toBeNull();
  });

  it('the welcome booster is free and once per client', async () => {
    const user = await newUser(0);
    const s = await svc.buy(user, await idOf('Boas-vindas'));
    expect(s.active).toMatchObject({ name: 'Boas-vindas', kind: 'fixed', pct: 90 });
    expect(Date.parse(s.active!.endsAt) - Date.parse(s.active!.startsAt)).toBe(60 * 60_000);
    expect(s.boosters.find((b) => b.name === 'Boas-vindas')?.used).toBe(true);
    await endAll(user);
    await expect(svc.buy(user, await idOf('Boas-vindas'))).rejects.toThrow(/já usou/);
  });

  it('a paid booster comes out of the real balance; one at a time; refused without balance', async () => {
    const user = await newUser(2_000);
    await expect(svc.buy(user, await idOf('Silver'))).rejects.toThrow(/insuficiente.*US\$ 25,00/);
    await svc.buy(user, await idOf('Gold'));
    expect(await real(user)).toBe(500);
    const { rows } = await pool.query<{ kind: string; delta_cents: string; note: string }>(
      `select kind, delta_cents, note from ledger where user_id = $1`,
      [user],
    );
    expect(rows).toEqual([{ kind: 'booster', delta_cents: '-1500', note: 'Booster Gold (+15% por 10 min)' }]);
    await expect(svc.buy(user, await idOf('Bronze'))).rejects.toThrow(/Aguarde o booster ativo expirar/);
    await endAll(user);
    await svc.buy(user, await idOf('Bronze'));
    expect(await real(user)).toBe(0);
    expect(await svc.buy(user, await idOf('Bronze')).catch((e: Error) => e.message)).toMatch(/Aguarde/);
  });
});

describe('boostedPayoutPct', () => {
  it('adds points or sets a floor', () => {
    expect(boostedPayoutPct(81, null)).toBe(81);
    expect(boostedPayoutPct(81, { kind: 'add', pct: 4 })).toBe(85);
    expect(boostedPayoutPct(81, { kind: 'fixed', pct: 90 })).toBe(90);
    expect(boostedPayoutPct(91, { kind: 'fixed', pct: 90 })).toBe(91);
  });
});
