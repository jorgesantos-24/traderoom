import type pg from 'pg';
import {
  CRYPTO_ASSET,
  ErrorCode,
  isValidCpf,
  isValidTronAddress,
  normalizePixKey,
  withdrawalFeeCents,
  onlyDigits,
  type AdminWithdrawalView,
  type AdminWithdrawalsQuery,
  type CreateDepositInput,
  type CreateWithdrawalInput,
  type DepositStatus,
  type KycStatus,
  type DepositView,
  type LedgerKind,
  type Page,
  type PaymentMethod,
  type PaymentsInfo,
  type PixKeyType,
  type WithdrawalStatus,
  type WithdrawalSpeed,
  type WithdrawalView,
} from '@traderoom/shared';
import { decodeCursor, encodeCursor } from '../lib/cursor.js';
import { inTransaction } from '../lib/db.js';
import { AppError } from '../lib/errors.js';
import { brlToUsdCents, FxUnavailableError, usdToBrlCents, type FxService } from '../lib/fx.js';
import {
  GatewayError,
  type ChargeState,
  type CryptoGateway,
  type GatewayName,
  type GatewayStatusSource,
  type Headers,
  type PaymentGateway,
  type PayoutState,
} from '../lib/gateway.js';
import { isoUs } from './orders.js';
import { rewardDeposit, voidDepositReward } from './referrals.js';
import { assertNoActiveBonus, forfeitDepositBonus, grantWelcomeBonus } from './bonus.js';
import { checkCoupon, grantCouponBonus } from './coupons.js';

export interface PaymentLimits {
  /** BRL cents (the Pix charge): a floor for when there is no quote. */
  depositMinCents: number;
  /** USD cents: the smallest deposit, in what it credits at the current quote. */
  depositMinUsdCents: number;
  /** BRL cents (the Pix charge). */
  depositMaxCents: number;
  /** USD cents (taken from the balance). */
  withdrawMinCents: number;
  /** USD cents: the most one withdrawal may take (Pix or crypto). */
  withdrawMaxCents: number;
  /** Pending (unpaid) Pix charges a user may have at once. */
  maxPendingDeposits: number;
  /** Withdrawals waiting for review or the bank. */
  maxOpenWithdrawals: number;
}

export const DEFAULT_PAYMENT_LIMITS: PaymentLimits = {
  depositMinCents: 1_000,
  depositMinUsdCents: 2_000,
  depositMaxCents: 5_000_000,
  withdrawMinCents: 500,
  withdrawMaxCents: 100_000,
  maxPendingDeposits: 3,
  maxOpenWithdrawals: 3,
};

export interface PaymentServiceDeps {
  pool: pg.Pool;
  /** Takes new deposits and withdrawals. Null when no gateway is configured: deposits and withdrawals are off. */
  gateway: PaymentGateway | null;
  /** Gateways used before the current one: still asked (and heard) about their own open transactions. */
  previousGateways?: PaymentGateway[];
  /** Absolute URL the gateway posts status changes to; null in development (status is then pulled on demand). */
  postbackUrl: string | null;
  limits?: PaymentLimits;
  /** Dollar quote: balances are in USD, Pix moves BRL. */
  fx: FxService;
  /** Broker fee kept on a standard withdrawal (admin review), in percent of the amount asked. Default 0. */
  withdrawFeePct?: number;
  /** Broker fee on an instant withdrawal (sent to the gateway with no review). Unset/null = instant withdrawals off. */
  instantWithdrawFeePct?: number | null;
  /** Throws unless the user passed identity verification (KYC). Checked on withdrawals only. Omitted = no check. */
  requireKyc?: (userId: string) => Promise<void>;
  /** Crypto deposits/withdrawals (NOWPayments); null/omitted = off. */
  crypto?: CryptoGateway | null;
  /** Where the crypto gateway posts status changes; null in development. */
  cryptoPostbackUrl?: string | null;
  /** Crypto withdrawals can be sent (the gateway login is configured). */
  cryptoWithdrawals?: boolean;
  /** Broker fee on a crypto withdrawal, in percent. Defaults to withdrawFeePct. */
  cryptoWithdrawFeePct?: number;
}

export interface PaymentService {
  info(userId: string): Promise<PaymentsInfo>;
  createDeposit(userId: string, input: CreateDepositInput): Promise<DepositView>;
  /** Pulls the latest status from the gateway while the charge is unpaid. */
  getDeposit(userId: string, id: string): Promise<DepositView>;
  listDeposits(userId: string): Promise<DepositView[]>;
  requestWithdrawal(userId: string, input: CreateWithdrawalInput): Promise<WithdrawalView>;
  listWithdrawals(userId: string): Promise<WithdrawalView[]>;
  /** The client takes back a withdrawal not yet sent to the bank; the full amount (fee included) returns to the balance. */
  cancelWithdrawal(userId: string, id: string): Promise<WithdrawalView>;
  adminList(q: AdminWithdrawalsQuery): Promise<Page<AdminWithdrawalView>>;
  approve(adminId: string, id: string): Promise<AdminWithdrawalView>;
  reject(adminId: string, id: string, note: string): Promise<AdminWithdrawalView>;
  refreshWithdrawal(id: string): Promise<AdminWithdrawalView>;
  /** Verifies and applies a notification posted to that gateway's webhook. Returns false for a bad signature. */
  handleWebhook(provider: GatewayName, rawBody: Buffer, headers: Headers): Promise<boolean>;
  /**
   * Asks each gateway about its open transactions: payouts being sent (EaglePay has no payout webhook) and
   * unpaid charges (covers lost webhooks and development, where the gateway cannot reach us).
   * Unpaid charges well past their expiry are closed. Returns how many were checked.
   */
  syncOpen(): Promise<{ deposits: number; withdrawals: number }>;
  /** `provider` defaults to the current gateway. */
  applyChargeState(state: ChargeState, provider?: GatewayName): Promise<void>;
  applyPayoutState(state: PayoutState, provider?: GatewayName): Promise<void>;
}

const disabled = () => new AppError(503, ErrorCode.Unavailable, 'Depósitos e saques ainda não estão disponíveis.');
const cryptoDisabled = () => new AppError(503, ErrorCode.Unavailable, 'Depósitos e saques em cripto ainda não estão disponíveis.');
const CRYPTO_LABEL = `${CRYPTO_ASSET.symbol} (${CRYPTO_ASSET.network})`;
/** USD cents as a coin amount worth US$ 1 (USDT), e.g. 9800 → "98.00". */
const usdtAmount = (c: number) => (c / 100).toFixed(2);
const gatewayFailed = (what: string) =>
  new AppError(502, ErrorCode.Unavailable, `Não foi possível ${what} agora. Tente novamente em instantes.`);
const fmt = (c: number) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const fmtUsd = (c: number) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'USD' });
const fmtRate = (r: number) => r.toLocaleString('pt-BR', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const noQuote = () => new AppError(503, ErrorCode.Unavailable, 'Cotação do dólar indisponível no momento. Tente novamente em instantes.');
export const maskCpf = (cpf: string): string => `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**`;

interface DepositRow {
  id: string;
  user_id: string;
  amount_cents: string;
  status: DepositStatus;
  provider: string | null;
  provider_id: string | null;
  pix_code: string | null;
  expires_at: string | null;
  credited_cents: string | null;
  fx_rate: string;
  created_at: string;
  paid_at: string | null;
  coupon_id: number | null;
  method: PaymentMethod;
  pay_address: string | null;
  pay_amount: string | null;
}
const DEPOSIT_COLS = `id, user_id, amount_cents, status, provider, provider_id, pix_code, ${isoUs('expires_at')} as expires_at, credited_cents, fx_rate,
  ${isoUs('created_at')} as created_at, ${isoUs('paid_at')} as paid_at, coupon_id, method, pay_address, pay_amount`;
const toDeposit = (r: DepositRow): DepositView => ({
  id: r.id,
  method: r.method,
  amountCents: Number(r.amount_cents),
  usdCents: r.credited_cents !== null ? Number(r.credited_cents) : brlToUsdCents(Number(r.amount_cents), Number(r.fx_rate)),
  fxRate: Number(r.fx_rate),
  status: r.status,
  pixCode: r.status === 'pending' ? r.pix_code : null,
  crypto:
    r.method === 'crypto' && r.status === 'pending' && r.pay_address && r.pay_amount
      ? { address: r.pay_address, amount: r.pay_amount, symbol: CRYPTO_ASSET.symbol, network: CRYPTO_ASSET.network }
      : null,
  expiresAt: r.expires_at,
  createdAt: r.created_at,
  paidAt: r.paid_at,
});

/** How long a payout request may be in flight; meanwhile the withdrawal cannot be refused or canceled. */
const SEND_GRACE = "interval '2 minutes'";
/**
 * Not sent to the bank yet, so it may still be refused (admin) or canceled (client): waiting for review, or approved
 * with no gateway id after a send that failed and is not still in flight.
 */
const REFUSABLE = (w: string) => `(${w}.status = 'requested' or (${w}.status = 'approved' and ${w}.provider_id is null
  and not coalesce(${w}.send_started_at > now() - ${SEND_GRACE} and ${w}.last_error is null, false)))`;

interface WithdrawalRow {
  id: string;
  user_id: string;
  amount_cents: string;
  pix_amount_cents: string;
  fee_cents: string;
  fx_rate: string;
  pix_key: string | null;
  pix_key_type: PixKeyType | null;
  method: PaymentMethod;
  crypto_address: string | null;
  crypto_currency: string | null;
  speed: WithdrawalSpeed;
  status: WithdrawalStatus;
  cancelable: boolean;
  provider: string | null;
  provider_id: string | null;
  provider_status: string | null;
  note: string | null;
  last_error: string | null;
  created_at: string;
  completed_at: string | null;
  email?: string;
  name?: string;
  cpf?: string | null;
}
const W_COLS = `w.id, w.user_id, w.amount_cents, w.fee_cents, w.pix_amount_cents, w.fx_rate, w.pix_key, w.pix_key_type, w.method, w.crypto_address, w.crypto_currency, w.speed, w.status, w.provider, w.provider_id, w.provider_status, w.note,
  w.last_error, ${isoUs('w.created_at')} as created_at, ${isoUs('w.completed_at')} as completed_at, coalesce(${REFUSABLE('w')}, false) as cancelable`;
const toWithdrawal = (r: WithdrawalRow): WithdrawalView => ({
  id: r.id,
  amountCents: Number(r.amount_cents),
  feeCents: Number(r.fee_cents),
  pixAmountCents: Number(r.pix_amount_cents),
  fxRate: Number(r.fx_rate),
  speed: r.speed,
  method: r.method,
  pixKeyType: r.pix_key_type,
  pixKey: r.pix_key,
  cryptoAddress: r.crypto_address,
  cryptoAsset: r.method === 'crypto' ? CRYPTO_LABEL : null,
  status: r.status,
  cancelable: r.cancelable,
  note: r.note,
  createdAt: r.created_at,
  completedAt: r.completed_at,
});
const toAdminWithdrawal = (r: WithdrawalRow): AdminWithdrawalView => ({
  ...toWithdrawal(r),
  userId: r.user_id,
  userEmail: r.email ?? '',
  userName: r.name ?? '',
  userCpf: r.cpf ?? null,
  lastError: r.last_error,
  providerStatus: r.provider_status,
});

/** Moves money on the user's real account and writes the ledger row, under the account lock. */
async function moveReal(
  c: pg.PoolClient,
  userId: string,
  delta: number,
  kind: LedgerKind,
  note: string | null,
  ref: { depositId?: string; withdrawalId?: string },
): Promise<number> {
  const { rows } = await c.query<{ balance_cents: string }>(
    `select balance_cents from accounts where user_id = $1 and kind = 'real' for update`,
    [userId],
  );
  if (!rows[0]) throw new Error(`real account missing for user ${userId}`);
  const after = Number(rows[0].balance_cents) + delta;
  if (after < 0) throw new AppError(400, ErrorCode.InsufficientBalance, 'Saldo insuficiente.');
  await c.query(`update accounts set balance_cents = $2 where user_id = $1 and kind = 'real'`, [userId, after]);
  await c.query(
    `insert into ledger (user_id, delta_cents, balance_after, kind, note, account, deposit_id, withdrawal_id)
     values ($1, $2, $3, $4, $5, 'real', $6, $7)`,
    [userId, delta, after, kind, note, ref.depositId ?? null, ref.withdrawalId ?? null],
  );
  return after;
}

export function createPaymentService(deps: PaymentServiceDeps): PaymentService {
  const { pool, gateway } = deps;
  const crypto = deps.crypto ?? null;
  const gateways: GatewayStatusSource[] = [
    ...(gateway ? [gateway] : []),
    ...(deps.previousGateways ?? []).filter((g) => g.name !== gateway?.name),
    ...(crypto ? [crypto] : []),
  ];
  /** Only the gateway that holds a transaction is asked about it. */
  const holder = (provider: string | null): GatewayStatusSource | null => gateways.find((g) => g.name === provider) ?? null;
  const cryptoFeePct = deps.cryptoWithdrawFeePct ?? deps.withdrawFeePct ?? 0;
  const cryptoWithdrawals = crypto !== null && (deps.cryptoWithdrawals ?? false);
  const limits = deps.limits ?? DEFAULT_PAYMENT_LIMITS;
  const feePct = deps.withdrawFeePct ?? 0;
  const instantFeePct = deps.instantWithdrawFeePct ?? null;
  /** Crypto deposits are measured in dollars; the Pix maximum, converted at a nominal R$ 5 per dollar. */
  const cryptoMaxUsdCents = Math.floor(limits.depositMaxCents / 5);

  async function depositById(db: pg.Pool | pg.PoolClient, id: string, lock = false): Promise<DepositRow | null> {
    const { rows } = await db.query<DepositRow>(`select ${DEPOSIT_COLS} from deposits where id = $1${lock ? ' for update' : ''}`, [id]);
    return rows[0] ?? null;
  }

  async function adminWithdrawal(db: pg.Pool | pg.PoolClient, id: string): Promise<AdminWithdrawalView> {
    const { rows } = await db.query<WithdrawalRow>(
      `select ${W_COLS}, u.email::text as email, u.name, u.cpf from withdrawals w join users u on u.id = w.user_id where w.id = $1`,
      [id],
    );
    if (!rows[0]) throw new AppError(404, ErrorCode.NotFound, 'Saque não encontrado.');
    return toAdminWithdrawal(rows[0]);
  }

  async function audit(c: pg.PoolClient, adminId: string, action: string, payload: Record<string, unknown>) {
    await c.query('insert into admin_audit (admin_id, action, payload) values ($1, $2, $3)', [adminId, action, JSON.stringify(payload)]);
  }

  /** BRL per dollar for this side, or 503 when no quote can be had. */
  /** The BRL charge that credits at least the USD minimum at `rate`. */
  const minDepositBrl = (rate: number): number =>
    Math.max(limits.depositMinCents, Math.ceil(limits.depositMinUsdCents * rate - 1e-9));

  async function currentQuote(side: 'deposit' | 'withdraw'): Promise<number> {
    try {
      const q = await deps.fx.quote();
      return side === 'deposit' ? q.depositRate : q.withdrawRate;
    } catch (err) {
      if (err instanceof FxUnavailableError) throw noQuote();
      throw err;
    }
  }

  /**
   * Sends an approved withdrawal to the gateway. adminId = the reviewer approving a standard withdrawal now;
   * null = an instant one (already approved when made). Gateway errors are stored in last_error and rethrown.
   */
  async function sendPayout(id: string, adminId: string | null): Promise<void> {
    const w = await inTransaction(pool, async (c) => {
      const { rows } = await c.query<WithdrawalRow>(`select ${W_COLS} from withdrawals w where w.id = $1 for update`, [id]);
      const row = rows[0];
      if (!row) throw new AppError(404, ErrorCode.NotFound, 'Saque não encontrado.');
      if (row.method === 'crypto' ? !cryptoWithdrawals : !gateway) throw row.method === 'crypto' ? cryptoDisabled() : disabled();
      // 'approved' without a gateway id = an earlier send failed; sending again is safe (same Idempotency-Key).
      if (!(row.status === 'requested' || (row.status === 'approved' && !row.provider_id))) {
        throw new AppError(409, ErrorCode.Conflict, 'Este saque já foi processado.');
      }
      const sending = await c.query(
        `select 1 from withdrawals where id = $1 and send_started_at > now() - ${SEND_GRACE} and last_error is null`,
        [id],
      );
      if (sending.rowCount) {
        throw new AppError(409, ErrorCode.Conflict, 'O envio deste saque está em andamento. Aguarde alguns minutos e atualize.');
      }
      if (row.status === 'requested') {
        if (!adminId) throw new AppError(409, ErrorCode.Conflict, 'Este saque precisa de aprovação.');
        await c.query(`update withdrawals set status = 'approved', reviewed_by = $2, updated_at = now() where id = $1`, [id, adminId]);
        await audit(c, adminId, 'withdrawal.approve', { withdrawalId: id, userId: row.user_id, amountCents: Number(row.amount_cents) });
      }
      await c.query('update withdrawals set send_started_at = now(), last_error = null where id = $1', [id]);
      return row;
    });

    try {
      const via: GatewayStatusSource = w.method === 'crypto' ? crypto! : gateway!;
      const payout =
        w.method === 'crypto'
          ? await crypto!.createCryptoPayout({
              externalId: w.id,
              address: w.crypto_address!,
              currency: w.crypto_currency!,
              amount: usdtAmount(Number(w.pix_amount_cents)),
              description: `Saque ${w.id.slice(0, 8)}`,
              postbackUrl: deps.cryptoPostbackUrl ?? null,
            })
          : await gateway!.createPayout({
              externalId: w.id,
              amountCents: Number(w.pix_amount_cents),
              pixKey: w.pix_key!,
              pixKeyType: w.pix_key_type!,
              description: `Saque ${w.id.slice(0, 8)}`,
              postbackUrl: deps.postbackUrl,
            });
      await pool.query(
        `update withdrawals set status = 'processing', provider = $4, provider_id = $2, provider_status = $3, last_error = null, updated_at = now()
            where id = $1 and status = 'approved'`,
        [id, payout.providerId, payout.status, via.name],
      );
      await service.applyPayoutState(payout, via.name);
    } catch (err) {
      await pool.query('update withdrawals set last_error = $2, updated_at = now() where id = $1', [
        id,
        err instanceof Error ? err.message.slice(0, 300) : 'erro',
      ]);
      throw err;
    }
  }

  /**
   * Locks a withdrawal that is about to be refused or canceled. Null when missing (or, with userId, someone else's);
   * 409 with `sentMsg` once it has gone to the bank.
   */
  async function lockRefusable(c: pg.PoolClient, id: string, sentMsg: string, userId?: string): Promise<WithdrawalRow | null> {
    const { rows } = await c.query<WithdrawalRow & { in_flight: boolean }>(
      `select ${W_COLS}, (w.send_started_at > now() - ${SEND_GRACE} and w.last_error is null) is true as in_flight
         from withdrawals w where w.id = $1 for update`,
      [id],
    );
    const row = rows[0];
    if (!row || (userId && row.user_id !== userId)) return null;
    // A send that has not reported back yet may still reach the bank: refusing now could pay twice.
    if (row.in_flight && row.status === 'approved' && !row.provider_id) {
      throw new AppError(409, ErrorCode.Conflict, 'O envio deste saque está em andamento. Aguarde alguns minutos e atualize.');
    }
    if (!row.cancelable) throw new AppError(409, ErrorCode.Conflict, sentMsg);
    return row;
  }

  /** A crypto deposit: the gateway gives an address and an amount of USDT worth `usdCents`. */
  async function createCryptoDeposit(userId: string, usdCents: number, couponCode: string | undefined): Promise<DepositView> {
    if (!crypto) throw cryptoDisabled();
    if (usdCents < limits.depositMinUsdCents) {
      throw new AppError(400, ErrorCode.ValidationFailed, `usdCents: o depósito mínimo é ${fmtUsd(limits.depositMinUsdCents)}.`);
    }
    if (usdCents > cryptoMaxUsdCents) {
      throw new AppError(400, ErrorCode.ValidationFailed, `usdCents: o depósito máximo é ${fmtUsd(cryptoMaxUsdCents)}.`);
    }
    const id = await inTransaction(pool, async (c) => {
      const u = await c.query('select 1 from users where id = $1 for update', [userId]);
      if (!u.rowCount) throw new AppError(401, ErrorCode.Unauthorized, 'Sessão inválida ou expirada.');
      const pending = await c.query<{ n: string }>(
        `select count(*) as n from deposits where user_id = $1 and status = 'pending' and created_at > now() - interval '1 hour'`,
        [userId],
      );
      if (Number(pending.rows[0]?.n) >= limits.maxPendingDeposits) {
        throw new AppError(429, ErrorCode.RateLimited, 'Você já tem depósitos aguardando pagamento. Pague um deles ou aguarde expirar.');
      }
      const couponId = couponCode ? await checkCoupon(c, userId, couponCode, usdCents) : null;
      // Dollars in amount_cents at fx_rate 1: credited 1:1 once paid.
      const ins = await c.query<{ id: string }>(
        `insert into deposits (user_id, amount_cents, fx_rate, coupon_id, method, pay_currency) values ($1, $2, 1, $3, 'crypto', $4) returning id`,
        [userId, usdCents, couponId, CRYPTO_ASSET.ticker],
      );
      return ins.rows[0]!.id;
    });
    try {
      const charge = await crypto.createCryptoCharge({
        externalId: id,
        usdCents,
        payCurrency: CRYPTO_ASSET.ticker,
        postbackUrl: deps.cryptoPostbackUrl ?? null,
      });
      await pool.query(
        `update deposits set provider = $2, provider_id = $3, pay_address = $4, pay_amount = $5, expires_at = $6, provider_status = $7,
                updated_at = now() where id = $1`,
        [id, crypto.name, charge.providerId, charge.payAddress, charge.payAmount, charge.expiresAt, charge.status],
      );
    } catch (err) {
      await pool.query(`update deposits set status = 'failed', provider_status = $2, updated_at = now() where id = $1`, [
        id,
        err instanceof Error ? err.message.slice(0, 200) : 'erro',
      ]);
      throw gatewayFailed('gerar o endereço de depósito');
    }
    return toDeposit((await depositById(pool, id))!);
  }

  const withdrawTooBig = () =>
    new AppError(400, ErrorCode.ValidationFailed, `amountCents: o saque máximo é ${fmtUsd(limits.withdrawMaxCents)} por vez.`);

  /** A crypto withdrawal: always reviewed by an admin, sent in USDT 1:1 with the dollars after the fee. */
  async function requestCryptoWithdrawal(userId: string, amountCents: number, rawAddress: string): Promise<WithdrawalView> {
    if (!cryptoWithdrawals) throw cryptoDisabled();
    await deps.requireKyc?.(userId);
    if (amountCents < limits.withdrawMinCents) {
      throw new AppError(400, ErrorCode.ValidationFailed, `amountCents: o saque mínimo é ${fmtUsd(limits.withdrawMinCents)}.`);
    }
    if (amountCents > limits.withdrawMaxCents) throw withdrawTooBig();
    const address = rawAddress.trim();
    if (!isValidTronAddress(address)) {
      throw new AppError(400, ErrorCode.ValidationFailed, 'cryptoAddress: endereço USDT (TRC20) inválido.');
    }
    const fee = withdrawalFeeCents(amountCents, cryptoFeePct);
    const sendCents = amountCents - fee;
    const id = await inTransaction(pool, async (c) => {
      await c.query(`select 1 from accounts where user_id = $1 and kind = 'real' for update`, [userId]);
      await assertNoActiveBonus(c, userId);
      const open = await c.query<{ n: string }>(
        `select count(*) as n from withdrawals where user_id = $1 and status in ('requested', 'approved', 'processing')`,
        [userId],
      );
      if (Number(open.rows[0]?.n) >= limits.maxOpenWithdrawals) {
        throw new AppError(429, ErrorCode.RateLimited, 'Você já tem saques em andamento. Aguarde a conclusão para pedir outro.');
      }
      const ins = await c.query<{ id: string }>(
        `insert into withdrawals (user_id, amount_cents, fee_cents, pix_amount_cents, fx_rate, method, crypto_address, crypto_currency, speed, status)
         values ($1, $2, $3, $4, 1, 'crypto', $5, $6, 'standard', 'requested') returning id`,
        [userId, amountCents, fee, sendCents, address, CRYPTO_ASSET.ticker],
      );
      const wid = ins.rows[0]!.id;
      await moveReal(
        c,
        userId,
        -amountCents,
        'withdrawal',
        fee > 0
          ? `Saque cripto: ${usdtAmount(sendCents)} ${CRYPTO_LABEL} + taxa de saque ${fmtUsd(fee)}`
          : `Saque cripto: ${usdtAmount(sendCents)} ${CRYPTO_LABEL}`,
        { withdrawalId: wid },
      );
      return wid;
    });
    return toWithdrawal((await pool.query<WithdrawalRow>(`select ${W_COLS} from withdrawals w where w.id = $1`, [id])).rows[0]!);
  }

  const service: PaymentService = {
    async info(userId) {
      const { rows } = await pool.query<{ cpf: string | null; kyc_status: KycStatus }>('select cpf, kyc_status from users where id = $1', [
        userId,
      ]);
      const cpf = rows[0]?.cpf ?? null;
      const quote = await deps.fx.quote().catch((err: unknown) => {
        if (err instanceof FxUnavailableError) return null;
        throw err;
      });
      return {
        enabled: gateway !== null,
        kycStatus: rows[0]?.kyc_status ?? 'none',
        cpf: cpf ? maskCpf(cpf) : null,
        depositMinCents: quote ? minDepositBrl(quote.depositRate) : limits.depositMinCents,
        depositMinUsdCents: limits.depositMinUsdCents,
        depositMaxCents: limits.depositMaxCents,
        withdrawMinCents: limits.withdrawMinCents,
        withdrawMaxCents: limits.withdrawMaxCents,
        withdrawFeePct: feePct,
        instantWithdrawFeePct: instantFeePct,
        depositRate: quote?.depositRate ?? null,
        withdrawRate: quote?.withdrawRate ?? null,
        crypto: crypto
          ? {
              symbol: CRYPTO_ASSET.symbol,
              network: CRYPTO_ASSET.network,
              depositMinUsdCents: limits.depositMinUsdCents,
              depositMaxUsdCents: cryptoMaxUsdCents,
              withdrawals: cryptoWithdrawals,
              withdrawFeePct: cryptoFeePct,
            }
          : null,
      };
    },

    async createDeposit(userId, input) {
      if (input.method === 'crypto') return createCryptoDeposit(userId, input.usdCents!, input.couponCode);
      if (!gateway) throw disabled();
      // Deposits need no KYC; only withdrawals do.
      // Typed in dollars (current screens): the Pix is that much in reais at the quote of the moment, rounded up to
      // the centavo so the credit (floored back to dollars at the same rate) is never below what was typed.
      const rate = await currentQuote('deposit');
      const amountCents = input.usdCents !== undefined ? Math.ceil(input.usdCents * rate - 1e-9) : input.amountCents!;
      if (amountCents > limits.depositMaxCents) {
        throw new AppError(
          400,
          ErrorCode.ValidationFailed,
          `amountCents: o depósito máximo é ${fmtUsd(brlToUsdCents(limits.depositMaxCents, rate))} (${fmt(limits.depositMaxCents)} na cotação de agora).`,
        );
      }
      if (amountCents < limits.depositMinCents || brlToUsdCents(amountCents, rate) < limits.depositMinUsdCents) {
        throw new AppError(
          400,
          ErrorCode.ValidationFailed,
          `amountCents: o depósito mínimo é ${fmtUsd(limits.depositMinUsdCents)} (${fmt(minDepositBrl(rate))} na cotação de agora).`,
        );
      }

      const deposit = await inTransaction(pool, async (c) => {
        const u = await c.query<{ name: string; email: string; cpf: string | null }>(
          'select name, email::text as email, cpf from users where id = $1 for update',
          [userId],
        );
        const user = u.rows[0];
        if (!user) throw new AppError(401, ErrorCode.Unauthorized, 'Sessão inválida ou expirada.');
        let cpf = user.cpf;
        if (!cpf) {
          if (!input.cpf || !isValidCpf(input.cpf)) throw new AppError(400, ErrorCode.ValidationFailed, 'cpf: informe um CPF válido.');
          cpf = onlyDigits(input.cpf);
          const taken = await c.query('select 1 from users where cpf = $1 and id <> $2', [cpf, userId]);
          if (taken.rowCount) throw new AppError(409, ErrorCode.Conflict, 'cpf: este CPF já está vinculado a outra conta.');
          await c.query('update users set cpf = $2 where id = $1', [userId, cpf]);
        }
        const pending = await c.query<{ n: string }>(
          `select count(*) as n from deposits where user_id = $1 and status = 'pending' and created_at > now() - interval '1 hour'`,
          [userId],
        );
        if (Number(pending.rows[0]?.n) >= limits.maxPendingDeposits) {
          throw new AppError(429, ErrorCode.RateLimited, 'Você já tem depósitos aguardando pagamento. Pague um deles ou aguarde expirar.');
        }
        // A coupon is checked against the deposit's value in dollars at today's quote.
        const couponId = input.couponCode ? await checkCoupon(c, userId, input.couponCode, brlToUsdCents(amountCents, rate)) : null;
        const ins = await c.query<{ id: string }>(
          'insert into deposits (user_id, amount_cents, fx_rate, coupon_id) values ($1, $2, $3, $4) returning id',
          [userId, amountCents, rate, couponId],
        );
        return { id: ins.rows[0]!.id, payer: { name: user.name, email: user.email, cpf } };
      });

      try {
        const charge = await gateway.createPixCharge({
          externalId: deposit.id,
          amountCents,
          payer: deposit.payer,
          postbackUrl: deps.postbackUrl,
        });
        await pool.query(
          `update deposits set provider = $6, provider_id = $2, pix_code = $3, expires_at = $4, provider_status = $5, updated_at = now() where id = $1`,
          [deposit.id, charge.providerId, charge.pixCode, charge.expiresAt, charge.status, gateway.name],
        );
      } catch (err) {
        await pool.query(`update deposits set status = 'failed', provider_status = $2, updated_at = now() where id = $1`, [
          deposit.id,
          err instanceof Error ? err.message.slice(0, 200) : 'erro',
        ]);
        throw gatewayFailed('gerar o Pix');
      }
      const row = await depositById(pool, deposit.id);
      return toDeposit(row!);
    },

    async getDeposit(userId, id) {
      let row = await depositById(pool, id);
      if (!row || row.user_id !== userId) throw new AppError(404, ErrorCode.NotFound, 'Depósito não encontrado.');
      const g = holder(row.provider);
      if (row.status === 'pending' && row.provider_id && g) {
        try {
          await service.applyChargeState(await g.getCharge(row.provider_id), g.name);
          row = (await depositById(pool, id)) ?? row;
        } catch (err) {
          // The webhook will still arrive; show the last known state.
          if (!(err instanceof GatewayError)) throw err;
        }
      }
      return toDeposit(row);
    },

    async listDeposits(userId) {
      const { rows } = await pool.query<DepositRow>(
        `select ${DEPOSIT_COLS} from deposits where user_id = $1 and provider_id is not null order by created_at desc limit 20`,
        [userId],
      );
      return rows.map(toDeposit);
    },

    async requestWithdrawal(userId, input) {
      if (input.method === 'crypto') return requestCryptoWithdrawal(userId, input.amountCents, input.cryptoAddress ?? '');
      if (!gateway) throw disabled();
      await deps.requireKyc?.(userId);
      if (input.amountCents < limits.withdrawMinCents) {
        throw new AppError(400, ErrorCode.ValidationFailed, `amountCents: o saque mínimo é ${fmtUsd(limits.withdrawMinCents)}.`);
      }
      if (input.amountCents > limits.withdrawMaxCents) throw withdrawTooBig();
      if (!input.pixKeyType || !input.pixKey) throw new AppError(400, ErrorCode.ValidationFailed, 'pixKey: informe a chave Pix.');
      const pixKeyType = input.pixKeyType;
      const speed: WithdrawalSpeed = input.speed ?? 'standard';
      if (speed === 'instant' && instantFeePct === null) {
        throw new AppError(400, ErrorCode.ValidationFailed, 'speed: saque automático indisponível no momento.');
      }
      const rate = await currentQuote('withdraw');
      // The client is debited the full amount; the broker keeps the fee and the Pix carries the rest.
      const fee = withdrawalFeeCents(input.amountCents, speed === 'instant' ? (instantFeePct ?? 0) : feePct);
      const pixCents = usdToBrlCents(input.amountCents - fee, rate);
      const key = normalizePixKey(pixKeyType, input.pixKey);
      if (!key) throw new AppError(400, ErrorCode.ValidationFailed, 'pixKey: chave Pix inválida para o tipo escolhido.');

      const id = await inTransaction(pool, async (c) => {
        // Lock the account first so parallel requests are counted one at a time.
        await c.query(`select 1 from accounts where user_id = $1 and kind = 'real' for update`, [userId]);
        await assertNoActiveBonus(c, userId);
        const open = await c.query<{ n: string }>(
          `select count(*) as n from withdrawals where user_id = $1 and status in ('requested', 'approved', 'processing')`,
          [userId],
        );
        if (Number(open.rows[0]?.n) >= limits.maxOpenWithdrawals) {
          throw new AppError(429, ErrorCode.RateLimited, 'Você já tem saques em andamento. Aguarde a conclusão para pedir outro.');
        }
        const ins = await c.query<{ id: string }>(
          `insert into withdrawals (user_id, amount_cents, fee_cents, pix_amount_cents, fx_rate, pix_key, pix_key_type, speed, status)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
          // Instant: no review, it is approved as it is made.
          [userId, input.amountCents, fee, pixCents, rate, key, pixKeyType, speed, speed === 'instant' ? 'approved' : 'requested'],
        );
        const wid = ins.rows[0]!.id;
        await moveReal(
          c,
          userId,
          -input.amountCents,
          'withdrawal',
          fee > 0
            ? `Saque Pix${speed === 'instant' ? ' automático' : ''} (${pixKeyType}): ${fmt(pixCents)} = ${fmtUsd(input.amountCents - fee)} (US$ 1 = ${fmtRate(rate)}) + taxa de saque ${fmtUsd(fee)}`
            : `Saque Pix (${pixKeyType}): ${fmt(pixCents)} (US$ 1 = ${fmtRate(rate)})`,
          {
            withdrawalId: wid,
          },
        );
        return wid;
      });
      if (speed === 'instant') {
        try {
          await sendPayout(id, null);
        } catch (err) {
          // The request stands (money is held); it shows up for the admin to resend or refuse, with the error.
          if (!(err instanceof GatewayError) && !(err instanceof AppError)) throw err;
        }
      }
      return toWithdrawal((await pool.query<WithdrawalRow>(`select ${W_COLS} from withdrawals w where w.id = $1`, [id])).rows[0]!);
    },

    async listWithdrawals(userId) {
      const { rows } = await pool.query<WithdrawalRow>(
        `select ${W_COLS} from withdrawals w where w.user_id = $1 order by w.created_at desc limit 20`,
        [userId],
      );
      return rows.map(toWithdrawal);
    },

    async cancelWithdrawal(userId, id) {
      await inTransaction(pool, async (c) => {
        const row = await lockRefusable(c, id, 'Este saque já foi enviado ao banco e não pode mais ser cancelado.', userId);
        if (!row) throw new AppError(404, ErrorCode.NotFound, 'Saque não encontrado.');
        await c.query(`update withdrawals set status = 'canceled', note = 'Cancelado por você', updated_at = now() where id = $1`, [id]);
        await moveReal(c, userId, Number(row.amount_cents), 'withdrawal_return', 'Saque cancelado pelo cliente; valor devolvido.', {
          withdrawalId: id,
        });
      });
      return toWithdrawal((await pool.query<WithdrawalRow>(`select ${W_COLS} from withdrawals w where w.id = $1`, [id])).rows[0]!);
    },

    async adminList(q) {
      const cursor = decodeCursor(q.cursor);
      const { rows } = await pool.query<WithdrawalRow & { cursor_at: string }>(
        `select ${W_COLS}, u.email::text as email, u.name, u.cpf, ${isoUs('w.created_at')} as cursor_at
           from withdrawals w join users u on u.id = w.user_id
          where ($1 = 'all' or w.status in ('requested', 'approved', 'processing'))
            and ($2::timestamptz is null or (w.created_at, w.id) < ($2::timestamptz, $3::uuid))
          order by w.created_at desc, w.id desc
          limit $4`,
        [q.status, cursor?.at ?? null, cursor?.id ?? null, q.limit + 1],
      );
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      return {
        items: page.map(toAdminWithdrawal),
        nextCursor: rows.length > q.limit && last ? encodeCursor({ at: last.cursor_at, id: last.id }) : null,
      };
    },

    async approve(adminId, id) {
      try {
        await sendPayout(id, adminId);
      } catch (err) {
        if (err instanceof GatewayError) {
          throw new AppError(502, ErrorCode.Unavailable, `O gateway de pagamento recusou o envio: ${err.message}`);
        }
        throw err;
      }
      return adminWithdrawal(pool, id);
    },

    async reject(adminId, id, note) {
      await inTransaction(pool, async (c) => {
        const row = await lockRefusable(c, id, 'Este saque já foi enviado ao banco e não pode mais ser recusado.');
        if (!row) throw new AppError(404, ErrorCode.NotFound, 'Saque não encontrado.');
        await c.query(`update withdrawals set status = 'rejected', note = $2, reviewed_by = $3, updated_at = now() where id = $1`, [
          id,
          note,
          adminId,
        ]);
        await moveReal(c, row.user_id, Number(row.amount_cents), 'withdrawal_return', `Saque recusado: ${note}`, { withdrawalId: id });
        await audit(c, adminId, 'withdrawal.reject', {
          withdrawalId: id,
          userId: row.user_id,
          amountCents: Number(row.amount_cents),
          note,
        });
      });
      return adminWithdrawal(pool, id);
    },

    async refreshWithdrawal(id) {
      const w = await adminWithdrawal(pool, id);
      const { rows } = await pool.query<{ provider: string | null; provider_id: string | null }>(
        'select provider, provider_id from withdrawals where id = $1',
        [id],
      );
      const providerId = rows[0]?.provider_id;
      const g = holder(rows[0]?.provider ?? null);
      if (g && providerId) {
        try {
          await service.applyPayoutState(await g.getPayout(providerId), g.name);
        } catch (err) {
          if (err instanceof GatewayError) throw new AppError(502, ErrorCode.Unavailable, err.message);
          throw err;
        }
        return adminWithdrawal(pool, id);
      }
      return w;
    },

    async applyChargeState(state, provider = gateway?.name) {
      await inTransaction(pool, async (c) => {
        const { rows } = await c.query<DepositRow>(
          `select ${DEPOSIT_COLS} from deposits
            where (provider = $3 and provider_id = $1) or ($2::text ~ '^[0-9a-f-]{36}$' and id = $2::uuid) for update`,
          [state.providerId, state.externalId ?? '', provider ?? null],
        );
        const d = rows[0];
        if (!d) return;
        await c.query('update deposits set provider_status = $2, updated_at = now() where id = $1', [d.id, state.status]);
        const s = state.status;
        // A charge closed here as expired can still be paid at the bank: that money is the user's.
        if ((d.status === 'pending' || d.status === 'expired') && s === 'paid') {
          // Credit what was actually paid (the gateway keeps underpayments pending until accepted).
          const paid = state.amountCents && state.amountCents > 0 ? state.amountCents : Number(d.amount_cents);
          const rate = Number(d.fx_rate);
          const credit = brlToUsdCents(paid, rate);
          await c.query(`update deposits set status = 'paid', credited_cents = $2, paid_at = now() where id = $1`, [d.id, credit]);
          if (credit > 0) {
            const note =
              d.method === 'crypto'
                ? `Depósito cripto: ${d.pay_amount ?? usdtAmount(credit)} ${CRYPTO_LABEL}`
                : `Depósito Pix: ${fmt(paid)} (US$ 1 = ${fmtRate(rate)})`;
            await moveReal(c, d.user_id, credit, 'deposit', note, { depositId: d.id });
            await rewardDeposit(c, { id: d.id, userId: d.user_id, creditedUsdCents: credit });
            // The coupon picked for this deposit, if any; otherwise a referred friend's welcome bonus.
            const viaCoupon =
              d.coupon_id !== null && (await grantCouponBonus(c, { id: d.id, userId: d.user_id, creditedUsdCents: credit, couponId: d.coupon_id }));
            if (!viaCoupon) await grantWelcomeBonus(c, { id: d.id, userId: d.user_id, creditedUsdCents: credit });
          }
        } else if (d.status === 'pending' && (s === 'canceled' || s === 'cancelled' || s === 'expired')) {
          await c.query(`update deposits set status = 'expired' where id = $1`, [d.id]);
        } else if (d.status === 'pending' && (s === 'failed' || s === 'refused' || s === 'rejected')) {
          await c.query(`update deposits set status = 'failed' where id = $1`, [d.id]);
        } else if (d.status === 'paid' && (s === 'refunded' || s === 'chargedback' || s === 'chargeback')) {
          // Money went back to the payer: the bonus it earned is cancelled, and the deposit leaves the balance as far as there is balance left.
          await forfeitDepositBonus(c, d.id);
          const bal = await c.query<{ b: string }>(
            `select balance_cents as b from accounts where user_id = $1 and kind = 'real' for update`,
            [d.user_id],
          );
          const credited = d.credited_cents !== null ? Number(d.credited_cents) : brlToUsdCents(Number(d.amount_cents), Number(d.fx_rate));
          const take = Math.min(credited, Number(bal.rows[0]?.b ?? 0));
          await c.query(`update deposits set status = 'reversed' where id = $1`, [d.id]);
          await voidDepositReward(c, d.id);
          const short = credited - take;
          if (take > 0) {
            await moveReal(
              c,
              d.user_id,
              -take,
              'deposit_reversal',
              short > 0 ? `Depósito estornado (faltaram ${fmtUsd(short)})` : 'Depósito estornado',
              {
                depositId: d.id,
              },
            );
          }
        }
      });
    },

    async applyPayoutState(state, provider = gateway?.name) {
      await inTransaction(pool, async (c) => {
        const { rows } = await c.query<WithdrawalRow>(
          `select ${W_COLS} from withdrawals w
            where (w.provider = $3 and w.provider_id = $1) or ($2::text ~ '^[0-9a-f-]{36}$' and w.id = $2::uuid) for update`,
          [state.providerId, state.externalId ?? '', provider ?? null],
        );
        const w = rows[0];
        if (!w) return;
        await c.query(
          'update withdrawals set provider_status = $2, provider_id = coalesce(provider_id, $3), updated_at = now() where id = $1',
          [w.id, state.status, state.providerId],
        );
        const s = state.status;
        const inFlight = w.status === 'processing' || w.status === 'approved';
        if (inFlight && s === 'completed') {
          await c.query(`update withdrawals set status = 'completed', completed_at = now() where id = $1`, [w.id]);
        } else if (inFlight && (s === 'failed' || s === 'canceled' || s === 'cancelled' || s === 'rejected')) {
          await c.query(`update withdrawals set status = 'failed' where id = $1`, [w.id]);
          await moveReal(c, w.user_id, Number(w.amount_cents), 'withdrawal_return', 'Saque não concluído pelo banco; valor devolvido.', {
            withdrawalId: w.id,
          });
        } else if ((w.status === 'completed' || inFlight) && s === 'refunded') {
          // The bank returns reais; give back the dollars they correspond to at the withdrawal's rate.
          // Give back the share of the original request (fee included) that the returned reais represent.
          const usd = Number(w.amount_cents);
          const sent = Number(w.pix_amount_cents);
          const back =
            state.refundedAmountCents != null && sent > 0 ? Math.min(Math.round((usd * state.refundedAmountCents) / sent), usd) : usd;
          await c.query(`update withdrawals set status = 'returned' where id = $1`, [w.id]);
          await moveReal(c, w.user_id, back, 'withdrawal_return', 'Saque devolvido pelo banco de destino.', { withdrawalId: w.id });
        }
      });
    },

    async handleWebhook(provider, rawBody, headers) {
      const g = holder(provider);
      if (!g) return false;
      const event = g.parseWebhook(rawBody, headers);
      if (!event) return false;
      if (event.kind === 'charge') await service.applyChargeState(event.state, g.name);
      else if (event.kind === 'payout') await service.applyPayoutState(event.state, g.name);
      else if (event.kind === 'charge-ref') {
        // Only a charge we created is looked up, so a stray id costs no gateway call.
        const known = await pool.query('select 1 from deposits where provider = $1 and provider_id = $2', [g.name, event.providerId]);
        if (known.rowCount) await service.applyChargeState(await g.getCharge(event.providerId), g.name);
      }
      return true;
    },

    async syncOpen() {
      let deposits = 0;
      let withdrawals = 0;
      for (const g of gateways) {
        const ws = await pool.query<{ provider_id: string }>(
          `select provider_id from withdrawals
            where status = 'processing' and provider = $1 and provider_id is not null
            order by updated_at limit 50`,
          [g.name],
        );
        for (const w of ws.rows) {
          let error: string | null = null;
          try {
            await service.applyPayoutState(await g.getPayout(w.provider_id), g.name);
          } catch (err) {
            if (!(err instanceof GatewayError)) throw err;
            error = err.message.slice(0, 300);
          }
          // Touch the row so the next round starts with the others.
          await pool.query(
            'update withdrawals set last_error = coalesce($3, last_error), updated_at = now() where provider = $1 and provider_id = $2',
            [g.name, w.provider_id, error],
          );
        }
        // Recent unpaid charges, least recently checked first; the first half minute is left to the client's polling.
        const ds = await pool.query<{ id: string; provider_id: string; overdue: boolean }>(
          `select id, provider_id, coalesce(expires_at, created_at + interval '1 day') < now() - interval '1 hour' as overdue
             from deposits
            where status = 'pending' and provider = $1 and provider_id is not null
              and created_at < now() - interval '30 seconds' and created_at > now() - interval '7 days'
            order by updated_at limit 50`,
          [g.name],
        );
        for (const d of ds.rows) {
          let overdue = false;
          try {
            const state = await g.getCharge(d.provider_id);
            await service.applyChargeState(state, g.name);
            overdue = d.overdue && state.status === 'pending';
          } catch (err) {
            if (!(err instanceof GatewayError)) throw err;
          }
          // Past its expiry and still unpaid: close it. A late payment is still credited (paid is accepted after expired).
          await pool.query(
            `update deposits set status = case when $2 and status = 'pending' then 'expired' else status end, updated_at = now() where id = $1`,
            [d.id, overdue],
          );
        }
        deposits += ds.rowCount ?? 0;
        withdrawals += ws.rowCount ?? 0;
      }
      return { deposits, withdrawals };
    },
  };
  return service;
}
