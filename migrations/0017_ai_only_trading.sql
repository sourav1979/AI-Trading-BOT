-- Fully automatic trading: trades are opened only by the AI auto-trade path (no manual Execute / Dismiss / forecast
-- tickets), at most 3 auto trades a day and 2 open positions. The kill switch and manual Close stay for emergencies.
UPDATE ai_system_settings SET execution_mode = 'AUTO', auto_trade_enabled = 1 WHERE id = 1;
UPDATE limits SET max_auto_trades_per_day = 3, max_open_positions = 2 WHERE id = 1;

-- AI restructuring of open trades (risk-reducing leg changes). realized_net: per-unit P&L already booked from legs an
-- adjustment closed; adj_charges: charges of those legs; restructured_at fences the VPS exit monitor for 30 s after
-- a change so it re-reads the new legs before it marks or exits the trade.
ALTER TABLE paper_trades ADD COLUMN realized_net REAL NOT NULL DEFAULT 0;
ALTER TABLE paper_trades ADD COLUMN adj_charges REAL NOT NULL DEFAULT 0;
ALTER TABLE paper_trades ADD COLUMN adjustments INTEGER NOT NULL DEFAULT 0;
ALTER TABLE paper_trades ADD COLUMN restructured_at TEXT;
