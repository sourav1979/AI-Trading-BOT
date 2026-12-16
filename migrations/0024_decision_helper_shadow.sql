-- Decision helper (TypeSafe Jev) in shadow mode, user decisions 2026-10-13. Nothing here changes execution.

-- Settings → AI: a decision model takes part through its own "Decision helper" switch (no longer the Analysis box).
-- decision_vote_live = its direction vote is counted in the consensus; off (shadow, weight 0) until the user turns it
-- on, which the API allows only after 30 trading days of judged votes.
ALTER TABLE ai_providers ADD COLUMN use_decision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_providers ADD COLUMN decision_vote_live INTEGER NOT NULL DEFAULT 0;
-- Existing Jev connections keep taking part (same rule as isDecisionModel in providers/ai.ts).
UPDATE ai_providers SET use_decision = use_analysis
  WHERE lower(model) GLOB '*jev-[0-9]*' OR lower(model) GLOB '*jev-latest*' OR lower(model) GLOB '*jev-preview*';

-- Shadow scoring next to direction_correct (which still sets the model weights): a move within ±band_pts
-- (0.25 × the expected move for the rest of the session at vote time) counts as NEUTRAL. Unvalidated threshold.
ALTER TABLE ai_model_votes ADD COLUMN band_pts REAL;
ALTER TABLE ai_model_votes ADD COLUMN direction_correct_band INTEGER;

-- A run where every AI model was unavailable stores a prediction-only record (status AI_UNAVAILABLE, no ticket).
ALTER TABLE ai_analysis_runs ADD COLUMN prediction_json TEXT;
