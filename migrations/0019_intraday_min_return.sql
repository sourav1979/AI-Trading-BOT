-- Intraday reward threshold lowered from 1% to 0.5% of the trade's margin; the ledger label becomes the
-- threshold-neutral UNDER_MIN_RETURN (existing UNDER_1PCT rows are renamed). Ledger rebuilt for the CHECK change.
CREATE TABLE reward_ledger_n (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  party TEXT NOT NULL,                                -- ai_providers.id or 'SYSTEM'
  role TEXT NOT NULL,                                 -- PREDICTOR, REFINER, BOTH, SYSTEM
  trade_id TEXT NOT NULL,                             -- paper_trades.id, or 'idle:<date>' for an idle-day penalty
  result TEXT NOT NULL CHECK (result IN ('WIN', 'LOSS', 'SCRATCH', 'IDLE', 'UNDER_MIN_RETURN')),
  pnl REAL NOT NULL,
  multiplier_before REAL NOT NULL,
  multiplier_after REAL NOT NULL,
  tier_after INTEGER NOT NULL
);
INSERT INTO reward_ledger_n (id, at, party, role, trade_id, result, pnl, multiplier_before, multiplier_after, tier_after)
SELECT id, at, party, role, trade_id, CASE WHEN result = 'UNDER_1PCT' THEN 'UNDER_MIN_RETURN' ELSE result END, pnl, multiplier_before, multiplier_after, tier_after FROM reward_ledger;
DROP TABLE reward_ledger;
ALTER TABLE reward_ledger_n RENAME TO reward_ledger;
CREATE INDEX idx_reward_ledger_party ON reward_ledger (party, at);
