CREATE TABLE learning_roundtables (
  date TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETE', 'FAILED', 'CANCELLED', 'SKIPPED')),
  trigger_source TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  messages_json TEXT NOT NULL DEFAULT '[]',
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4),
  lease_until TEXT,
  notice TEXT
) WITHOUT ROWID;
