-- Free plan: 100k billed writes/day for the whole app, and it already uses about 84k. Every index on a table adds one
-- billed write per inserted row. 0062_free_tier_d1_optimizations added four indexes to the two most-written tables
-- (agent_evidence about 4k inserts/day, db_operation_logs about 3.7k/day), costing about 15k writes/day. All four are
-- redundant with existing indexes for the queries the Worker runs:
--   agent_evidence (run_at)                          duplicates idx_agent_evidence_recent (run_at DESC, id DESC) from 0061
--   agent_evidence (agent, run_at, checks_performed) covered by idx_agent_evidence (agent, run_at); only the once-a-day review used it
--   db_operation_logs (target_table, timestamp)      the news check orders by timestamp and uses idx_db_ops_ts
--   db_operation_logs (timestamp, status)            overlaps idx_db_ops_ts (timestamp)
-- The 7-day log cleanup in that migration is kept (it already ran, and the hourly cron repeats it).
DROP INDEX IF EXISTS idx_agent_evidence_run_at;
DROP INDEX IF EXISTS idx_agent_evidence_agent_run_checks;
DROP INDEX IF EXISTS idx_db_ops_target_ts;
DROP INDEX IF EXISTS idx_db_ops_ts_status;
