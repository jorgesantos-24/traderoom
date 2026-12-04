import { describe, expect, it } from 'vitest';
import { BONUS_REAL_TILT_PP, splitStake } from '@traderoom/shared';

describe('splitStake', () => {
  it('without a bonus wallet the whole stake is real', () => {
    expect(splitStake(1000, 5000, 0)).toEqual({ real: 1000, bonus: 0 });
  });

  it('the real balance pays its share of the total plus the tilt', () => {
    expect(BONUS_REAL_TILT_PP).toBe(10);
    // 1000 of 4000 is 25% → 35% from real.
    expect(splitStake(1000, 1000, 3000)).toEqual({ real: 350, bonus: 650 });
    // Equal wallets: 50% → 60%.
    expect(splitStake(1000, 5000, 5000)).toEqual({ real: 600, bonus: 400 });
  });

  it('moves the rest to the wallet that still has room', () => {
    expect(splitStake(1000, 100, 5000)).toEqual({ real: 100, bonus: 900 }); // real runs out
    expect(splitStake(1000, 5000, 100)).toEqual({ real: 1000, bonus: 0 }); // 98% + 10 pts: all real
    expect(splitStake(1000, 950, 100)).toEqual({ real: 950, bonus: 50 }); // real runs out at its share
    expect(splitStake(1000, 0, 5000)).toEqual({ real: 0, bonus: 1000 });
  });

  it('refuses more than both wallets together', () => {
    expect(splitStake(1001, 500, 500)).toBeNull();
    expect(splitStake(1000, 500, 500)).toEqual({ real: 500, bonus: 500 });
  });
});
