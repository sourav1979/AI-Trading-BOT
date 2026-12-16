-- The trading dashboard sorts closed trades by this expression every refresh.
CREATE INDEX IF NOT EXISTS idx_trades_recent_closed
  ON paper_trades (status, COALESCE(closed_at, opened_at) DESC)
  WHERE status IN ('CLOSED', 'FAILED');

-- Several date-bounded evidence jobs query these high-growth tables; these indexes keep scans in the requested day.
CREATE INDEX IF NOT EXISTS idx_agent_evidence_recent
  ON agent_evidence (run_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_model_votes_at
  ON ai_model_votes (at, status, provider_id, direction_correct);
CREATE INDEX IF NOT EXISTS idx_trades_closed_at
  ON paper_trades (closed_at DESC)
  WHERE status = 'CLOSED';
