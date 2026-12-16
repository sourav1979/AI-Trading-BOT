-- Allow trust points to grow beyond 100 and support version upgrades (v2 >100, v3 >200, etc.) (user decision 2026-10-27)
CREATE TABLE agent_scorecards_new (
  agent TEXT PRIMARY KEY,
  trust_score INTEGER NOT NULL DEFAULT 100 CHECK (trust_score >= 0),
  state TEXT NOT NULL DEFAULT 'TRUSTED' CHECK (state IN ('TRUSTED', 'DEGRADED')),
  rewards INTEGER NOT NULL DEFAULT 0,
  punishments INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO agent_scorecards_new (agent, trust_score, state, rewards, punishments, generation, updated_at)
SELECT agent, trust_score, state, rewards, punishments, COALESCE(generation, 1), updated_at FROM agent_scorecards;

DROP TABLE agent_scorecards;
ALTER TABLE agent_scorecards_new RENAME TO agent_scorecards;

CREATE TABLE agent_lifecycle_new (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  generation INTEGER NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('WARNED', 'KILLED', 'REGENERATED', 'UPGRADED')),
  trust_before REAL NOT NULL,
  trust_after REAL NOT NULL,
  detail TEXT,
  at TEXT NOT NULL
) WITHOUT ROWID;

INSERT INTO agent_lifecycle_new (id, agent, generation, event, trust_before, trust_after, detail, at)
SELECT id, agent, generation, event, trust_before, trust_after, detail, at FROM agent_lifecycle;

DROP TABLE agent_lifecycle;
ALTER TABLE agent_lifecycle_new RENAME TO agent_lifecycle;
