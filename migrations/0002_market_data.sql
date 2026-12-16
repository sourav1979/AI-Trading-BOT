-- Market data: instruments, candles, option chains, global quotes, news, calendar, holidays.

CREATE TABLE instruments (
  broker TEXT NOT NULL,
  token TEXT NOT NULL,
  exchange TEXT NOT NULL,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL,
  instrument_type TEXT NOT NULL,                      -- AMXIDX, FUTIDX, OPTIDX …
  expiry TEXT,
  strike REAL,
  option_type TEXT,
  lot_size INTEGER,
  tick_size REAL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (broker, token)
);
CREATE INDEX idx_instruments_name ON instruments (name, instrument_type, expiry);

-- Exchange parameters that change over time (never hard-coded).
CREATE TABLE market_config (
  underlying TEXT PRIMARY KEY,                        -- NIFTY, BANKNIFTY
  lot_size INTEGER NOT NULL,
  freeze_qty INTEGER,
  strike_step INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE market_holidays (
  date TEXT PRIMARY KEY,                              -- YYYY-MM-DD
  description TEXT
);

CREATE TABLE hist_candles_daily (
  symbol TEXT NOT NULL,                               -- NIFTY, BANKNIFTY, INDIAVIX, NIFTY_FUT_CONT …
  date TEXT NOT NULL,
  open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
  volume INTEGER,
  oi INTEGER,
  source TEXT NOT NULL,
  PRIMARY KEY (symbol, date)
);

CREATE TABLE hist_candles_1m (
  symbol TEXT NOT NULL,
  ts TEXT NOT NULL,                                   -- candle start, IST ISO string
  open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
  volume INTEGER,
  oi INTEGER,
  source TEXT NOT NULL,
  PRIMARY KEY (symbol, ts)
);

-- EOD option chain (from Bhavcopy), ATM ±10 strikes, nearest expiries.
CREATE TABLE chain_snapshots_eod (
  underlying TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  expiry TEXT NOT NULL,
  strike REAL NOT NULL,
  option_type TEXT NOT NULL CHECK (option_type IN ('CE', 'PE')),
  open REAL, high REAL, low REAL, close REAL, settle REAL,
  volume INTEGER,
  oi INTEGER,
  chg_oi INTEGER,
  underlying_price REAL,
  source_format TEXT NOT NULL CHECK (source_format IN ('legacy', 'udiff')),
  PRIMARY KEY (underlying, trade_date, expiry, strike, option_type)
);

-- Intraday option chain snapshots from the live feed.
CREATE TABLE chain_snapshots_intraday (
  underlying TEXT NOT NULL,
  ts TEXT NOT NULL,
  expiry TEXT NOT NULL,
  strike REAL NOT NULL,
  option_type TEXT NOT NULL CHECK (option_type IN ('CE', 'PE')),
  ltp REAL,
  volume INTEGER,
  oi INTEGER,
  bid REAL, ask REAL,
  iv REAL,
  underlying_price REAL,
  PRIMARY KEY (underlying, ts, expiry, strike, option_type)
);

CREATE TABLE global_macro_quotes (
  instrument TEXT NOT NULL,                           -- DJI, SPX, IXIC, DAX, WTI, BRENT, DXY
  ts TEXT NOT NULL,
  price REAL NOT NULL,
  prev_close REAL,
  change_pct REAL,
  source TEXT NOT NULL,                               -- twelvedata, alphavantage, playwright
  PRIMARY KEY (instrument, ts)
);

CREATE TABLE macro_news_feed (
  id TEXT PRIMARY KEY,                                -- SHA-256 of the canonical URL
  published_at TEXT,
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  summary TEXT,
  embedded INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_news_published ON macro_news_feed (published_at);

CREATE TABLE macro_calendar_events (
  id TEXT PRIMARY KEY,
  event_time TEXT NOT NULL,
  country TEXT,
  title TEXT NOT NULL,
  importance TEXT,
  actual TEXT, forecast TEXT, previous TEXT,
  source TEXT NOT NULL
);

-- Maps vector ids in ai-trading-vector-index back to D1 rows.
CREATE TABLE vector_docs (
  vector_id TEXT PRIMARY KEY,
  doc_type TEXT NOT NULL,                             -- REGIME_SUMMARY, PRICE_ACTION, OI_DISTRIBUTION, NEWS, EOD_REFLECTION
  ref_table TEXT,
  ref_id TEXT,
  date TEXT,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
