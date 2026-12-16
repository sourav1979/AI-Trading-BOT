-- ai-trading-bot core schema: settings, auth, encrypted connections, logging, Telegram approvals, agents.
-- All timestamps are ISO-8601 UTC strings unless named *_ist.

-- Single-row system settings (id = 1).
CREATE TABLE ai_system_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  engine_running INTEGER NOT NULL DEFAULT 0,          -- Start/Stop AI Analysis
  ai_active INTEGER NOT NULL DEFAULT 0,               -- "Activate AI" master toggle
  analysis_interval_min INTEGER NOT NULL DEFAULT 60 CHECK (analysis_interval_min IN (30, 60, 120)),
  temperature REAL NOT NULL DEFAULT 0.2 CHECK (temperature BETWEEN 0 AND 1),
  execution_mode TEXT NOT NULL DEFAULT 'MANUAL' CHECK (execution_mode IN ('MANUAL', 'AUTO')),
  auto_trade_enabled INTEGER NOT NULL DEFAULT 0,
  active_broker_id TEXT,
  active_analysis_provider_id TEXT,
  active_chat_provider_id TEXT,
  kill_switch INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO ai_system_settings (id) VALUES (1);

-- Single-row Limits Panel (id = 1). Hard caps are also enforced in code; these are the adjustable values.
CREATE TABLE limits (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  max_lots INTEGER NOT NULL DEFAULT 50 CHECK (max_lots BETWEEN 1 AND 50),
  muzzle_lots INTEGER NOT NULL DEFAULT 5,
  muzzle_multiplier_threshold REAL NOT NULL DEFAULT 0.6,
  max_auto_trades_per_day INTEGER NOT NULL DEFAULT 1 CHECK (max_auto_trades_per_day >= 0),
  max_open_positions INTEGER NOT NULL DEFAULT 2 CHECK (max_open_positions >= 1),
  capital_inr REAL,                                   -- user-defined fixed capital
  use_broker_margin_as_capital INTEGER NOT NULL DEFAULT 0,
  daily_loss_limit_pct REAL NOT NULL DEFAULT 1.5,
  square_off_time_ist TEXT NOT NULL DEFAULT '15:15' CHECK (square_off_time_ist BETWEEN '15:00' AND '15:20'),
  square_off_market_fallback_sec INTEGER NOT NULL DEFAULT 10,
  exhaustion_cutoff_pct REAL NOT NULL DEFAULT 65,
  breakeven_safety_factor REAL NOT NULL DEFAULT 1.15,
  gap_deadband_pct REAL NOT NULL DEFAULT 0.2,
  gap_backing_pass_score INTEGER NOT NULL DEFAULT 75,
  gap_weight_global INTEGER NOT NULL DEFAULT 25,
  gap_weight_dxy INTEGER NOT NULL DEFAULT 25,
  gap_weight_pcr INTEGER NOT NULL DEFAULT 25,
  gap_weight_oi_wall INTEGER NOT NULL DEFAULT 25,
  oi_wall_proximity_pts REAL NOT NULL DEFAULT 25,
  oi_fresh_writing_pct REAL NOT NULL DEFAULT 20,
  min_vol_confidence_pct REAL NOT NULL DEFAULT 60,
  tier2_min_vol_confidence_pct REAL NOT NULL DEFAULT 75,
  tier2_exhaustion_cutoff_pct REAL NOT NULL DEFAULT 50,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO limits (id) VALUES (1);

-- Admin login. Password is a PBKDF2 hash; never stored or logged in clear.
CREATE TABLE admin_auth (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  username TEXT NOT NULL DEFAULT 'Admin',
  password_hash TEXT,                                 -- NULL until bootstrapped from the ADMIN_PASSWORD_HASH secret
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  recovery_codes_issued_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO admin_auth (id) VALUES (1);

CREATE TABLE recovery_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  used_at TEXT
);

-- Pending OTP challenges (one per login attempt that passed the password step).
CREATE TABLE login_challenges (
  id TEXT PRIMARY KEY,
  otp_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,                           -- SHA-256 of the session token
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);

CREATE TABLE login_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  event TEXT NOT NULL,                                -- PASSWORD_OK, PASSWORD_FAIL, OTP_SENT, OTP_OK, OTP_FAIL, RECOVERY_USED, LOCKED, LOGOUT
  ip TEXT,
  detail TEXT
);

-- Key/value store for runtime settings that override bootstrap secrets (e.g. Telegram bot token, chat id).
-- Secret values are AES-GCM encrypted (value_enc) and never returned to the UI.
CREATE TABLE app_secrets (
  key TEXT PRIMARY KEY,
  value_enc TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- AI model connections (any provider). api_key and extra fields are AES-GCM encrypted.
CREATE TABLE ai_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider_type TEXT NOT NULL CHECK (provider_type IN ('anthropic', 'gemini', 'openai_compatible', 'custom_http')),
  base_url TEXT,
  model TEXT NOT NULL,
  api_key_enc TEXT NOT NULL,
  api_key_last4 TEXT NOT NULL,
  extra_enc TEXT,                                     -- encrypted JSON of extra fields / headers
  use_analysis INTEGER NOT NULL DEFAULT 1,
  use_chat INTEGER NOT NULL DEFAULT 1,
  use_refiner INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 100,
  daily_call_budget INTEGER,
  daily_token_budget INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_test_at TEXT,
  last_test_status TEXT CHECK (last_test_status IN ('PASS', 'FAIL')),
  last_test_detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE ai_usage_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  provider_id TEXT NOT NULL,
  purpose TEXT NOT NULL,                              -- TEST, ANALYSIS, REFINER, CHAT, EXPLAIN
  input_tokens INTEGER,
  output_tokens INTEGER,
  latency_ms INTEGER,
  status TEXT NOT NULL,
  error TEXT
);
CREATE INDEX idx_ai_usage_provider_at ON ai_usage_log (provider_id, at);

-- Broker connections. Credentials and session tokens are AES-GCM encrypted.
CREATE TABLE broker_connections (
  id TEXT PRIMARY KEY,
  broker TEXT NOT NULL CHECK (broker IN ('angelone', 'kite', 'upstox')),
  name TEXT NOT NULL,
  credentials_enc TEXT NOT NULL,                      -- encrypted JSON (api key, client id, pin, totp secret / api secret …)
  credentials_hint TEXT,                              -- e.g. client id last 4, never secrets
  session_enc TEXT,                                   -- encrypted access token / jwt (daily)
  session_expires_at TEXT,
  session_status TEXT NOT NULL DEFAULT 'DISCONNECTED' CHECK (session_status IN ('CONNECTED', 'EXPIRED', 'LOGIN_REQUIRED', 'DISCONNECTED')),
  enabled INTEGER NOT NULL DEFAULT 1,
  last_test_at TEXT,
  last_test_status TEXT CHECK (last_test_status IN ('PASS', 'FAIL')),
  last_test_detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- MCP servers (read-only tool policy) and their discovered tools.
CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  transport TEXT NOT NULL CHECK (transport IN ('http', 'sse', 'json_http')),
  url TEXT NOT NULL,
  auth_type TEXT NOT NULL DEFAULT 'none' CHECK (auth_type IN ('none', 'bearer', 'api_key_header', 'custom_headers')),
  auth_enc TEXT,
  timeout_ms INTEGER NOT NULL DEFAULT 15000,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_test_at TEXT,
  last_test_status TEXT CHECK (last_test_status IN ('PASS', 'FAIL')),
  last_test_detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE mcp_tools (
  server_id TEXT NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  tool_name TEXT NOT NULL,
  description TEXT,
  classification TEXT NOT NULL CHECK (classification IN ('ALLOWED', 'BLOCKED_ORDER', 'BLOCKED_UNKNOWN')),
  user_allowed INTEGER NOT NULL DEFAULT 0,            -- manual allow, only possible for BLOCKED_UNKNOWN
  discovered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (server_id, tool_name)
);

-- Market-data API connections for global quotes (Twelve Data / Alpha Vantage …).
CREATE TABLE data_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('twelvedata', 'alphavantage')),
  api_key_enc TEXT NOT NULL,
  api_key_last4 TEXT NOT NULL,
  symbol_map_json TEXT NOT NULL,                      -- {"DJI": "<provider symbol>", …}; user-editable, verified by Test
  priority INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_test_at TEXT,
  last_test_status TEXT CHECK (last_test_status IN ('PASS', 'FAIL')),
  last_test_detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- History of every Test-button run across all panels.
CREATE TABLE connection_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  kind TEXT NOT NULL CHECK (kind IN ('ai', 'broker', 'mcp', 'data_source', 'telegram')),
  target_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PASS', 'FAIL')),
  latency_ms INTEGER,
  steps_json TEXT NOT NULL                            -- [{step, status, detail, ms}]
);
CREATE INDEX idx_connection_tests_target ON connection_tests (kind, target_id, at);

-- Audit of every D1 write (spec §5).
CREATE TABLE db_operation_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  target_table TEXT NOT NULL,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('INSERT', 'UPDATE', 'UPSERT', 'BATCH', 'DELETE')),
  record_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('SUCCESS', 'FAILED')),
  source TEXT,                                        -- worker route / cron / vps daemon name
  detailed_reason TEXT                                -- stack trace, error code, validation failure … (secrets scrubbed)
);
CREATE INDEX idx_db_ops_ts ON db_operation_logs (timestamp);
CREATE INDEX idx_db_ops_status_table ON db_operation_logs (status, target_table);

CREATE TABLE system_error_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  component TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('INFO', 'WARN', 'ERROR', 'CRITICAL')),
  message TEXT NOT NULL,
  stack TEXT,
  context_json TEXT
);
CREATE INDEX idx_sys_err_ts ON system_error_logs (timestamp);

-- Telegram approval requests (Proceed / Hold, Reward / Punish / Ignore).
CREATE TABLE telegram_approvals (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT NOT NULL,
  kind TEXT NOT NULL,                                 -- e.g. AGENT_FIX, TRADE_ANOMALY, AGENT_REVIEW, TIER_RECOVERY
  action_code TEXT,                                   -- from the fixed action catalogue
  payload_json TEXT,
  message_id INTEGER,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCEED', 'HOLD', 'REWARD', 'PUNISH', 'IGNORE', 'EXPIRED')),
  decided_at TEXT,
  user_note TEXT
);
CREATE INDEX idx_tg_approvals_status ON telegram_approvals (status, expires_at);

-- Agents (12): heartbeats, evidence, findings, scorecards, canaries.
CREATE TABLE agent_heartbeats (
  agent TEXT PRIMARY KEY,
  last_run_at TEXT NOT NULL,
  last_status TEXT NOT NULL,
  next_due_at TEXT
);

CREATE TABLE agent_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  run_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  checks_performed INTEGER NOT NULL,
  rows_examined INTEGER,
  input_hash TEXT,
  summary TEXT
);
CREATE INDEX idx_agent_evidence ON agent_evidence (agent, run_at);

CREATE TABLE agent_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  agent TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('INFO', 'WARN', 'CRITICAL')),
  title TEXT NOT NULL,
  detail TEXT,
  evidence_json TEXT,
  suggested_action TEXT,
  approval_id TEXT,
  resolved_at TEXT
);
CREATE INDEX idx_agent_findings_at ON agent_findings (at);

CREATE TABLE agent_scorecards (
  agent TEXT PRIMARY KEY,
  trust_score INTEGER NOT NULL DEFAULT 100 CHECK (trust_score BETWEEN 0 AND 100),
  state TEXT NOT NULL DEFAULT 'TRUSTED' CHECK (state IN ('TRUSTED', 'DEGRADED')),
  rewards INTEGER NOT NULL DEFAULT 0,
  punishments INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO agent_scorecards (agent) VALUES
  ('system_health'), ('communication_flow'), ('data_pipeline'), ('news_feed'), ('prediction_validator'),
  ('execution_guardian'), ('functional_checker'), ('security'), ('unauthorized_trade'), ('data_readiness'),
  ('prediction_refiner'), ('coordination_manager');

CREATE TABLE canary_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  planted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  target_agent TEXT NOT NULL,
  canary_type TEXT NOT NULL,
  detected_at TEXT,
  outcome TEXT CHECK (outcome IN ('CAUGHT', 'MISSED'))
);

CREATE TABLE daemon_heartbeats (
  daemon TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT
);

CREATE TABLE security_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  category TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  title TEXT NOT NULL,
  detail TEXT,
  fix_action_code TEXT,
  approval_id TEXT,
  resolved_at TEXT
);
