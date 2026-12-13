-- Up Migration
-- "Análise do ativo" of each VIP M1 entry (the message after the signal): its risk, and the reason, confluences
-- and indicator values behind it, kept to check later whether the risk label holds up.
alter table telegram_signals add column risk text check (risk in ('bom', 'moderado', 'arriscado'));
alter table telegram_signals add column insight jsonb;

-- Down Migration
alter table telegram_signals drop column insight;
alter table telegram_signals drop column risk;
