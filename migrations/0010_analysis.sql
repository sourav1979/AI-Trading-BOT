-- Phases 3–4: indicator snapshots, data-readiness checks, AI analysis runs, trade tickets (original + refined +
-- validated), paper trades, the reward/punishment ledger with confidence multipliers, EOD reflections and chat.

-- Deterministic engine output (Phase 3). Stored when the analysis scheduler runs (not on every page view).
CREATE TABLE signal_snapshots (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  spot REAL,
  baseline_score REAL NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('BULLISH', 'BEARISH', 'NEUTRAL')),
  recommendation TEXT NOT NULL,                       -- BUY_CE, BUY_PE, BULL_PUT_SPREAD, BEAR_CALL_SPREAD, NO_TRADE
  blocks_json TEXT NOT NULL,                          -- reasons fresh entries are blocked
  snapshot_json TEXT NOT NULL                         -- every indicator value the AI and the validator see
);
CREATE INDEX idx_signal_snapshots_at ON signal_snapshots (at);

-- Agent 10: one row per readiness check before a prediction.
CREATE TABLE data_readiness_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ready INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  required_json TEXT NOT NULL,
  optional_json TEXT NOT NULL
);
CREATE INDEX idx_readiness_at ON data_readiness_checks (at);

-- One analysis cycle: snapshot → prediction → refinement → validation.
CREATE TABLE ai_analysis_runs (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  trigger TEXT NOT NULL,                              -- SCHEDULE, MANUAL, GAP_RECHECK
  snapshot_id TEXT,
  status TEXT NOT NULL,                               -- SKIPPED_NOT_READY, BLOCKED, TICKET, NO_TRADE, ERROR
  detail TEXT,
  predictor_id TEXT,
  refiner_id TEXT,
  tokens INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_ai_runs_at ON ai_analysis_runs (at);

CREATE TABLE trade_tickets (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  run_id TEXT NOT NULL,
  snapshot_id TEXT,
  underlying TEXT NOT NULL DEFAULT 'NIFTY',
  original_json TEXT NOT NULL,                        -- the predicting model's ticket
  refined_json TEXT,                                  -- the refiner's ticket (agent 11)
  final_json TEXT NOT NULL,                           -- what the validator checked (refined if present)
  predictor_id TEXT,
  refiner_id TEXT,
  validation_status TEXT NOT NULL CHECK (validation_status IN ('VALIDATED', 'REJECTED')),
  validation_json TEXT NOT NULL,                      -- agent 5 checks [{check, ok, detail}]
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'TRADED', 'DISMISSED', 'EXPIRED', 'REJECTED')),
  spot_at_creation REAL,
  direction TEXT,
  outcome_spot REAL,                                  -- NIFTY at EOD, for direction accuracy
  direction_correct INTEGER                           -- 1/0 once judged at EOD
);
CREATE INDEX idx_tickets_created ON trade_tickets (created_at);

-- Paper trades (Phase 4 burn-in). legs_json: [{side, option_type, strike, expiry, entry, exit}]
CREATE TABLE paper_trades (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('AUTO', 'MANUAL')),
  action TEXT NOT NULL,
  legs_json TEXT NOT NULL,
  lots INTEGER NOT NULL,
  lot_size INTEGER NOT NULL,
  entry_net REAL NOT NULL,                            -- net premium per unit: + debit paid, − credit received
  stop_loss REAL NOT NULL,                            -- net premium level that stops the trade out
  target REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  closed_at TEXT,
  exit_net REAL,
  exit_reason TEXT,                                   -- TARGET, STOP_LOSS, SQUARE_OFF, MANUAL
  charges REAL,
  pnl REAL,                                           -- net of charges, ₹
  result TEXT CHECK (result IN ('WIN', 'LOSS', 'SCRATCH')),
  last_mark REAL,
  last_mark_at TEXT
);
CREATE INDEX idx_paper_status ON paper_trades (status, opened_at);

-- §7 reward/punishment: one row per executed trade per scored party (prediction model, refiner model, SYSTEM).
CREATE TABLE reward_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  party TEXT NOT NULL,                                -- ai_providers.id or 'SYSTEM'
  role TEXT NOT NULL,                                 -- PREDICTOR, REFINER, BOTH, SYSTEM
  trade_id TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('WIN', 'LOSS', 'SCRATCH')),
  pnl REAL NOT NULL,
  multiplier_before REAL NOT NULL,
  multiplier_after REAL NOT NULL,
  tier_after INTEGER NOT NULL
);
CREATE INDEX idx_reward_ledger_party ON reward_ledger (party, at);

-- Current confidence multiplier, streaks and penalty tier per party (§7).
CREATE TABLE regime_state (
  party TEXT PRIMARY KEY,
  multiplier REAL NOT NULL DEFAULT 1.0,
  status TEXT NOT NULL DEFAULT 'TRUSTED' CHECK (status IN ('TRUSTED', 'PUNISHED')),
  win_streak INTEGER NOT NULL DEFAULT 0,
  loss_streak INTEGER NOT NULL DEFAULT 0,
  tier INTEGER NOT NULL DEFAULT 0 CHECK (tier IN (0, 1, 2, 3)),
  recovery_requested_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO regime_state (party) VALUES ('SYSTEM');

CREATE TABLE eod_reflections (
  date TEXT PRIMARY KEY,                              -- IST trading day
  at TEXT NOT NULL,
  summary TEXT NOT NULL,
  stats_json TEXT NOT NULL
);

CREATE TABLE chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  provider_id TEXT
);
CREATE INDEX idx_chat_session ON chat_messages (session_id, id);
