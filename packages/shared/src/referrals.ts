/** Share of each paid deposit of a referred friend that goes to whoever invited them. */
export const REFERRAL_PCT = 1;

/** Reward for a deposit, in USD cents (rounded down; nothing below one cent). */
export function referralRewardCents(depositUsdCents: number): number {
  return Math.floor((depositUsdCents * REFERRAL_PCT) / 100);
}

/** Path of the invite link; the web app keeps the code and sends it on signup. */
export const referralPath = (code: string): string => `/convite/${code}`;

export interface ReferredFriendView {
  /** First name and the initial of the last one: "Ana L." */
  name: string;
  joinedAt: string;
  /** Has made at least one paid deposit. */
  deposited: boolean;
  /** Already credited to the referrer from this friend (USD cents). */
  earnedCents: number;
  /** Waiting for the friend's first real-account trade (USD cents). */
  pendingCents: number;
}

export interface ReferralSummary {
  code: string;
  pct: number;
  earnedCents: number;
  pendingCents: number;
  friends: ReferredFriendView[];
}

/** Rollover of the welcome bonus: real-account volume needed before a withdrawal, as a multiple of the bonus. */
export const BONUS_ROLLOVER = 50;

/** Welcome bonus tiers on a referred friend's first deposit (USD cents, from → pct). */
export const WELCOME_BONUS_TIERS = [
  { minCents: 10_000, maxCents: 49_999, pct: 25 },
  { minCents: 50_000, maxCents: 99_999, pct: 50 },
  { minCents: 100_000, maxCents: 100_000_000, pct: 100 },
] as const;

/** Bonus percent for a first deposit of this size; 0 below US$ 100. */
export function welcomeBonusPct(depositUsdCents: number): number {
  const tier = WELCOME_BONUS_TIERS.find((t) => depositUsdCents >= t.minCents && depositUsdCents <= t.maxCents);
  return tier?.pct ?? 0;
}

export type BonusStatus = 'active' | 'completed' | 'transferred' | 'cancelled';

export interface BonusView {
  id: string;
  status: BonusStatus;
  pct: number;
  /** The promo coupon that gave it; null for the referral welcome bonus. */
  couponCode: string | null;
  /** The bonus as given. */
  amountCents: number;
  /** What is in the bonus wallet now (the bonus and its trading results). */
  balanceCents: number;
  rolloverTargetCents: number;
  wageredCents: number;
  createdAt: string;
  completedAt: string | null;
  endedAt: string | null;
}

export interface BonusState {
  /** The open bonus wallet (active or completed, not transferred yet), or null. */
  current: BonusView | null;
  /** Every bonus, newest first. */
  history: BonusView[];
  /** A referred client who has not deposited yet: their first deposit earns the welcome bonus. */
  eligible: boolean;
}

/**
 * With a bonus wallet open, each real-account order takes its stake from both wallets: the real
 * balance pays its share of the total plus this many percentage points (so losses weigh a little
 * more on the real balance), the bonus wallet the rest. The result returns in the same split.
 */
export const BONUS_REAL_TILT_PP = 10;

/** How a stake is split between the real balance and the bonus wallet. Null when both together fall short. */
export function splitStake(stakeCents: number, realCents: number, bonusCents: number): { real: number; bonus: number } | null {
  const real = Math.max(0, realCents);
  const bonus = Math.max(0, bonusCents);
  if (stakeCents > real + bonus) return null;
  if (bonus === 0) return { real: stakeCents, bonus: 0 };
  const realPct = Math.min(100, (real / (real + bonus)) * 100 + BONUS_REAL_TILT_PP);
  // The planned real share, then moved to whichever wallet still has room.
  let realPart = Math.min(real, Math.ceil((stakeCents * realPct) / 100));
  if (stakeCents - realPart > bonus) realPart = stakeCents - bonus;
  return { real: realPart, bonus: stakeCents - realPart };
}
