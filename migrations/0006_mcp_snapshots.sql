-- Scheduled MCP snapshots (e.g. Indian Market MCP: PCR, max pain, FII/DII) stored for history, RAG and backtests.
-- De-duplication: one row per (job, time bucket); a payload identical to the job's previous stored payload
-- (same SHA-256) is not written at all, and error / empty responses are never stored.

CREATE TABLE mcp_snapshot_jobs (
  id TEXT PRIMARY KEY,                                -- e.g. 'pcr:NIFTY'
  server_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '{}',
  schedule TEXT NOT NULL CHECK (schedule IN ('market_15m', 'daily_evening')),
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  last_status TEXT,                                   -- STORED, UNCHANGED, NO_DATA, ERROR
  last_detail TEXT,
  last_hash TEXT
);

CREATE TABLE mcp_snapshots (
  job_id TEXT NOT NULL,
  bucket TEXT NOT NULL,                               -- IST ISO minute floored to 15 min, or IST date for daily jobs
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  PRIMARY KEY (job_id, bucket)
);
