-- D1 read optimizations for Free Tier quota (5M rows/day).
-- 1. Index for retention cleanup of agent_evidence (run_at without agent)
CREATE INDEX IF NOT EXISTS idx_agent_evidence_run_at ON agent_evidence (run_at);

-- 2. Index for coordinator daily review zero-run checks
CREATE INDEX IF NOT EXISTS idx_agent_evidence_agent_run_checks ON agent_evidence (agent, run_at, checks_performed);

-- 3. Indexes for db_operation_logs filtering in agent health and news checks
CREATE INDEX IF NOT EXISTS idx_db_ops_target_ts ON db_operation_logs (target_table, timestamp);
CREATE INDEX IF NOT EXISTS idx_db_ops_ts_status ON db_operation_logs (timestamp, status);

-- 4. Index for prediction_jobs overdue checks
CREATE INDEX IF NOT EXISTS idx_prediction_jobs_status_deadline ON prediction_jobs (status, deadline_at);

-- 5. Prune stale historical logs older than 7 days to keep table scans tiny
DELETE FROM db_operation_logs WHERE timestamp < datetime('now', '-7 day');
