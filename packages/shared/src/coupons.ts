import { z } from 'zod';

/** A deposit bonus coupon as the client sees it (popup and deposit dialog). */
export interface CouponView {
  code: string;
  pct: number;
  minDepositCents: number;
  maxBonusCents: number;
  rolloverMultiplier: number;
  validUntil: string | null;
  firstDepositOnly: boolean;
  featured: boolean;
  /** This client already used it (each client uses a coupon once). */
  used: boolean;
}

export interface CouponsResponse {
  coupons: CouponView[];
  /** The client has an open bonus wallet: no coupon can be used until it ends. */
  hasOpenBonus: boolean;
}

/** Bonus a coupon gives on a deposit of `depositUsdCents` (0 below its minimum). */
export function couponBonusCents(c: Pick<CouponView, 'pct' | 'minDepositCents' | 'maxBonusCents'>, depositUsdCents: number): number {
  if (depositUsdCents < c.minDepositCents) return 0;
  return Math.min(Math.floor((depositUsdCents * c.pct) / 100), c.maxBonusCents);
}

/** Admin view: the coupon with its settings and how often it was used. */
export interface AdminCouponView extends Omit<CouponView, 'used'> {
  id: number;
  maxUses: number | null;
  uses: number;
  active: boolean;
  sort: number;
  createdAt: string;
}

const money = (what: string) => z.number().int(`${what}: valor inválido.`).min(0, `${what}: valor inválido.`);

export const AdminCouponInput = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{3,32}$/, 'code: use de 3 a 32 letras ou números, sem espaços.'),
  pct: z.number().int().min(1, 'pct: mínimo 1%.').max(1000, 'pct: máximo 1000%.'),
  minDepositCents: money('minDepositCents'),
  maxBonusCents: money('maxBonusCents').min(1, 'maxBonusCents: informe o bônus máximo.'),
  rolloverMultiplier: z.number().int().min(1, 'rolloverMultiplier: mínimo 1x.').max(1000, 'rolloverMultiplier: máximo 1000x.'),
  validUntil: z.iso.datetime({ offset: true }).nullable().default(null),
  maxUses: z.number().int().min(1).nullable().default(null),
  firstDepositOnly: z.boolean().default(false),
  active: z.boolean().default(true),
  featured: z.boolean().default(false),
  sort: z.number().int().default(0),
});
export type AdminCouponInput = z.infer<typeof AdminCouponInput>;
