-- One row per stage of an analysis run (LangGraph workflow trace). Written after the run; read by the monitoring page.
-- WITHOUT ROWID: the primary key (run_id, seq) is the only index, and rows are written in one batch per run.
CREATE TABLE IF NOT EXISTS ai_workflow_spans (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  node TEXT NOT NULL,
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (run_id, seq)
) WITHOUT ROWID;
