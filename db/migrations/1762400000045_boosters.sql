-- Up Migration
-- Boosters: the client buys (or, for the welcome one, gets free) a higher payout for a few
-- minutes. kind 'add' adds pct points to the payout of each order; kind 'fixed' sets the payout
-- to pct on any asset (never below what the order would get anyway). One active at a time, real
-- account only, paid from the real balance.
create table boosters (
  id serial primary key,
  name text not null check (length(name) between 2 and 40),
  kind text not null check (kind in ('add', 'fixed')),
  pct int not null check (pct between 1 and 100),
  price_cents bigint not null default 0 check (price_cents >= 0),
  duration_min int not null check (duration_min between 1 and 1440),
  -- Each client gets it once (the free welcome booster).
  once_per_user boolean not null default false,
  -- Shown with the "POPULAR" tag.
  featured boolean not null default false,
  active boolean not null default true,
  sort int not null default 0,
  created_at timestamptz not null default now()
);

-- Each booster a client bought, with its terms as they were then.
create table user_boosters (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id),
  booster_id int not null references boosters(id),
  name text not null,
  kind text not null check (kind in ('add', 'fixed')),
  pct int not null,
  price_cents bigint not null,
  starts_at timestamptz not null default now(),
  ends_at timestamptz not null
);
create index user_boosters_user_idx on user_boosters (user_id, ends_at desc);

-- The booster that raised an order's payout.
alter table orders add column user_booster_id uuid references user_boosters(id);

alter table ledger drop constraint ledger_kind_check;
alter table ledger add constraint ledger_kind_check check (kind in (
  'credit', 'debit', 'stake', 'payout', 'refund', 'adjust',
  'deposit', 'deposit_reversal', 'withdrawal', 'withdrawal_return', 'referral', 'bonus_transfer', 'booster'
));

insert into boosters (name, kind, pct, price_cents, duration_min, once_per_user, featured, sort) values
  ('Boas-vindas', 'fixed', 90, 0, 60, true, false, 1),
  ('Bronze', 'add', 4, 500, 5, false, false, 2),
  ('Gold', 'add', 15, 1500, 10, false, true, 3),
  ('Silver', 'add', 7, 2500, 20, false, false, 4);

-- Down Migration
delete from ledger where kind = 'booster';
alter table ledger drop constraint ledger_kind_check;
alter table ledger add constraint ledger_kind_check check (kind in (
  'credit', 'debit', 'stake', 'payout', 'refund', 'adjust',
  'deposit', 'deposit_reversal', 'withdrawal', 'withdrawal_return', 'referral', 'bonus_transfer'
));
alter table orders drop column if exists user_booster_id;
drop table if exists user_boosters;
drop table if exists boosters;
