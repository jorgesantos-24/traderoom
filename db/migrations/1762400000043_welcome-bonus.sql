-- Up Migration
-- Welcome bonus of a referred friend, kept in a bonus wallet apart from the real balance:
-- 25% (US$ 100-499.99), 50% (US$ 500-999.99) or 100% (US$ 1,000+) of the first deposit.
-- Real-account orders use the real balance first and the bonus wallet for the rest; their result
-- goes back to each wallet in the same proportion. While the bonus is active, withdrawals are held
-- until the real-account volume (stakes of won/lost orders) reaches the rollover target; then the
-- bonus is completed and the client can transfer the bonus wallet to the real balance. Cancelling
-- (any time while active) empties the bonus wallet and cannot be undone.
create table bonuses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id),
  deposit_id uuid not null unique references deposits(id),
  pct int not null check (pct > 0),
  amount_cents bigint not null check (amount_cents > 0),
  -- The bonus wallet: what is left of the bonus and its trading results.
  balance_cents bigint not null check (balance_cents >= 0),
  rollover_target_cents bigint not null check (rollover_target_cents > 0),
  wagered_cents bigint not null default 0,
  -- active → completed (rollover met) → transferred; active → cancelled (by the client or a reversed deposit)
  status text not null default 'active' check (status in ('active', 'completed', 'transferred', 'cancelled')),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  ended_at timestamptz
);
-- One open bonus wallet per client (the welcome bonus is only ever given once anyway).
create unique index bonuses_one_open on bonuses (user_id) where status in ('active', 'completed');

-- The part of an order's stake that came from the bonus wallet.
alter table orders add column bonus_stake_cents bigint not null default 0 check (bonus_stake_cents >= 0);

alter table ledger drop constraint ledger_kind_check;
alter table ledger add constraint ledger_kind_check check (kind in (
  'credit', 'debit', 'stake', 'payout', 'refund', 'adjust',
  'deposit', 'deposit_reversal', 'withdrawal', 'withdrawal_return', 'referral', 'bonus_transfer'
));

-- Down Migration
delete from ledger where kind = 'bonus_transfer';
alter table ledger drop constraint ledger_kind_check;
alter table ledger add constraint ledger_kind_check check (kind in (
  'credit', 'debit', 'stake', 'payout', 'refund', 'adjust',
  'deposit', 'deposit_reversal', 'withdrawal', 'withdrawal_return', 'referral'
));
alter table orders drop column if exists bonus_stake_cents;
drop table if exists bonuses;
