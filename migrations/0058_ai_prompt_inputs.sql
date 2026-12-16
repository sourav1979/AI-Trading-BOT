-- Orchestration step 4: the exact refiner request of each run (system text and messages), so a prompt change can be replayed on
-- recorded runs before it is switched on. Written by the AI router for REFINER calls that carry a run ID.
CREATE TABLE IF NOT EXISTS ai_prompt_inputs (
  run_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  at TEXT NOT NULL,
  system_text TEXT NOT NULL,
  messages_json TEXT NOT NULL,
  PRIMARY KEY (run_id, purpose)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_ai_prompt_inputs_at ON ai_prompt_inputs (at);
