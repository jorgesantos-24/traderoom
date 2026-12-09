/**
 * Client for the NOWPayments API (docs: https://documenter.getpostman.com/view/7907941/2s93JusNJt).
 *
 * - Base https://api.nowpayments.io/v1, every call sends `x-api-key`.
 * - Deposits: POST /payment (price in USD, pay_currency e.g. usdttrc20) gives an address and an amount of the coin.
 *   Statuses: waiting, confirming, confirmed, sending, partially_paid, finished, failed, refunded, expired.
 *   Only `finished` credits; `partially_paid` is left for the admin.
 * - Payouts: POST /payout with a Bearer token from POST /auth (account e-mail + password), then
 *   POST /payout/{batch id}/verify with a 2FA code. With the account's authenticator secret we generate the code
 *   (TOTP); without it the payout waits for verification in the NOWPayments dashboard (rejected after an hour).
 *   Payouts only go out from a whitelisted IP to whitelisted addresses unless NOWPayments turns that off.
 *   Statuses: creating, waiting, processing, sending, finished, failed (may resume), rejected. Final: finished, rejected.
 * - IPN: POST JSON signed `x-nowpayments-sig` = hex HMAC-SHA512(IPN secret, JSON of the body with keys sorted).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { GatewayError, header, type ChargeState, type CryptoGateway, type PayoutState, type WebhookEvent } from './gateway.js';

export const NOWPAYMENTS_API_URL = 'https://api.nowpayments.io/v1';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null;

/** NOWPayments payment status → the shared vocabulary (see gateway.ts). */
export function chargeStatus(raw: string | null): string {
  const s = (raw ?? 'unknown').toLowerCase();
  switch (s) {
    case 'waiting':
    case 'confirming':
    case 'confirmed':
    case 'sending':
      return 'pending';
    case 'finished':
      return 'paid';
    case 'failed':
      return 'failed';
    case 'expired':
      return 'expired';
    case 'refunded':
      return 'refunded';
    default:
      // partially_paid and anything new: stored, nothing credited.
      return s;
  }
}

/** NOWPayments payout status → the shared vocabulary. Their `failed` may still resume, so it does not give money back. */
export function payoutStatus(raw: string | null): string {
  const s = (raw ?? 'unknown').toLowerCase();
  switch (s) {
    case 'finished':
      return 'completed';
    case 'rejected':
      return 'failed';
    case 'failed':
      return 'error';
    default:
      return s;
  }
}

export function parseNowCharge(body: unknown): ChargeState {
  const d = obj(body);
  const providerId = str(d.payment_id);
  if (!providerId) throw new GatewayError('Resposta do gateway sem id do pagamento.', 502);
  return { providerId, externalId: str(d.order_id), status: chargeStatus(str(d.payment_status)), amountCents: null };
}

export function parseNowPayout(body: unknown, wanted?: string): PayoutState {
  const b = obj(body);
  const list = Array.isArray(body) ? body : Array.isArray(b.withdrawals) ? b.withdrawals : Array.isArray(b.data) ? b.data : [body];
  const items = list.map(obj);
  const d = (wanted ? items.find((w) => str(w.id) === wanted) : undefined) ?? items[0] ?? {};
  const providerId = str(d.id) ?? wanted;
  if (!providerId) throw new GatewayError('Resposta do gateway sem id do saque.', 502);
  return {
    providerId,
    externalId: str(d.unique_external_id),
    status: payoutStatus(str(d.status)),
    amountCents: null,
    refundedAmountCents: null,
  };
}

/** Keys sorted at every level, as NOWPayments signs them. */
function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    return Object.keys(v as Json)
      .sort()
      .reduce<Json>((acc, k) => {
        acc[k] = sortDeep((v as Json)[k]);
        return acc;
      }, {});
  }
  return v;
}

export function nowSignature(body: unknown, ipnSecret: string): string {
  return createHmac('sha512', ipnSecret)
    .update(JSON.stringify(sortDeep(body)))
    .digest('hex');
}

export function verifyNowSignature(rawBody: Buffer, signature: string | undefined, ipnSecret: string): unknown {
  if (!signature) return null;
  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  const a = Buffer.from(signature.trim().toLowerCase(), 'utf8');
  const b = Buffer.from(nowSignature(body, ipnSecret), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b) ? body : null;
}

/** RFC 4648 base32 (the authenticator secret). */
function base32(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secret.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = alphabet.indexOf(ch);
    if (i < 0) throw new Error('NOWPAYMENTS_2FA_SECRET não é base32.');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 6238 code (SHA-1, 30 s, 6 digits), what an authenticator app shows. */
export function totp(secret: string, nowMs = Date.now()): string {
  const counter = Math.floor(nowMs / 1000 / 30);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', base32(secret)).update(msg).digest();
  const off = h[h.length - 1]! & 0xf;
  const code = (h.readUInt32BE(off) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, '0');
}

export interface NowPaymentsOptions {
  apiKey: string;
  ipnSecret: string;
  /** Account login, for payouts. Without them payouts are refused. */
  email?: string;
  password?: string;
  /** Authenticator secret (base32), to verify payouts by itself. */
  twoFactorSecret?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

export function createNowPaymentsGateway(opts: NowPaymentsOptions): CryptoGateway {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const base = (opts.baseUrl ?? NOWPAYMENTS_API_URL).replace(/\/+$/, '');
  let token: { value: string; until: number } | null = null;

  async function call(method: 'GET' | 'POST', path: string, body?: unknown, bearer?: string): Promise<unknown> {
    const headers: Record<string, string> = { 'x-api-key': opts.apiKey, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
      });
    } catch (err) {
      throw new GatewayError(`Sem resposta do gateway cripto (${err instanceof Error ? err.name : 'erro de rede'}).`, 504);
    }
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // Plain text (verify answers "OK").
    }
    if (!res.ok) {
      const j = obj(json);
      const msg = str(j.message) ?? str(j.code) ?? text.slice(0, 200);
      throw new GatewayError(`Gateway cripto respondeu ${res.status}: ${msg || 'sem detalhes'}`, res.status);
    }
    return json ?? text;
  }

  async function auth(): Promise<string> {
    if (!opts.email || !opts.password) throw new GatewayError('Saques cripto não configurados (login da NOWPayments ausente).', 503);
    if (token && token.until > now()) return token.value;
    const value = str(obj(await call('POST', '/auth', { email: opts.email, password: opts.password })).token);
    if (!value) throw new GatewayError('Gateway cripto não devolveu o token de acesso.', 502);
    // The token lasts 5 minutes.
    token = { value, until: now() + 4 * 60_000 };
    return value;
  }

  return {
    name: 'nowpayments',
    label: 'Gateway cripto',

    async createCryptoCharge(req) {
      const d = obj(
        await call('POST', '/payment', {
          price_amount: Number((req.usdCents / 100).toFixed(2)),
          price_currency: 'usd',
          pay_currency: req.payCurrency,
          order_id: req.externalId,
          order_description: 'Depósito em conta',
          ...(req.postbackUrl ? { ipn_callback_url: req.postbackUrl } : {}),
        }),
      );
      const state = parseNowCharge(d);
      const payAddress = str(d.pay_address);
      const payAmount = str(d.pay_amount);
      if (!payAddress || !payAmount) throw new GatewayError('Gateway cripto não devolveu o endereço de depósito.', 502);
      return {
        providerId: state.providerId,
        payAddress,
        payAmount,
        payCurrency: str(d.pay_currency) ?? req.payCurrency,
        expiresAt: str(d.expiration_estimate_date),
        status: state.status,
      };
    },

    async getCharge(providerId) {
      return parseNowCharge(await call('GET', `/payment/${encodeURIComponent(providerId)}`));
    },

    async createCryptoPayout(req) {
      const bearer = await auth();
      const b = obj(
        await call(
          'POST',
          '/payout',
          {
            ...(req.postbackUrl ? { ipn_callback_url: req.postbackUrl } : {}),
            withdrawals: [
              {
                address: req.address,
                currency: req.currency,
                amount: Number(req.amount),
                payout_description: req.description,
                unique_external_id: req.externalId,
                ...(req.postbackUrl ? { ipn_callback_url: req.postbackUrl } : {}),
              },
            ],
          },
          bearer,
        ),
      );
      const state = { ...parseNowPayout(b), externalId: req.externalId };
      const batchId = str(b.id) ?? str(obj((b.withdrawals as unknown[] | undefined)?.[0]).batch_withdrawal_id);
      if (opts.twoFactorSecret && batchId) {
        // Verified right away; if this fails the payout waits for verification in the dashboard.
        await call(
          'POST',
          `/payout/${encodeURIComponent(batchId)}/verify`,
          { verification_code: totp(opts.twoFactorSecret, now()) },
          bearer,
        );
      }
      return state;
    },

    async getPayout(providerId) {
      return parseNowPayout(await call('GET', `/payout/${encodeURIComponent(providerId)}`, undefined, await auth()), providerId);
    },

    parseWebhook(rawBody, headers): WebhookEvent | null {
      const body = verifyNowSignature(rawBody, header(headers, 'x-nowpayments-sig'), opts.ipnSecret);
      if (!body) return null;
      const d = obj(body);
      const paymentId = str(d.payment_id);
      // Payments: read back from the API before anything is credited.
      if (paymentId) return { kind: 'charge-ref', providerId: paymentId };
      if (str(d.id) && (str(d.batch_withdrawal_id) || str(d.address))) return { kind: 'payout', state: parseNowPayout(d) };
      return { kind: 'ignored' };
    },
  };
}
