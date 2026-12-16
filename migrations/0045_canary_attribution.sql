-- Exact canary attribution: each planted canary's test row carries the canary's own ID, so an outcome is recorded against
-- that canary and never against another canary of the same agent and type (AGENT_CAPABILITY_AUDIT P1). Older rows stay NULL.
ALTER TABLE canary_tests ADD COLUMN canary_id TEXT;
CREATE INDEX IF NOT EXISTS idx_canary_tests_canary_id ON canary_tests (canary_id);
