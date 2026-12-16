-- Trader Neo tickets are stored with source 'TRADER_NEO', but the original CHECK only allowed 'AI' and 'PREDICTION',
-- so every Trader Neo ticket insert failed (ai_analysis_runs.detail: "CHECK constraint failed: source IN ('AI', 'PREDICTION')").
-- SQLite cannot alter a CHECK constraint, so the table is rebuilt with the same columns and data. Nothing references it.
CREATE TABLE trade_tickets_new (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  run_id TEXT NOT NULL,
  snapshot_id TEXT,
  underlying TEXT NOT NULL DEFAULT 'NIFTY',
  original_json TEXT NOT NULL,
  refined_json TEXT,
  final_json TEXT NOT NULL,
  predictor_id TEXT,
  refiner_id TEXT,
  validation_status TEXT NOT NULL CHECK (validation_status IN ('VALIDATED', 'REJECTED')),
  validation_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'TRADED', 'DISMISSED', 'EXPIRED', 'REJECTED')),
  spot_at_creation REAL,
  direction TEXT,
  outcome_spot REAL,
  direction_correct INTEGER,
  trade_type TEXT NOT NULL DEFAULT 'INTRADAY' CHECK (trade_type IN ('INTRADAY', 'POSITIONAL')),
  source TEXT NOT NULL DEFAULT 'AI' CHECK (source IN ('AI', 'PREDICTION', 'TRADER_NEO')),
  prediction_id TEXT,
  consensus_json TEXT
);
INSERT INTO trade_tickets_new (id, created_at, run_id, snapshot_id, underlying, original_json, refined_json, final_json, predictor_id, refiner_id, validation_status, validation_json, status, spot_at_creation, direction, outcome_spot, direction_correct, trade_type, source, prediction_id, consensus_json)
  SELECT id, created_at, run_id, snapshot_id, underlying, original_json, refined_json, final_json, predictor_id, refiner_id, validation_status, validation_json, status, spot_at_creation, direction, outcome_spot, direction_correct, trade_type, source, prediction_id, consensus_json FROM trade_tickets;
DROP TABLE trade_tickets;
ALTER TABLE trade_tickets_new RENAME TO trade_tickets;
CREATE INDEX idx_tickets_created ON trade_tickets (created_at);
