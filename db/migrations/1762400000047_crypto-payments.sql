-- Up Migration
-- Crypto deposits and withdrawals (USDT on TRC20) through NOWPayments, beside Pix.
-- A crypto deposit keeps its dollars in amount_cents with fx_rate 1 (no reais involved), and the coin side in
-- pay_*: the address the client sends to and how much of the coin. A crypto withdrawal keeps its wallet in
-- crypto_address/crypto_currency and has no Pix key; pix_amount_cents holds the dollars (= USDT) sent, at fx_rate 1.
alter table deposits drop constraint if exists deposits_provider_check;
alter table deposits add constraint deposits_provider_check check (provider in ('novus', 'eagle', 'nowpayments'));
alter table withdrawals drop constraint if exists withdrawals_provider_check;
alter table withdrawals add constraint withdrawals_provider_check check (provider in ('novus', 'eagle', 'nowpayments'));

alter table deposits add column method text not null default 'pix' check (method in ('pix', 'crypto'));
alter table deposits add column pay_currency text;
alter table deposits add column pay_amount text;
alter table deposits add column pay_address text;

alter table withdrawals add column method text not null default 'pix' check (method in ('pix', 'crypto'));
alter table withdrawals add column crypto_currency text;
alter table withdrawals add column crypto_address text;
alter table withdrawals alter column pix_key drop not null;
alter table withdrawals alter column pix_key_type drop not null;
alter table withdrawals add constraint withdrawals_destination_check check (
  (method = 'pix' and pix_key is not null and pix_key_type is not null)
  or (method = 'crypto' and crypto_address is not null and crypto_currency is not null)
);

-- Down Migration
-- Fails while crypto withdrawals exist (they have no Pix key): their history is kept, not deleted.
alter table withdrawals drop constraint if exists withdrawals_destination_check;
alter table withdrawals alter column pix_key_type set not null;
alter table withdrawals alter column pix_key set not null;
alter table withdrawals drop column if exists crypto_address;
alter table withdrawals drop column if exists crypto_currency;
alter table withdrawals drop column if exists method;
alter table deposits drop column if exists pay_address;
alter table deposits drop column if exists pay_amount;
alter table deposits drop column if exists pay_currency;
alter table deposits drop column if exists method;
alter table withdrawals drop constraint if exists withdrawals_provider_check;
alter table withdrawals add constraint withdrawals_provider_check check (provider in ('novus', 'eagle'));
alter table deposits drop constraint if exists deposits_provider_check;
alter table deposits add constraint deposits_provider_check check (provider in ('novus', 'eagle'));
