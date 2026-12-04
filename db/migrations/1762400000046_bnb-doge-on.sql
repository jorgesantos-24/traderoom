-- Up Migration
-- BNB and DOGE back on (turned on in production on 2026-12-04, after a 30-minute live check: their kline_1s
-- heartbeat kept both fresh, no gap over 2 s). Decimals on Binance's tick size, which price overrides use as
-- their grid: DOGE 0.00001 and XRP 0.0001 (with 2 decimals one step was several percent, past the 0.1% band).
-- Production already has these values, so there this changes nothing.
update assets set enabled = true where symbol in ('BNBUSDT', 'DOGEUSDT');
update assets set price_decimals = 5 where symbol = 'DOGEUSDT';
update assets set price_decimals = 4 where symbol = 'XRPUSDT';

-- Down Migration
update assets set price_decimals = 2 where symbol in ('DOGEUSDT', 'XRPUSDT');
update assets set enabled = false where symbol in ('BNBUSDT', 'DOGEUSDT');
