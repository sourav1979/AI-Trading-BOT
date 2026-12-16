-- AI suggestions for the Limits Panel (advisory only): each suggestion is one field with its current value, the suggested
-- value and the reason. Nothing changes until the user applies it.
CREATE TABLE limit_suggestions (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  trigger TEXT NOT NULL,                                   -- RUN (after an analysis run) or TRADE_CLOSED (after a trade result)
  field TEXT NOT NULL,
  current_value REAL NOT NULL,                             -- the limit value when the suggestion was made (checked on apply)
  suggested_value REAL NOT NULL,
  reason TEXT NOT NULL,
  evidence_json TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPLIED', 'DISMISSED', 'SUPERSEDED')),
  decided_at TEXT
);
CREATE INDEX idx_limit_suggestions_status ON limit_suggestions (status, field);
