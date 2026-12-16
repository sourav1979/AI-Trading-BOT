-- The next scheduled AI run waits the interval after the previous run FINISHED (not after it started), so each run
-- records its completion time. Rows written before this migration keep NULL and fall back to `at`.
ALTER TABLE ai_analysis_runs ADD COLUMN finished_at TEXT;
