import { z } from 'zod';

/** 'add': pct points on top of the payout; 'fixed': the payout becomes pct on any asset. */
export type BoosterKind = 'add' | 'fixed';

/** A booster on sale, as the client sees it. */
export interface BoosterView {
  id: number;
  name: string;
  kind: BoosterKind;
  pct: number;
  priceCents: number;
  durationMin: number;
  /** Each client gets it once (the free welcome booster). */
  oncePerUser: boolean;
  featured: boolean;
  /** A once-per-client booster this client already had. */
  used: boolean;
}

/** The booster running for the client now. */
export interface ActiveBoosterView {
  name: string;
  kind: BoosterKind;
  pct: number;
  startsAt: string;
  endsAt: string;
}

export interface BoostersResponse {
  boosters: BoosterView[];
  active: ActiveBoosterView | null;
}

/**
 * Payout of a real-account order while a booster runs: 'add' raises `basePct` (asset + VIP) by its
 * points; 'fixed' sets it to its pct, never below `basePct`.
 */
export function boostedPayoutPct(basePct: number, booster: Pick<ActiveBoosterView, 'kind' | 'pct'> | null): number {
  if (!booster) return basePct;
  return booster.kind === 'add' ? basePct + booster.pct : Math.max(basePct, booster.pct);
}

/** Admin view: the booster with its settings and how often it was bought. */
export interface AdminBoosterView extends Omit<BoosterView, 'used'> {
  active: boolean;
  sort: number;
  sold: number;
  createdAt: string;
}

export const AdminBoosterInput = z.object({
  name: z.string().trim().min(2, 'name: de 2 a 40 letras.').max(40, 'name: de 2 a 40 letras.'),
  kind: z.enum(['add', 'fixed'], 'kind: tipo inválido.'),
  pct: z.number().int().min(1, 'pct: de 1% a 100%.').max(100, 'pct: de 1% a 100%.'),
  priceCents: z.number().int('priceCents: valor inválido.').min(0, 'priceCents: valor inválido.'),
  durationMin: z.number().int().min(1, 'durationMin: de 1 a 1440 minutos.').max(1440, 'durationMin: de 1 a 1440 minutos.'),
  oncePerUser: z.boolean().default(false),
  featured: z.boolean().default(false),
  active: z.boolean().default(true),
  sort: z.number().int().default(0),
});
export type AdminBoosterInput = z.infer<typeof AdminBoosterInput>;
