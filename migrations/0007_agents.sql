-- Monitoring agents (Phase 2): finding de-duplication, approved-action execution, canaries, shared agent state.

-- The same open problem is one finding (matched by fingerprint) with an occurrence count, not a new row per run.
ALTER TABLE agent_findings ADD COLUMN fingerprint TEXT;
ALTER TABLE agent_findings ADD COLUMN occurrences INTEGER NOT NULL DEFAULT 1;
ALTER TABLE agent_findings ADD COLUMN last_seen_at TEXT;
ALTER TABLE agent_findings ADD COLUMN is_canary INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_findings ADD COLUMN notified_at TEXT;
CREATE INDEX idx_agent_findings_open ON agent_findings (agent, fingerprint, resolved_at);

-- Approved fixes are executed once, by the Worker or by the VPS, and the outcome is recorded.
ALTER TABLE telegram_approvals ADD COLUMN target TEXT;            -- 'worker' | 'vps' | NULL (decision only)
ALTER TABLE telegram_approvals ADD COLUMN executed_at TEXT;
ALTER TABLE telegram_approvals ADD COLUMN result TEXT;
ALTER TABLE telegram_approvals ADD COLUMN applied_at TEXT;        -- reward/punish decisions applied to scorecards

-- Canary sandbox: synthetic faults the Coordination Manager plants for agents to catch. Never touches real data.
CREATE TABLE canary_sandbox (
  id TEXT PRIMARY KEY,
  target_agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  planted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  caught_at TEXT
);

-- Small key/value store for agent inputs (e.g. the latest VPS system probe) and agent bookkeeping.
CREATE TABLE agent_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
