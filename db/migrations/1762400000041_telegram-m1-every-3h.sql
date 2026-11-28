-- Up Migration
-- "SALA DE SINAIS M1" every ~3 hours: 00, 03, 06, 11, 14, 17, 21 (the old 07/12/18 keys stay for their rows).
alter table telegram_signal_sessions drop constraint telegram_signal_sessions_session_check;
alter table telegram_signal_sessions add constraint telegram_signal_sessions_session_check
  check (session in ('manha', 'tarde', 'noite', 'extra', 'vip_manha', 'vip_tarde', 'vip_noite', 'm1_manha', 'm1_tarde', 'm1_noite', 'm1_madrugada', 'm1_03', 'm1_06', 'm1_11', 'm1_14', 'm1_17', 'm1_21'));
alter table telegram_signals drop constraint telegram_signals_session_check;
alter table telegram_signals add constraint telegram_signals_session_check
  check (session in ('manha', 'tarde', 'noite', 'extra', 'vip_manha', 'vip_tarde', 'vip_noite', 'm1_manha', 'm1_tarde', 'm1_noite', 'm1_madrugada', 'm1_03', 'm1_06', 'm1_11', 'm1_14', 'm1_17', 'm1_21'));

-- Down Migration
alter table telegram_signals drop constraint telegram_signals_session_check;
alter table telegram_signals add constraint telegram_signals_session_check
  check (session in ('manha', 'tarde', 'noite', 'extra', 'vip_manha', 'vip_tarde', 'vip_noite', 'm1_manha', 'm1_tarde', 'm1_noite', 'm1_madrugada'));
alter table telegram_signal_sessions drop constraint telegram_signal_sessions_session_check;
alter table telegram_signal_sessions add constraint telegram_signal_sessions_session_check
  check (session in ('manha', 'tarde', 'noite', 'extra', 'vip_manha', 'vip_tarde', 'vip_noite', 'm1_manha', 'm1_tarde', 'm1_noite', 'm1_madrugada'));
