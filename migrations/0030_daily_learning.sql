-- Daily learning report (page "Daily Learning"): one point-in-time snapshot per IST trading day, saved by the 16:45 EOD job
-- after the day is judged. It holds agent trust, reward multipliers and the local models' live metrics, so the history of
-- those values is real and can be compared day to day. The rest of the report is derived from the existing tables.
-- WITHOUT ROWID: one billed write per trading day (free-plan budget, see 0008).
CREATE TABLE daily_learning (
  date TEXT PRIMARY KEY,                              -- IST trading day (YYYY-MM-DD)
  at TEXT NOT NULL,
  snapshot_json TEXT NOT NULL
) WITHOUT ROWID;
