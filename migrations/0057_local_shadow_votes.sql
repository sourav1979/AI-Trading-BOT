-- Orchestration step 2 (docs/AI_ORCHESTRATION_DESIGN.md): each local model's direction call is recorded as a SHADOW vote. It
-- does not enter the consensus. Same-day calls (horizon 0) are judged at the close; step 6 uses the 30-day accuracy.
CREATE TABLE IF NOT EXISTS local_model_votes (
  prediction_id TEXT NOT NULL,
  model TEXT NOT NULL,
  horizon INTEGER NOT NULL,
  at TEXT NOT NULL,
  spot REAL,
  bullish REAL NOT NULL,
  bearish REAL NOT NULL,
  sideways REAL NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('BULLISH', 'BEARISH', 'SIDEWAYS')),
  judged INTEGER,
  correct INTEGER,
  PRIMARY KEY (prediction_id, model, horizon)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_local_model_votes_at ON local_model_votes (at);
