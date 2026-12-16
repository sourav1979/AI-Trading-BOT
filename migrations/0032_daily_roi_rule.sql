-- Daily ROI rule (user decision 2026-10-16): a trading day whose closed trades returned under 0.5% of the margin they used
-- is a bad day and punishes the system, the local models, the models behind that day's trades and the trade agents.
-- The ledger also accepts NO_TRADE_DAY, which the no-trade-day penalty has always written but no CHECK allowed.
-- Ledger rebuilt for the CHECK change (same pattern as 0019).
CREATE TABLE reward_ledger_n (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  party TEXT NOT NULL,                                -- ai_providers.id, 'SYSTEM' or 'LOCAL'
  role TEXT NOT NULL,                                 -- PREDICTOR, REFINER, BOTH, MODEL, LOCAL, SYSTEM
  trade_id TEXT NOT NULL,                             -- paper_trades.id, 'idle:<date>', 'day_<date>' or 'roi_<date>'
  result TEXT NOT NULL CHECK (result IN ('WIN', 'LOSS', 'SCRATCH', 'IDLE', 'UNDER_MIN_RETURN', 'NO_TRADE_DAY', 'BAD_ROI_DAY')),
  pnl REAL NOT NULL,
  multiplier_before REAL NOT NULL,
  multiplier_after REAL NOT NULL,
  tier_after INTEGER NOT NULL
);
INSERT INTO reward_ledger_n (id, at, party, role, trade_id, result, pnl, multiplier_before, multiplier_after, tier_after)
SELECT id, at, party, role, trade_id, result, pnl, multiplier_before, multiplier_after, tier_after FROM reward_ledger;
DROP TABLE reward_ledger;
ALTER TABLE reward_ledger_n RENAME TO reward_ledger;
CREATE INDEX idx_reward_ledger_party ON reward_ledger (party, at);
