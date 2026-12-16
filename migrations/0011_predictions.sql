-- Local (laptop) prediction engine: XGBoost, LightGBM, GARCH/EGARCH, Markov-switching regime, Monte Carlo.
-- Prediction-only — nothing here is read by order execution. Written through /api/predictor (PREDICTOR_HMAC_SECRET).
-- WITHOUT ROWID and no secondary indexes: one billed write per row (free-plan budget, see 0008).

-- One combined forecast per scheduled/manual run. id = '<IST slot>|<trigger>' (e.g. '2026-10-12T09:20|OPEN'):
-- time-ordered, so the latest row is a primary-key lookup, and a re-sent run cannot create a duplicate.
CREATE TABLE model_predictions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,                           -- UTC ISO
  valid_until TEXT NOT NULL,                          -- UTC ISO; the dashboard marks the row STALE after this
  trigger TEXT NOT NULL,                              -- PRE_MARKET, MARKET_OPEN, INTRADAY, MANUAL
  engine_version TEXT NOT NULL,
  spot REAL,
  spot_at TEXT,                                       -- timestamp of the spot price used
  outlook TEXT NOT NULL CHECK (outlook IN ('BULLISH', 'BEARISH', 'SIDEWAYS', 'NO_RELIABLE_PREDICTION')),
  status TEXT NOT NULL CHECK (status IN ('OK', 'DEGRADED', 'NO_RELIABLE_PREDICTION')),
  primary_horizon INTEGER NOT NULL,                   -- trading days the headline outlook refers to
  horizons_json TEXT NOT NULL,                        -- combined result per horizon (1, 2, 3, 5, 10)
  models_json TEXT NOT NULL,                          -- each model's raw output, version and health
  regime TEXT,
  volatility_json TEXT,                               -- GARCH/EGARCH forecasts and price ranges
  data_json TEXT NOT NULL,                            -- freshness per input, missing/degraded inputs
  factors_json TEXT                                   -- the most important features behind the outlook
) WITHOUT ROWID;

-- Walk-forward (backtest) and live accuracy per model and horizon. period: 'walkforward' or 'live30d'.
CREATE TABLE model_metrics (
  model TEXT NOT NULL,
  horizon INTEGER NOT NULL,
  period TEXT NOT NULL,
  model_version TEXT NOT NULL,
  n INTEGER NOT NULL,
  accuracy REAL, balanced_accuracy REAL, brier REAL, log_loss REAL,
  baseline_log_loss REAL, beats_baseline INTEGER,
  vol_error REAL,                                     -- volatility models: RMSE of forecast vs realised σ
  range_coverage REAL,                                -- share of outcomes inside the forecast range
  updated_at TEXT NOT NULL,
  detail_json TEXT,
  PRIMARY KEY (model, horizon, period)
) WITHOUT ROWID;

-- The laptop engine's latest self-reported health (single row, upserted by its heartbeat).
CREATE TABLE predictor_status (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  updated_at TEXT NOT NULL,
  host TEXT,
  overall TEXT NOT NULL CHECK (overall IN ('RUNNING', 'DEGRADED', 'ERROR', 'STOPPED')),
  health_json TEXT NOT NULL
) WITHOUT ROWID;
