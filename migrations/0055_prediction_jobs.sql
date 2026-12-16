-- Online prediction cycle, step 1 (docs/ONLINE_PREDICTION_MIGRATION.md). The Worker opens a cycle, queues one inference job per
-- local model, and the laptop claims and answers them. A cycle whose jobs are not answered by its deadline is LAPTOP_OFFLINE
-- and publishes no local-model prediction (the dashboard shows the stale flag). Nothing here changes the live Python cycle yet.
CREATE TABLE IF NOT EXISTS prediction_cycles (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('WAITING_LAPTOP', 'DONE', 'LAPTOP_OFFLINE')),
  detail TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS prediction_jobs (
  id TEXT PRIMARY KEY,
  cycle_id TEXT NOT NULL REFERENCES prediction_cycles(id),
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'CLAIMED', 'DONE', 'EXPIRED')),
  input_json TEXT NOT NULL,
  result_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  done_at TEXT,
  deadline_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_prediction_jobs_status ON prediction_jobs (status, created_at);
CREATE INDEX IF NOT EXISTS idx_prediction_jobs_cycle ON prediction_jobs (cycle_id);
