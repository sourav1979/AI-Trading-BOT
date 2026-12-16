CREATE TABLE learning_roundtables_next (
  date TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETE', 'FAILED', 'CANCELLED', 'SKIPPED')),
  trigger_source TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  messages_json TEXT NOT NULL DEFAULT '[]',
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 8),
  lease_until TEXT,
  notice TEXT,
  failed_providers_json TEXT NOT NULL DEFAULT '[]',
  role_failures INTEGER NOT NULL DEFAULT 0 CHECK (role_failures BETWEEN 0 AND 2),
  request_budget INTEGER NOT NULL DEFAULT 4 CHECK (request_budget IN (4, 8)),
  deadline_at TEXT
) WITHOUT ROWID;

INSERT INTO learning_roundtables_next (date,created_at,updated_at,status,trigger_source,evidence_json,messages_json,attempts,lease_until,notice,failed_providers_json,role_failures)
SELECT date,created_at,updated_at,status,trigger_source,evidence_json,messages_json,attempts,lease_until,notice,
  CASE WHEN status = 'FAILED' AND EXISTS (SELECT 1 FROM ai_usage_log WHERE run_id = 'roundtable_' || learning_roundtables.date)
    THEN json_array((SELECT provider_id FROM ai_usage_log WHERE run_id = 'roundtable_' || learning_roundtables.date ORDER BY id DESC LIMIT 1)) ELSE '[]' END,
  CASE WHEN status = 'FAILED' AND attempts > json_array_length(messages_json) THEN 1 ELSE 0 END
FROM learning_roundtables;

DROP TABLE learning_roundtables;
ALTER TABLE learning_roundtables_next RENAME TO learning_roundtables;
