-- Up Migration
-- Deposit bonus coupons: the client picks one (in the welcome popup or by typing its code) when
-- making a Pix deposit; once the deposit is paid, pct% of it (up to max_bonus_cents) goes to the
-- bonus wallet, withdrawable after real-account volume of rollover_multiplier times the bonus.
create table bonus_coupons (
  id serial primary key,
  code text not null unique check (code ~ '^[A-Z0-9]{3,32}$'),
  pct int not null check (pct > 0 and pct <= 1000),
  min_deposit_cents bigint not null default 0 check (min_deposit_cents >= 0),
  max_bonus_cents bigint not null check (max_bonus_cents > 0),
  rollover_multiplier int not null check (rollover_multiplier > 0),
  valid_until timestamptz,
  -- Total redemptions allowed (null = no limit); each client uses a coupon once.
  max_uses int check (max_uses is null or max_uses > 0),
  first_deposit_only boolean not null default false,
  active boolean not null default true,
  -- Shown with the "MAIS POPULAR" tag in the popup.
  featured boolean not null default false,
  sort int not null default 0,
  created_at timestamptz not null default now()
);

-- The coupon picked for a deposit (applied when it is paid) and the one a bonus came from.
alter table deposits add column coupon_id int references bonus_coupons(id);
alter table bonuses add column coupon_id int references bonus_coupons(id);
create index bonuses_coupon_idx on bonuses (coupon_id) where coupon_id is not null;

insert into bonus_coupons (code, pct, min_deposit_cents, max_bonus_cents, rollover_multiplier, featured, sort) values
  ('BONUS100', 100, 2000, 20000, 60, false, 1),
  ('BONUS200', 200, 10000, 100000, 80, false, 2),
  ('BONUS300', 300, 30000, 300000, 100, false, 3),
  ('BONUS500', 500, 100000, 1000000, 120, true, 4);

-- Down Migration
drop index if exists bonuses_coupon_idx;
alter table bonuses drop column if exists coupon_id;
alter table deposits drop column if exists coupon_id;
drop table if exists bonus_coupons;
