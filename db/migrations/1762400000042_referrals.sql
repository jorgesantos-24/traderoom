-- Up Migration
-- "Indique e ganhe": every user has an invite code; a friend who signs up through it is linked to
-- whoever invited them, and 1% of each of the friend's paid deposits goes to that person's real
-- balance once the friend has made a real-account trade.

-- Short, unambiguous code (no 0/O/1/I) for the invite link /convite/<code>.
create function new_referral_code() returns text language sql volatile as $$
  select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 32)::int, 1), '')
    from generate_series(1, 8)
$$;

alter table users add column referral_code text unique default new_referral_code();
update users set referral_code = new_referral_code() where referral_code is null;
alter table users alter column referral_code set not null;
alter table users add column referred_by uuid references users(id) on delete set null;
-- IP the account was created from: a friend signing up from the inviter's own IP is not linked.
alter table users add column signup_ip inet;
create index users_referred_by_idx on users (referred_by) where referred_by is not null;

alter table ledger drop constraint ledger_kind_check;
alter table ledger add constraint ledger_kind_check check (kind in (
  'credit', 'debit', 'stake', 'payout', 'refund', 'adjust',
  'deposit', 'deposit_reversal', 'withdrawal', 'withdrawal_return', 'referral'
));

-- One reward per paid deposit of a referred friend (USD cents).
-- pending → paid (credited to the referrer) | void (the deposit was reversed before it was paid).
create table referral_rewards (
  id uuid primary key default gen_random_uuid(),
  referrer_id uuid not null references users(id),
  referred_id uuid not null references users(id),
  deposit_id uuid not null unique references deposits(id),
  amount_cents bigint not null check (amount_cents > 0),
  status text not null default 'pending' check (status in ('pending', 'paid', 'void')),
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
create index referral_rewards_referrer_idx on referral_rewards (referrer_id, created_at desc);
create index referral_rewards_pending_idx on referral_rewards (referred_id) where status = 'pending';

-- Down Migration
drop table if exists referral_rewards;
delete from ledger where kind = 'referral';
alter table ledger drop constraint ledger_kind_check;
alter table ledger add constraint ledger_kind_check check (kind in (
  'credit', 'debit', 'stake', 'payout', 'refund', 'adjust',
  'deposit', 'deposit_reversal', 'withdrawal', 'withdrawal_return'
));
drop index if exists users_referred_by_idx;
alter table users drop column if exists signup_ip;
alter table users drop column if exists referred_by;
alter table users drop column if exists referral_code;
drop function if exists new_referral_code();
