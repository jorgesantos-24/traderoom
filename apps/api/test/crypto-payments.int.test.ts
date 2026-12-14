// Requires `npm run dev:deps` and `npm run db:migrate` first.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/lib/db.js';
import { fixedFx } from '../src/lib/fx.js';
import type { CryptoChargeRequest, CryptoGateway, CryptoPayoutRequest, PayoutState } from '../src/lib/gateway.js';
import { nowSignature } from '../src/lib/nowpayments.js';
import { createNowPaymentsGateway } from '../src/lib/nowpayments.js';
import { createPaymentService, DEFAULT_PAYMENT_LIMITS, type PaymentService } from '../src/services/payments.js';

const envFile = fileURLToPath(new URL('../../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const DOMAIN = 'crypto-int.traderoom.test';
const IPN = 'ipn-test';
const ADDRESS = 'TEmGwPeRTPiLFLVfBxXkSP91yc5GMNQhfS';
const fx = fixedFx(5, 4.9);

/** NOWPayments with the HTTP side faked; the real webhook parser (signatures) is kept. */
class FakeCrypto implements CryptoGateway {
  readonly name = 'nowpayments' as const;
  readonly label = 'Gateway cripto';
  parseWebhook = createNowPaymentsGateway({ apiKey: 'k', ipnSecret: IPN }).parseWebhook;
  charges: CryptoChargeRequest[] = [];
  payouts: CryptoPayoutRequest[] = [];
  chargeStatus = new Map<string, string>();
  payoutStatus = 'creating';
  async createCryptoCharge(req: CryptoChargeRequest) {
    this.charges.push(req);
    const providerId = String(5_000_000 + this.charges.length + Math.floor(Math.random() * 1e6));
    this.chargeStatus.set(providerId, 'pending');
    return {
      providerId,
      payAddress: 'TDepositAddr',
      payAmount: (req.usdCents / 100 + 0.31).toFixed(2),
      payCurrency: req.payCurrency,
      expiresAt: null,
      status: 'pending',
    };
  }
  async getCharge(providerId: string) {
    return { providerId, externalId: null, status: this.chargeStatus.get(providerId) ?? 'pending', amountCents: null };
  }
  async createCryptoPayout(req: CryptoPayoutRequest): Promise<PayoutState> {
    this.payouts.push(req);
    return {
      providerId: `np-${req.externalId}`,
      externalId: req.externalId,
      status: 'creating',
      amountCents: null,
      refundedAmountCents: null,
    };
  }
  async getPayout(providerId: string): Promise<PayoutState> {
    return { providerId, externalId: null, status: this.payoutStatus, amountCents: null, refundedAmountCents: null };
  }
}

let pool: pg.Pool;
let crypto: FakeCrypto;
let svc: PaymentService;

async function newUser(realCents = 0): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `insert into users (email, password_hash, name, role) values ($1, '!', 'Cripto Teste', 'user') returning id`,
    [`u-${randomUUID()}@${DOMAIN}`],
  );
  const id = rows[0]!.id;
  await pool.query(`insert into accounts (user_id, kind, balance_cents) values ($1, 'real', $2), ($1, 'demo', 1000000)`, [id, realCents]);
  return id;
}
const real = async (userId: string) =>
  Number(
    (await pool.query<{ b: string }>(`select balance_cents as b from accounts where user_id = $1 and kind = 'real'`, [userId])).rows[0]?.b,
  );

beforeAll(() => {
  pool = createPool(loadConfig());
});

beforeEach(() => {
  crypto = new FakeCrypto();
  svc = createPaymentService({
    pool,
    gateway: null,
    postbackUrl: null,
    fx,
    crypto,
    cryptoWithdrawals: true,
    withdrawFeePct: 2,
    limits: DEFAULT_PAYMENT_LIMITS,
  });
});

afterAll(async () => {
  const users = `select id from users where email like '%@${DOMAIN}'`;
  await pool.query(`delete from ledger where user_id in (${users})`);
  await pool.query(`delete from admin_audit where admin_id in (${users})`);
  await pool.query(`delete from deposits where user_id in (${users})`);
  await pool.query(`delete from withdrawals where user_id in (${users})`);
  await pool.query(`delete from users where email like $1`, [`%@${DOMAIN}`]);
  await pool.end();
});

describe('crypto deposits', () => {
  it('shows crypto in the info even with Pix off', async () => {
    const user = await newUser();
    const info = await svc.info(user);
    expect(info.enabled).toBe(false);
    expect(info.crypto).toMatchObject({ symbol: 'USDT', network: 'TRC20', withdrawals: true, withdrawFeePct: 2, depositMinUsdCents: 2000 });
  });

  it('gives an address, needs no CPF, and credits the dollars once when the signed IPN says finished', async () => {
    const user = await newUser();
    await expect(svc.createDeposit(user, { usdCents: 1000, method: 'crypto' })).rejects.toMatchObject({ statusCode: 400 });
    const dep = await svc.createDeposit(user, { usdCents: 10000, method: 'crypto' });
    expect(dep).toMatchObject({
      method: 'crypto',
      status: 'pending',
      usdCents: 10000,
      pixCode: null,
      crypto: { address: 'TDepositAddr', amount: '100.31', symbol: 'USDT', network: 'TRC20' },
    });
    expect(crypto.charges[0]).toMatchObject({ externalId: dep.id, usdCents: 10000, payCurrency: 'usdttrc20' });

    const providerId = [...crypto.chargeStatus.keys()][0]!;
    const body = { payment_id: Number(providerId), payment_status: 'finished', order_id: dep.id };
    const raw = Buffer.from(JSON.stringify(body));
    // A forged IPN is refused; the real one only names the payment, whose status is read back from the API.
    expect(await svc.handleWebhook('nowpayments', raw, { 'x-nowpayments-sig': nowSignature(body, 'wrong') })).toBe(false);
    expect(await svc.handleWebhook('nowpayments', raw, { 'x-nowpayments-sig': nowSignature(body, IPN) })).toBe(true);
    expect(await real(user)).toBe(0);

    crypto.chargeStatus.set(providerId, 'paid');
    await svc.handleWebhook('nowpayments', raw, { 'x-nowpayments-sig': nowSignature(body, IPN) });
    await svc.handleWebhook('nowpayments', raw, { 'x-nowpayments-sig': nowSignature(body, IPN) });
    expect(await real(user)).toBe(10000);
    const { rows } = await pool.query<{ note: string }>(`select note from ledger where user_id = $1 and kind = 'deposit'`, [user]);
    expect(rows.map((r) => r.note)).toEqual(['Depósito cripto: 100.31 USDT (TRC20)']);
    expect((await svc.getDeposit(user, dep.id)).status).toBe('paid');
  });

  it('leaves a partial payment pending for the admin', async () => {
    const user = await newUser();
    const dep = await svc.createDeposit(user, { usdCents: 5000, method: 'crypto' });
    const providerId = [...crypto.chargeStatus.keys()][0]!;
    crypto.chargeStatus.set(providerId, 'partially_paid');
    expect((await svc.getDeposit(user, dep.id)).status).toBe('pending');
    expect(await real(user)).toBe(0);
  });
});

describe('crypto withdrawals', () => {
  it('debits the dollars, waits for review, sends USDT minus the 2% fee and completes', async () => {
    const user = await newUser(10000);
    const admin = await newUser();
    await expect(
      svc.requestWithdrawal(user, { amountCents: 5000, method: 'crypto', cryptoAddress: 'not-an-address' }),
    ).rejects.toMatchObject({
      statusCode: 400,
    });
    // At most US$ 1.000 per withdrawal, as with Pix.
    await expect(svc.requestWithdrawal(user, { amountCents: 100_001, method: 'crypto', cryptoAddress: ADDRESS })).rejects.toMatchObject({
      statusCode: 400,
    });
    const w = await svc.requestWithdrawal(user, { amountCents: 5000, method: 'crypto', cryptoAddress: ADDRESS });
    expect(w).toMatchObject({
      method: 'crypto',
      status: 'requested',
      amountCents: 5000,
      feeCents: 100,
      pixAmountCents: 4900,
      cryptoAddress: ADDRESS,
      cryptoAsset: 'USDT (TRC20)',
      pixKey: null,
    });
    expect(await real(user)).toBe(5000);
    expect(crypto.payouts).toHaveLength(0);

    const approved = await svc.approve(admin, w.id);
    expect(approved).toMatchObject({ status: 'processing', providerStatus: 'creating' });
    expect(crypto.payouts[0]).toMatchObject({ externalId: w.id, address: ADDRESS, currency: 'usdttrc20', amount: '49.00' });

    // Their "failed" may still resume: no money back.
    crypto.payoutStatus = 'error';
    await svc.syncOpen();
    expect((await svc.refreshWithdrawal(w.id)).status).toBe('processing');
    expect(await real(user)).toBe(5000);

    crypto.payoutStatus = 'completed';
    await svc.syncOpen();
    expect((await svc.refreshWithdrawal(w.id)).status).toBe('completed');
    expect(await real(user)).toBe(5000);
  });

  it('gives the money back when NOWPayments rejects the payout', async () => {
    const user = await newUser(3000);
    const admin = await newUser();
    const w = await svc.requestWithdrawal(user, { amountCents: 3000, method: 'crypto', cryptoAddress: ADDRESS });
    await svc.approve(admin, w.id);
    crypto.payoutStatus = 'failed';
    await svc.refreshWithdrawal(w.id);
    expect((await svc.listWithdrawals(user))[0]!.status).toBe('failed');
    expect(await real(user)).toBe(3000);
  });

  it('is refused while crypto withdrawals are off', async () => {
    const off = createPaymentService({ pool, gateway: null, postbackUrl: null, fx, crypto, cryptoWithdrawals: false });
    const user = await newUser(3000);
    await expect(off.requestWithdrawal(user, { amountCents: 3000, method: 'crypto', cryptoAddress: ADDRESS })).rejects.toMatchObject({
      statusCode: 503,
    });
  });
});
