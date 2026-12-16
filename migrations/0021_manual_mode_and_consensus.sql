-- Execution mode is the user's choice again (Settings → AI): MANUAL (validated tickets wait on the AI Suggestion page
-- for the user's Execute) or AUTO (fully automatic, AI only). The current setting (AUTO since 0017) is kept.
--
-- Multi-model consensus: every enabled, tested AI model predicts on every run. Each model's own direction view,
-- ticket and status is stored here; the weighted majority (models + engine + local-model forecast) decides the ticket.
-- direction_correct is judged at EOD like tickets and feeds each model's 30-day accuracy weight.
CREATE TABLE ai_model_votes (
  run_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OK', 'FAILED')),
  direction TEXT,                                     -- the model's independent view (BULLISH / BEARISH / NEUTRAL)
  action TEXT,                                        -- its ticket's action (NO_TRADE included)
  confidence REAL,
  weight REAL,                                        -- 0.5 + smoothed 30-day accuracy
  ticket_json TEXT,
  error TEXT,
  tokens INTEGER NOT NULL DEFAULT 0,
  spot REAL,
  direction_correct INTEGER,
  PRIMARY KEY (run_id, provider_id)
) WITHOUT ROWID;

-- The consensus behind a ticket: votes, weights, totals and why the ticket was chosen.
ALTER TABLE trade_tickets ADD COLUMN consensus_json TEXT;
