-- Intraday scoring: a closed INTRADAY trade earns a reward only when its P&L is more than 1% of the margin it used;
-- anything at or below 1% (a small profit included) is scored as a punishment and recorded as UNDER_1PCT.
-- SQLite cannot change a CHECK constraint in place, so the ledger is rebuilt.
CREATE TABLE reward_ledger_n (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  party TEXT NOT NULL,                                -- ai_providers.id or 'SYSTEM'
  role TEXT NOT NULL,                                 -- PREDICTOR, REFINER, BOTH, SYSTEM
  trade_id TEXT NOT NULL,                             -- paper_trades.id, or 'idle:<date>' for an idle-day penalty
  result TEXT NOT NULL CHECK (result IN ('WIN', 'LOSS', 'SCRATCH', 'IDLE', 'UNDER_1PCT')),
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
