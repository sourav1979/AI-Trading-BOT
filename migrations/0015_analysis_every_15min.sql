-- Auto analysis can run every 15 minutes (new default and current value). SQLite cannot change a CHECK constraint
-- in place, so the single-row settings table is rebuilt with the same columns.
CREATE TABLE ai_system_settings_n (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  engine_running INTEGER NOT NULL DEFAULT 0,          -- Start/Stop AI Analysis
  ai_active INTEGER NOT NULL DEFAULT 0,               -- "Activate AI" master toggle
  analysis_interval_min INTEGER NOT NULL DEFAULT 15 CHECK (analysis_interval_min IN (15, 30, 60, 120)),
  temperature REAL NOT NULL DEFAULT 0.2 CHECK (temperature BETWEEN 0 AND 1),
  execution_mode TEXT NOT NULL DEFAULT 'MANUAL' CHECK (execution_mode IN ('MANUAL', 'AUTO')),
  auto_trade_enabled INTEGER NOT NULL DEFAULT 0,
  active_broker_id TEXT,
  active_analysis_provider_id TEXT,
  active_chat_provider_id TEXT,
  kill_switch INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  trading_mode TEXT NOT NULL DEFAULT 'PAPER' CHECK (trading_mode IN ('PAPER', 'LIVE')),
  live_approval_id TEXT
);
INSERT INTO ai_system_settings_n (id, engine_running, ai_active, analysis_interval_min, temperature, execution_mode, auto_trade_enabled,
  active_broker_id, active_analysis_provider_id, active_chat_provider_id, kill_switch, updated_at, trading_mode, live_approval_id)
SELECT id, engine_running, ai_active, 15, temperature, execution_mode, auto_trade_enabled,
  active_broker_id, active_analysis_provider_id, active_chat_provider_id, kill_switch, updated_at, trading_mode, live_approval_id
FROM ai_system_settings;
DROP TABLE ai_system_settings;
ALTER TABLE ai_system_settings_n RENAME TO ai_system_settings;
