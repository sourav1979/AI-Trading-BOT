-- D1 bills every row written to a table AND to each of its indexes. Market-data tables with a composite
-- PRIMARY KEY get a separate PK index in normal (rowid) SQLite tables, doubling billed writes per row.
-- WITHOUT ROWID tables store rows in the primary-key b-tree itself: one billed write per row.
-- Each table is rebuilt and its data copied once.

CREATE TABLE hist_candles_daily_n (
  symbol TEXT NOT NULL, date TEXT NOT NULL,
  open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
  volume INTEGER, oi INTEGER, source TEXT NOT NULL,
  PRIMARY KEY (symbol, date)
) WITHOUT ROWID;
INSERT INTO hist_candles_daily_n SELECT symbol, date, open, high, low, close, volume, oi, source FROM hist_candles_daily;
DROP TABLE hist_candles_daily;
ALTER TABLE hist_candles_daily_n RENAME TO hist_candles_daily;

CREATE TABLE hist_candles_1m_n (
  symbol TEXT NOT NULL, ts TEXT NOT NULL,
  open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
  volume INTEGER, oi INTEGER, source TEXT NOT NULL,
  PRIMARY KEY (symbol, ts)
) WITHOUT ROWID;
INSERT INTO hist_candles_1m_n SELECT symbol, ts, open, high, low, close, volume, oi, source FROM hist_candles_1m;
DROP TABLE hist_candles_1m;
ALTER TABLE hist_candles_1m_n RENAME TO hist_candles_1m;

CREATE TABLE chain_snapshots_eod_n (
  underlying TEXT NOT NULL, trade_date TEXT NOT NULL, expiry TEXT NOT NULL, strike REAL NOT NULL,
  option_type TEXT NOT NULL CHECK (option_type IN ('CE', 'PE')),
  open REAL, high REAL, low REAL, close REAL, settle REAL, volume INTEGER, oi INTEGER, chg_oi INTEGER,
  underlying_price REAL, source_format TEXT NOT NULL CHECK (source_format IN ('legacy', 'udiff')),
  PRIMARY KEY (underlying, trade_date, expiry, strike, option_type)
) WITHOUT ROWID;
INSERT INTO chain_snapshots_eod_n SELECT underlying, trade_date, expiry, strike, option_type, open, high, low, close, settle, volume, oi, chg_oi, underlying_price, source_format FROM chain_snapshots_eod;
DROP TABLE chain_snapshots_eod;
ALTER TABLE chain_snapshots_eod_n RENAME TO chain_snapshots_eod;

CREATE TABLE chain_snapshots_intraday_n (
  underlying TEXT NOT NULL, ts TEXT NOT NULL, expiry TEXT NOT NULL, strike REAL NOT NULL,
  option_type TEXT NOT NULL CHECK (option_type IN ('CE', 'PE')),
  ltp REAL, volume INTEGER, oi INTEGER, bid REAL, ask REAL, iv REAL, underlying_price REAL,
  PRIMARY KEY (underlying, ts, expiry, strike, option_type)
) WITHOUT ROWID;
INSERT INTO chain_snapshots_intraday_n SELECT underlying, ts, expiry, strike, option_type, ltp, volume, oi, bid, ask, iv, underlying_price FROM chain_snapshots_intraday;
DROP TABLE chain_snapshots_intraday;
ALTER TABLE chain_snapshots_intraday_n RENAME TO chain_snapshots_intraday;

CREATE TABLE global_macro_quotes_n (
  instrument TEXT NOT NULL, ts TEXT NOT NULL, price REAL NOT NULL, prev_close REAL, change_pct REAL, source TEXT NOT NULL,
  PRIMARY KEY (instrument, ts)
) WITHOUT ROWID;
INSERT INTO global_macro_quotes_n SELECT instrument, ts, price, prev_close, change_pct, source FROM global_macro_quotes;
DROP TABLE global_macro_quotes;
ALTER TABLE global_macro_quotes_n RENAME TO global_macro_quotes;

CREATE TABLE mcp_snapshots_n (
  job_id TEXT NOT NULL, bucket TEXT NOT NULL,
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
  PRIMARY KEY (job_id, bucket)
) WITHOUT ROWID;
INSERT INTO mcp_snapshots_n SELECT job_id, bucket, fetched_at, payload_json, payload_hash FROM mcp_snapshots;
DROP TABLE mcp_snapshots;
ALTER TABLE mcp_snapshots_n RENAME TO mcp_snapshots;

-- Budget now counts billed writes (D1 meta.rows_written), which include index rows. Leave headroom for
-- logins, logs, agents and heartbeats inside the free plan's 100,000 writes/day.
UPDATE ingestion_settings SET daily_write_budget_rows = 40000, live_reserve_rows = 15000 WHERE id = 1;
