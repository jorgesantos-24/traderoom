import { describe, expect, it } from 'vitest';
import { createNowPaymentsGateway, nowSignature, payoutStatus, chargeStatus, totp } from '../src/lib/nowpayments.js';

const IPN = 'ipn-secret';

function fakeFetch(routes: Record<string, (body: unknown) => unknown>) {
  const calls: { method: string; path: string; body: unknown; headers: Record<string, string> }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/v1/, '');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method ?? 'GET', path, body, headers: init.headers as Record<string, string> });
    const key = `${init.method} ${path}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    const out = handler(body);
    return new Response(typeof out === 'string' ? out : JSON.stringify(out), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('NOWPayments', () => {
  it('generates RFC 6238 codes', () => {
    // RFC 6238 test secret "12345678901234567890" in base32, T = 59 s → 94287082 (last 6 digits).
    expect(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000)).toBe('287082');
    expect(totp('gezd gnbv gy3t qojq gezd gnbv gy3t qojq', 1_111_111_109_000)).toBe('081804');
  });

  it('maps statuses: only finished credits, their failed does not refund', () => {
    expect(chargeStatus('waiting')).toBe('pending');
    expect(chargeStatus('confirming')).toBe('pending');
    expect(chargeStatus('finished')).toBe('paid');
    expect(chargeStatus('partially_paid')).toBe('partially_paid');
    expect(chargeStatus('expired')).toBe('expired');
    expect(payoutStatus('FINISHED')).toBe('completed');
    expect(payoutStatus('REJECTED')).toBe('failed');
    expect(payoutStatus('FAILED')).toBe('error');
    expect(payoutStatus('SENDING')).toBe('sending');
  });

  it('accepts only IPNs signed over the sorted body', () => {
    const g = createNowPaymentsGateway({ apiKey: 'k', ipnSecret: IPN });
    const body = { payment_status: 'finished', payment_id: 5077125051, order_id: 'abc', fee: { serviceFee: 0, currency: 'usdttrc20' } };
    const raw = Buffer.from(JSON.stringify(body));
    const sig = nowSignature(body, IPN);
    expect(g.parseWebhook(raw, { 'x-nowpayments-sig': sig })).toEqual({ kind: 'charge-ref', providerId: '5077125051' });
    expect(g.parseWebhook(raw, { 'x-nowpayments-sig': nowSignature(body, 'other') })).toBeNull();
    expect(g.parseWebhook(raw, {})).toBeNull();

    const payout = { id: '5000000000', batch_withdrawal_id: '5000000713', status: 'FINISHED', address: 'T...', amount: '98' };
    const ev = g.parseWebhook(Buffer.from(JSON.stringify(payout)), { 'x-nowpayments-sig': nowSignature(payout, IPN) });
    expect(ev).toMatchObject({ kind: 'payout', state: { providerId: '5000000000', status: 'completed' } });
  });

  it('creates a USDT deposit in dollars', async () => {
    const { f, calls } = fakeFetch({
      'POST /payment': () => ({
        payment_id: '111',
        payment_status: 'waiting',
        pay_address: 'TAddr',
        pay_amount: 100.31,
        pay_currency: 'usdttrc20',
        order_id: 'dep-1',
        expiration_estimate_date: '2026-12-09T00:00:00.000Z',
      }),
      'GET /payment/111': () => ({ payment_id: 111, payment_status: 'finished', order_id: 'dep-1' }),
    });
    const g = createNowPaymentsGateway({ apiKey: 'k', ipnSecret: IPN, fetch: f });
    const c = await g.createCryptoCharge({
      externalId: 'dep-1',
      usdCents: 10000,
      payCurrency: 'usdttrc20',
      postbackUrl: 'https://x.test/hook',
    });
    expect(c).toEqual({
      providerId: '111',
      payAddress: 'TAddr',
      payAmount: '100.31',
      payCurrency: 'usdttrc20',
      expiresAt: '2026-12-09T00:00:00.000Z',
      status: 'pending',
    });
    expect(calls[0]!.body).toMatchObject({
      price_amount: 100,
      price_currency: 'usd',
      pay_currency: 'usdttrc20',
      order_id: 'dep-1',
      ipn_callback_url: 'https://x.test/hook',
    });
    expect(calls[0]!.headers['x-api-key']).toBe('k');
    expect(await g.getCharge('111')).toEqual({ providerId: '111', externalId: 'dep-1', status: 'paid', amountCents: null });
  });

  it('sends a payout with a token and verifies it with the 2FA code', async () => {
    const { f, calls } = fakeFetch({
      'POST /auth': () => ({ token: 'jwt' }),
      'POST /payout': () => ({
        id: '5000000713',
        withdrawals: [{ id: '5000000000', batch_withdrawal_id: '5000000713', status: 'CREATING', unique_external_id: 'w-1' }],
      }),
      'POST /payout/5000000713/verify': () => 'OK',
      'GET /payout/5000000000': () => [{ id: '5000000000', status: 'FINISHED' }],
    });
    const g = createNowPaymentsGateway({
      apiKey: 'k',
      ipnSecret: IPN,
      email: 'a@b.c',
      password: 'p',
      twoFactorSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
      fetch: f,
      now: () => 59_000,
    });
    const p = await g.createCryptoPayout({
      externalId: 'w-1',
      address: 'TAddr',
      currency: 'usdttrc20',
      amount: '98.00',
      description: 'Saque',
      postbackUrl: null,
    });
    expect(p).toMatchObject({ providerId: '5000000000', externalId: 'w-1', status: 'creating' });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /auth', 'POST /payout', 'POST /payout/5000000713/verify']);
    expect(calls[1]!.headers.authorization).toBe('Bearer jwt');
    expect(calls[1]!.body).toMatchObject({
      withdrawals: [{ address: 'TAddr', currency: 'usdttrc20', amount: 98, unique_external_id: 'w-1' }],
    });
    expect(calls[2]!.body).toEqual({ verification_code: '287082' });
    expect((await g.getPayout('5000000000')).status).toBe('completed');
    // The token is reused.
    expect(calls.filter((c) => c.path === '/auth')).toHaveLength(1);
  });

  it('refuses payouts without the account login', async () => {
    const g = createNowPaymentsGateway({ apiKey: 'k', ipnSecret: IPN, fetch: fakeFetch({}).f });
    await expect(
      g.createCryptoPayout({ externalId: 'w', address: 'T', currency: 'usdttrc20', amount: '1', description: '', postbackUrl: null }),
    ).rejects.toThrow(/não configurados/);
  });
});
