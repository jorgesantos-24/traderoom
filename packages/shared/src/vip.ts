import type { AccountKind } from './orders.js';

export type VipTierId = 'regular' | 'gold' | 'platinum' | 'pro' | 'ultra';

export interface VipTier {
  id: VipTierId;
  name: string;
  /** Real balance (USD cents) from which the tier applies. */
  minBalanceCents: number;
  /** Percentage points added to the asset's payout on real-account orders. */
  bonusPct: number;
}

/**
 * VIP levels, lowest first. The level follows the real balance at the moment an order is sent
 * (before the stake leaves it); the demo account never earns a bonus.
 */
export const VIP_TIERS: readonly VipTier[] = [
  { id: 'regular', name: 'Regular', minBalanceCents: 0, bonusPct: 0 },
  { id: 'gold', name: 'Gold', minBalanceCents: 50_000, bonusPct: 1 },
  { id: 'platinum', name: 'Platinum', minBalanceCents: 250_000, bonusPct: 2 },
  { id: 'pro', name: 'Pro', minBalanceCents: 500_000, bonusPct: 3 },
  { id: 'ultra', name: 'Ultra', minBalanceCents: 1_000_000, bonusPct: 4 },
];

/** The highest level whose minimum the balance reaches. */
export function vipTierFor(balanceCents: number): VipTier {
  let tier = VIP_TIERS[0] as VipTier;
  for (const t of VIP_TIERS) if (balanceCents >= t.minBalanceCents) tier = t;
  return tier;
}

/** The level after this one, or null at the top. */
export function nextVipTier(tier: VipTier): VipTier | null {
  return VIP_TIERS[VIP_TIERS.findIndex((t) => t.id === tier.id) + 1] ?? null;
}

/** Payout an order gets: the asset's, plus the VIP bonus on the real account. */
export function vipPayoutPct(assetPayoutPct: number, account: AccountKind, balanceCents: number): number {
  return account === 'real' ? assetPayoutPct + vipTierFor(balanceCents).bonusPct : assetPayoutPct;
}
