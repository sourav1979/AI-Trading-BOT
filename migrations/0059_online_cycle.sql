-- Online prediction cycle (docs/ONLINE_PREDICTION_MIGRATION.md, steps 3–5). The Worker opens a cycle every 15 minutes in the session,
-- stores its model inputs once on the cycle (not once per model job), and combines the laptop's answers into one forecast
-- in online_predictions. Shadow only: the live cycle still publishes to model_predictions until the parity check passes.
ALTER TABLE prediction_cycles ADD COLUMN inputs_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE prediction_cycles ADD COLUMN kind TEXT NOT NULL DEFAULT 'SCHEDULED';
ALTER TABLE prediction_cycles ADD COLUMN slot TEXT;
ALTER TABLE prediction_cycles ADD COLUMN spot REAL;
ALTER TABLE prediction_cycles ADD COLUMN freshness_json TEXT;
ALTER TABLE prediction_cycles ADD COLUMN combined_at TEXT;

CREATE TABLE IF NOT EXISTS online_predictions (
  cycle_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  slot TEXT,
  spot REAL,
  outlook TEXT NOT NULL,
  status TEXT NOT NULL,
  primary_horizon INTEGER NOT NULL,
  payload_json TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_online_predictions_created ON online_predictions (created_at);
