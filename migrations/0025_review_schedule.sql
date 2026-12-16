CREATE TABLE IF NOT EXISTS trade_review_schedule (
  trade_id TEXT PRIMARY KEY,
  attempted_at TEXT NOT NULL,
  spot REAL,
  vix REAL,
  reason TEXT NOT NULL
);
