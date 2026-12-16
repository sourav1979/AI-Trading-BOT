-- Phase 2 ingestion: de-duplication keys, a daily write budget, backfill checkpoints and switches.

-- News arrives from several feeds (Google News queries, RBI, Fed) that often carry the same story.
-- id = hash of the canonical URL; title_key = hash of the normalised title. Either matching means "same story".
ALTER TABLE macro_news_feed ADD COLUMN title_key TEXT;
CREATE UNIQUE INDEX ux_news_title_key ON macro_news_feed (title_key);

-- Calendar events from different sources are matched on time + country + normalised title.
ALTER TABLE macro_calendar_events ADD COLUMN event_key TEXT;
CREATE UNIQUE INDEX ux_calendar_event_key ON macro_calendar_events (event_key);

-- Rows actually written by ingestion per UTC day (D1's daily write quota resets at 00:00 UTC).
CREATE TABLE write_usage (
  day TEXT PRIMARY KEY,                               -- YYYY-MM-DD (UTC)
  rows_written INTEGER NOT NULL DEFAULT 0,
  backfill_rows INTEGER NOT NULL DEFAULT 0,
  rejected_batches INTEGER NOT NULL DEFAULT 0
);

-- Resumable backfill progress: one row per job part (e.g. job 'angel.1m', part 'NIFTY:2021-10-11').
-- A part marked DONE is never fetched again, so restarts don't re-download or re-write.
CREATE TABLE ingest_checkpoints (
  job TEXT NOT NULL,
  part TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('DONE', 'EMPTY', 'FAILED')),
  rows INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (job, part)
);

-- Ingestion switches and budget (single row).
CREATE TABLE ingestion_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  daily_write_budget_rows INTEGER NOT NULL DEFAULT 20000,   -- total ingestion rows per UTC day
  live_reserve_rows INTEGER NOT NULL DEFAULT 12000,         -- kept free for live data; backfill may use the rest
  backfill_daily_enabled INTEGER NOT NULL DEFAULT 1,        -- 5-year daily candles (~4k rows, safe on any plan)
  backfill_1m_enabled INTEGER NOT NULL DEFAULT 0,           -- 5-year 1-minute candles (~1.9M rows) — off until the plan is confirmed
  backfill_bhavcopy_enabled INTEGER NOT NULL DEFAULT 0,     -- 5-year EOD option chains (~300k rows) — off until confirmed
  live_feed_enabled INTEGER NOT NULL DEFAULT 1,
  news_enabled INTEGER NOT NULL DEFAULT 1,
  global_quotes_enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO ingestion_settings (id) VALUES (1);
