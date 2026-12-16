-- Phase 5: live execution next to paper trading. One table holds both venues (paper_trades.venue), with the AI's
-- trailing stop, broker orders per leg, broker funds/margin snapshots, AI trade reviews, and the Paper/Live switch.

-- Paper ⇄ Live switch. Switching to LIVE needs a dashboard confirmation plus a Telegram Proceed (live_approval_id).
ALTER TABLE ai_system_settings ADD COLUMN trading_mode TEXT NOT NULL DEFAULT 'PAPER' CHECK (trading_mode IN ('PAPER', 'LIVE'));
ALTER TABLE ai_system_settings ADD COLUMN live_approval_id TEXT;

-- Rebuild of paper_trades: adds the venue, trailing stop, margin, pre-trade checklist and AI review fields, and the
-- PENDING / CLOSING / FAILED states live orders need. Existing rows are paper trades.
CREATE TABLE paper_trades_n (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  venue TEXT NOT NULL DEFAULT 'PAPER' CHECK (venue IN ('PAPER', 'LIVE')),
  opened_at TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('AUTO', 'MANUAL')),
  action TEXT NOT NULL,
  legs_json TEXT NOT NULL,                            -- [{side, option_type, strike, expiry, entry, exit, token, symbol}]
  lots INTEGER NOT NULL,
  lot_size INTEGER NOT NULL,
  entry_net REAL,                                     -- net premium per unit: + debit, − credit (actual fills for LIVE)
  stop_loss REAL NOT NULL,                            -- current stop (tightened by the trailing rule or the AI, never loosened)
  initial_stop REAL,
  target REAL NOT NULL,
  trail_activate REAL,                                -- AI trailing rule: once net ≥ trail_activate …
  trail_by REAL,                                      -- … stop = max(stop, peak − trail_by)
  peak_net REAL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('PENDING', 'OPEN', 'CLOSING', 'CLOSED', 'FAILED')),
  closed_at TEXT,
  exit_net REAL,
  exit_reason TEXT,                                   -- TARGET, STOP_LOSS, TRAILING_STOP, SQUARE_OFF, AI_EXIT, MANUAL, UNWIND
  charges REAL,
  pnl REAL,
  result TEXT CHECK (result IN ('WIN', 'LOSS', 'SCRATCH')),
  last_mark REAL,
  last_mark_at TEXT,
  margin_used REAL,                                   -- ₹ blocked by this trade (broker figure for LIVE, estimate for PAPER)
  pretrade_json TEXT,                                 -- checklist + funds/margin check at entry (Execution Guardian evidence)
  broker_id TEXT,
  error TEXT,
  ai_note TEXT,                                       -- latest AI monitoring decision
  ai_reviewed_at TEXT
);
INSERT INTO paper_trades_n (id, ticket_id, venue, opened_at, mode, action, legs_json, lots, lot_size, entry_net, stop_loss, initial_stop, target,
  status, closed_at, exit_net, exit_reason, charges, pnl, result, last_mark, last_mark_at)
  SELECT id, ticket_id, 'PAPER', opened_at, mode, action, legs_json, lots, lot_size, entry_net, stop_loss, stop_loss, target,
  status, closed_at, exit_net, exit_reason, charges, pnl, result, last_mark, last_mark_at FROM paper_trades;
DROP TABLE paper_trades;
ALTER TABLE paper_trades_n RENAME TO paper_trades;
CREATE INDEX idx_trades_status ON paper_trades (status, opened_at);

-- Every broker order the system sends (entry, exit, square-off, unwind), one row per slice.
CREATE TABLE broker_orders (
  id TEXT PRIMARY KEY,
  trade_id TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  purpose TEXT NOT NULL CHECK (purpose IN ('ENTRY', 'EXIT', 'UNWIND')),
  seq INTEGER NOT NULL,                               -- send order (hedge / short-cover legs first)
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
  symbol TEXT NOT NULL,
  token TEXT,
  qty INTEGER NOT NULL,
  order_type TEXT NOT NULL,                           -- LIMIT or MARKET (after the limit timed out)
  price REAL,
  broker_order_id TEXT,
  status TEXT NOT NULL,                               -- COMPLETE, REJECTED, CANCELLED, OPEN, FAILED
  filled_qty INTEGER NOT NULL DEFAULT 0,
  avg_price REAL,
  message TEXT
);
CREATE INDEX idx_broker_orders_trade ON broker_orders (trade_id);
CREATE INDEX idx_broker_orders_at ON broker_orders (at);

-- Broker funds and margin (Angel getRMS), pushed by the VPS every minute in market hours and after every order.
CREATE TABLE broker_funds (
  at TEXT NOT NULL,
  broker_id TEXT NOT NULL,
  net REAL, available_cash REAL, available_margin REAL, collateral REAL, utilised_margin REAL,
  m2m_unrealised REAL, m2m_realised REAL,
  open_positions INTEGER,
  raw_json TEXT,
  PRIMARY KEY (broker_id, at)
) WITHOUT ROWID;

-- AI monitoring decisions on open trades (HOLD / ADJUST / EXIT) — risk can only be tightened.
CREATE TABLE trade_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_id TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  provider_id TEXT,
  decision TEXT NOT NULL,
  applied_json TEXT,
  reason TEXT
);
CREATE INDEX idx_trade_reviews_trade ON trade_reviews (trade_id, id);

-- New monitoring agent: Funds & Margin (same trust score / reward / punishment rules as the others).
INSERT OR IGNORE INTO agent_scorecards (agent) VALUES ('funds_margin');
