-- Fit the Cloudflare D1 free plan: 5M rows read and 100k rows written per day.
-- Measured with `wrangler d1 insights` (7 days to 2026-11-22): about 220M reads/day, almost all of them full scans
-- from queries that had no matching index. A billed write costs about 50x more budget than a read on the free plan,
-- so indexes go only on low-write tables. High-write tables are served by query rewrites instead
-- (agent evidence, global quotes, news ingestion runs).

-- chain_snapshots_intraday is the busiest-written table (about 13k rows/day). Its 0061 index would add one billed write
-- per row to save about 37k reads/day, so it is removed.
DROP INDEX IF EXISTS idx_chain_intraday_contract_latest;

-- Collaboration hub: per-sender message counts for a trading day (was about 20k rows read per call, 780 calls/day).
CREATE INDEX IF NOT EXISTS idx_agent_messages_day_sender ON agent_messages (trading_date, sender_type, sender);

-- News freshness checks: MAX/MIN(fetched_at) and the embedding backlog (each was a full scan of about 20k rows).
CREATE INDEX IF NOT EXISTS idx_news_fetched ON macro_news_feed (fetched_at);
CREATE INDEX IF NOT EXISTS idx_news_unembedded ON macro_news_feed (published_at) WHERE embedded = 0;

-- Data Pipeline agent: failed ingestion checkpoints (only FAILED rows are indexed).
CREATE INDEX IF NOT EXISTS idx_ingest_checkpoints_failed ON ingest_checkpoints (job) WHERE status = 'FAILED';

-- Coordinator / rewards: decided-but-unapplied Telegram approvals.
CREATE INDEX IF NOT EXISTS idx_tg_approvals_unapplied ON telegram_approvals (kind, status) WHERE applied_at IS NULL;

-- Latest broker funds snapshot and its 3-day retention delete.
CREATE INDEX IF NOT EXISTS idx_broker_funds_at ON broker_funds (at);

-- Agent findings: open findings (most agent checks) and the resolved-findings retention delete.
CREATE INDEX IF NOT EXISTS idx_agent_findings_unresolved ON agent_findings (agent, severity, at) WHERE resolved_at IS NULL AND is_canary = 0;
CREATE INDEX IF NOT EXISTS idx_agent_findings_resolved ON agent_findings (resolved_at) WHERE resolved_at IS NOT NULL;

-- Gateway trading fence (about 2,600 calls/day) and the online prediction cycle.
CREATE INDEX IF NOT EXISTS idx_paper_trades_restructured ON paper_trades (restructured_at) WHERE restructured_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_prediction_cycles_kind ON prediction_cycles (kind, created_at);
CREATE INDEX IF NOT EXISTS idx_prediction_cycles_uncombined ON prediction_cycles (created_at) WHERE status = 'DONE' AND combined_at IS NULL;

-- News Feed agent: upcoming economic calendar events.
CREATE INDEX IF NOT EXISTS idx_macro_calendar_time ON macro_calendar_events (event_time);

-- Per-day NIFTY EOD option-chain aggregates (engine/chain-daily.ts). The three chain queries read about 54k rows each
-- and ran about 60 times a day; settled EOD days never change, so each day is computed once and served from here.
-- ingestRows() deletes a day's row whenever new chain_snapshots_eod rows for that day are written.
CREATE TABLE IF NOT EXISTS chain_eod_daily_cache (
  underlying TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  near_json TEXT,                       -- nearest-expiry OI/volume row, or NULL when the day has none
  all_json TEXT,                        -- all-expiry OI row, or NULL
  atm_json TEXT NOT NULL DEFAULT '[]',  -- strikes within 150 points of the underlying (nearest expiry)
  updated_at TEXT NOT NULL,
  PRIMARY KEY (underlying, trade_date)
) WITHOUT ROWID;

-- The ingestion budget was raised for Workers Paid. The free plan allows 100k billed writes per day for the whole app,
-- and the other tables use about 60k, so market-data ingestion is capped at 40k (20k kept for live data).
UPDATE ingestion_settings
  SET daily_write_budget_rows = MIN(daily_write_budget_rows, 40000),
      live_reserve_rows = MIN(live_reserve_rows, 20000)
  WHERE id = 1;
