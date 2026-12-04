import { describe, expect, it } from 'vitest';
import { nextVipTier, VIP_TIERS, vipPayoutPct, vipTierFor } from '@traderoom/shared';

describe('VIP levels', () => {
  it('picks the highest level the balance reaches', () => {
    expect(vipTierFor(0).id).toBe('regular');
    expect(vipTierFor(49_999).id).toBe('regular');
    expect(vipTierFor(50_000).id).toBe('gold');
    expect(vipTierFor(249_999).id).toBe('gold');
    expect(vipTierFor(250_000).id).toBe('platinum');
    expect(vipTierFor(500_000).id).toBe('pro');
    expect(vipTierFor(1_000_000).id).toBe('ultra');
    expect(vipTierFor(99_000_000).id).toBe('ultra');
  });

  it('levels go up in balance and bonus', () => {
    for (let i = 1; i < VIP_TIERS.length; i++) {
      expect(VIP_TIERS[i]!.minBalanceCents).toBeGreaterThan(VIP_TIERS[i - 1]!.minBalanceCents);
      expect(VIP_TIERS[i]!.bonusPct).toBeGreaterThanOrEqual(VIP_TIERS[i - 1]!.bonusPct);
    }
    expect(nextVipTier(vipTierFor(0))?.id).toBe('gold');
    expect(nextVipTier(vipTierFor(1_000_000))).toBeNull();
  });

  it('adds the bonus on the real account only', () => {
    expect(vipPayoutPct(85, 'real', 1_000_000)).toBe(89);
    expect(vipPayoutPct(85, 'demo', 1_000_000)).toBe(85);
    expect(vipPayoutPct(85, 'real', 10_000)).toBe(85);
    expect(vipPayoutPct(85, 'real', 50_000)).toBe(86);
  });
});
