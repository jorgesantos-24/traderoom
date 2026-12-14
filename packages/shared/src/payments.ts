import { z } from 'zod';
import type { KycStatus } from './kyc.js';
import { PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT } from './orders.js';

export type DepositStatus = 'pending' | 'paid' | 'expired' | 'failed' | 'reversed';
export type WithdrawalStatus = 'requested' | 'approved' | 'processing' | 'completed' | 'rejected' | 'failed' | 'returned' | 'canceled';
/** standard: lower fee, reviewed by an admin, up to 3 business days. instant: higher fee, sent right away. */
export const WITHDRAWAL_SPEEDS = ['standard', 'instant'] as const;
export type WithdrawalSpeed = (typeof WITHDRAWAL_SPEEDS)[number];
export const PIX_KEY_TYPES = ['CPF', 'CNPJ', 'EMAIL', 'PHONE', 'RANDOM'] as const;
export type PixKeyType = (typeof PIX_KEY_TYPES)[number];
/** pix: reais through the Pix gateway. crypto: USDT (TRC20) through NOWPayments. */
export const PAYMENT_METHODS = ['pix', 'crypto'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
/** The coin taken and paid out in crypto: USDT on the Tron network, worth US$ 1. */
export const CRYPTO_ASSET = { ticker: 'usdttrc20', symbol: 'USDT', network: 'TRC20' } as const;

/** A Tron (TRC20) address: base58, starts with T, 34 characters. */
export function isValidTronAddress(input: string): boolean {
  return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(input.trim());
}

/** Digits only. */
export const onlyDigits = (s: string): string => s.replace(/\D/g, '');

/** Brazilian CPF check digits. */
export function isValidCpf(input: string): boolean {
  const cpf = onlyDigits(input);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const digit = (len: number) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(cpf[i]) * (len + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return digit(9) === Number(cpf[9]) && digit(10) === Number(cpf[10]);
}

export function isValidCnpj(input: string): boolean {
  const c = onlyDigits(input);
  if (c.length !== 14 || /^(\d)\1{13}$/.test(c)) return false;
  const digit = (len: number) => {
    const w = len === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const sum = w.reduce((s, wi, i) => s + wi * Number(c[i]), 0);
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return digit(12) === Number(c[12]) && digit(13) === Number(c[13]);
}

/** Normalizes a Pix key as the gateway expects it, or returns null when it is not valid for its type. */
export function normalizePixKey(type: PixKeyType, key: string): string | null {
  const k = key.trim();
  switch (type) {
    case 'CPF':
      return isValidCpf(k) ? onlyDigits(k) : null;
    case 'CNPJ':
      return isValidCnpj(k) ? onlyDigits(k) : null;
    case 'EMAIL':
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(k) && k.length <= 77 ? k.toLowerCase() : null;
    case 'PHONE': {
      // Brazilian mobile/landline: DDD + 8 or 9 digits, sent as +55...
      const d = onlyDigits(k).replace(/^55(?=\d{10,11}$)/, '');
      return /^\d{10,11}$/.test(d) ? `+55${d}` : null;
    }
    case 'RANDOM':
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(k) ? k.toLowerCase() : null;
  }
}

/**
 * Broker fee kept on a withdrawal, in USD cents: `pct` percent of what the client asks for, rounded to the cent.
 * The client is debited the full amount; the Pix carries the rest.
 */
export function withdrawalFeeCents(amountCents: number, pct: number): number {
  if (pct <= 0) return 0;
  return Math.min(amountCents, Math.round((amountCents * Math.round(pct * 100)) / 10_000));
}

const cents = (what: string) =>
  z.number(`Informe o valor ${what}.`).int('O valor deve ser em centavos inteiros.').positive('O valor deve ser positivo.');

export const CreateDepositInput = z
  .object({
    /**
     * Dollars (USD cents) the client wants in the balance. The server turns them into the Pix charge in reais at
     * the quote of the moment (rounded up to the centavo, so at least this much is credited).
     */
    usdCents: cents('do depósito').optional(),
    /** Reais (BRL cents) the Pix charge is for. Older screens still send this; new ones send usdCents. */
    amountCents: cents('do depósito').optional(),
    /** Needed only while the user has no CPF on file. */
    cpf: z.string().trim().max(20).optional(),
    /** Bonus coupon for this deposit, applied when it is paid. */
    couponCode: z.string().trim().toUpperCase().max(32).optional(),
    /** Pix (default) or crypto; a crypto deposit is typed in dollars (usdCents). */
    method: z.enum(PAYMENT_METHODS, 'Forma de depósito inválida.').default('pix'),
  })
  .refine((v) => (v.usdCents === undefined) !== (v.amountCents === undefined), {
    message: 'Informe o valor do depósito.',
    path: ['usdCents'],
  })
  .refine((v) => v.method !== 'crypto' || v.usdCents !== undefined, {
    message: 'Informe o valor do depósito em dólares.',
    path: ['usdCents'],
  });
/** method may be left out (pix). */
export type CreateDepositInput = z.input<typeof CreateDepositInput>;

export const CreateWithdrawalInput = z
  .object({
    /** Dollars (USD cents) taken from the balance; the Pix is sent in reais, crypto in USDT (1:1). */
    amountCents: cents('do saque'),
    method: z.enum(PAYMENT_METHODS, 'Forma de saque inválida.').default('pix'),
    pixKeyType: z.enum(PIX_KEY_TYPES, 'Tipo de chave Pix inválido.').optional(),
    speed: z.enum(WITHDRAWAL_SPEEDS, 'Tipo de saque inválido.').default('standard'),
    pixKey: z.string('Informe a chave Pix.').trim().min(1, 'Informe a chave Pix.').max(100, 'Chave Pix muito longa.').optional(),
    /** Crypto: the client's USDT (TRC20) wallet. */
    cryptoAddress: z.string().trim().max(100, 'Endereço muito longo.').optional(),
  })
  .refine((v) => v.method !== 'pix' || (v.pixKeyType !== undefined && v.pixKey !== undefined), {
    message: 'Informe a chave Pix.',
    path: ['pixKey'],
  })
  .refine((v) => v.method !== 'crypto' || (v.cryptoAddress !== undefined && isValidTronAddress(v.cryptoAddress)), {
    message: 'Informe um endereço USDT (TRC20) válido: começa com T e tem 34 caracteres.',
    path: ['cryptoAddress'],
  });
/** speed and method may be left out (standard, pix). */
export type CreateWithdrawalInput = z.input<typeof CreateWithdrawalInput>;

export const PaymentIdParams = z.object({ id: z.uuid('Identificador inválido.') });

export const AdminWithdrawalsQuery = z.object({
  status: z.enum(['open', 'all'], 'Filtro inválido.').default('open'),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_MAX_LIMIT).default(PAGE_DEFAULT_LIMIT),
});
export type AdminWithdrawalsQuery = z.infer<typeof AdminWithdrawalsQuery>;

export const AdminRejectInput = z.object({
  note: z.string('Informe o motivo.').trim().min(3, 'Descreva o motivo (mínimo 3 caracteres).').max(200, 'Motivo muito longo.'),
});

/** What the deposit/withdraw screens need before the user types anything. */
export interface PaymentsInfo {
  enabled: boolean;
  /** Deposits and withdrawals need 'approved'. */
  kycStatus: KycStatus;
  /** Masked (***.456.789-**), or null when the user still has to give one. */
  cpf: string | null;
  /** BRL cents: the minimum below, at the current quote (rounded up). */
  depositMinCents: number;
  /** USD cents: the smallest deposit, measured in what reaches the balance. */
  depositMinUsdCents: number;
  /** BRL cents. */
  depositMaxCents: number;
  /** USD cents. */
  withdrawMinCents: number;
  /** USD cents: the most one withdrawal may take. */
  withdrawMaxCents: number;
  /** Broker fee on a standard withdrawal (admin review, up to 3 business days), in percent of the amount asked. */
  withdrawFeePct: number;
  /** Broker fee on an instant withdrawal (sent right away); null when instant withdrawals are off. */
  instantWithdrawFeePct: number | null;
  /** BRL per US$ 1 for deposits right now; null when no quote is available (deposits are then paused). */
  depositRate: number | null;
  /** BRL per US$ 1 for withdrawals right now; null when no quote is available. */
  withdrawRate: number | null;
  /** Crypto deposits and withdrawals (USDT TRC20); null when off. */
  crypto: CryptoInfo | null;
}

export interface CryptoInfo {
  symbol: string;
  network: string;
  /** USD cents. */
  depositMinUsdCents: number;
  /** USD cents. */
  depositMaxUsdCents: number;
  /** Crypto withdrawals are on (the gateway login is set). */
  withdrawals: boolean;
  /** Broker fee on a crypto withdrawal (admin review), in percent. */
  withdrawFeePct: number;
}

export interface DepositView {
  id: string;
  method: PaymentMethod;
  /** BRL cents charged by Pix. */
  amountCents: number;
  /** USD cents: what was credited, or what will be credited once paid. */
  usdCents: number;
  /** BRL per US$ 1 used for this deposit. */
  fxRate: number;
  status: DepositStatus;
  /** Pix "copia e cola"; turn it into the QR image on the client. */
  pixCode: string | null;
  /** Crypto: where to send and how much, while unpaid. */
  crypto: { address: string; amount: string; symbol: string; network: string } | null;
  expiresAt: string | null;
  createdAt: string;
  paidAt: string | null;
}

export interface WithdrawalView {
  id: string;
  /** USD cents taken from the balance (what the client asked for, fee included). */
  amountCents: number;
  /** USD cents kept by the broker; the Pix carries amountCents - feeCents. */
  feeCents: number;
  /** BRL cents sent by Pix; for crypto, USD cents (= USDT) sent. */
  pixAmountCents: number;
  /** BRL per US$ 1 used for this withdrawal. */
  fxRate: number;
  speed: WithdrawalSpeed;
  method: PaymentMethod;
  /** Pix only. */
  pixKeyType: PixKeyType | null;
  pixKey: string | null;
  /** Crypto only: the client's wallet. */
  cryptoAddress: string | null;
  /** Crypto only, e.g. "USDT (TRC20)". */
  cryptoAsset: string | null;
  status: WithdrawalStatus;
  /** The client may still cancel it (not sent to the bank yet); the amount goes back to the balance. */
  cancelable: boolean;
  note: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface AdminWithdrawalView extends WithdrawalView {
  userId: string;
  userEmail: string;
  userName: string;
  userCpf: string | null;
  lastError: string | null;
  providerStatus: string | null;
}
