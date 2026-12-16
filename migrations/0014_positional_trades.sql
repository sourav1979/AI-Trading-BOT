-- Intraday vs positional (carry-forward) trades.
--  • INTRADAY: squared off at the Limits Panel square-off time (15:15 IST) every day. Live orders: product INTRADAY (MIS).
--  • POSITIONAL: carried overnight; stop-loss, target and trailing stop stay active every session, and the trade is
--    force-closed at the square-off time on its contract's expiry day whether or not SL/target were hit. Any SELL
--    leg must be hedged by a BUY leg (same option type and expiry). Live orders: product CARRYFORWARD (NRML).
ALTER TABLE paper_trades ADD COLUMN trade_type TEXT NOT NULL DEFAULT 'INTRADAY' CHECK (trade_type IN ('INTRADAY', 'POSITIONAL'));
ALTER TABLE paper_trades ADD COLUMN expiry TEXT;                         -- contract expiry (earliest leg) — positional square-off day

-- Tickets: the suggested holding type and where the idea came from. A ticket seeded by the laptop forecast is
-- never auto-executed (the forecast stays advisory; the user presses Execute).
ALTER TABLE trade_tickets ADD COLUMN trade_type TEXT NOT NULL DEFAULT 'INTRADAY' CHECK (trade_type IN ('INTRADAY', 'POSITIONAL'));
ALTER TABLE trade_tickets ADD COLUMN source TEXT NOT NULL DEFAULT 'AI' CHECK (source IN ('AI', 'PREDICTION'));
ALTER TABLE trade_tickets ADD COLUMN prediction_id TEXT;

UPDATE paper_trades SET expiry = json_extract(legs_json, '$[0].expiry') WHERE expiry IS NULL;
