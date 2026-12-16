-- Trust floor (user decision 2026-10-26): an agent below 40 trust is warned; below 35 it is killed and regenerated as a
-- new generation of the same agent (same checks, same inputs). Every warning, kill and regeneration is logged here.
ALTER TABLE agent_scorecards ADD COLUMN generation INTEGER NOT NULL DEFAULT 1;

CREATE TABLE agent_lifecycle (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  generation INTEGER NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('WARNED', 'KILLED', 'REGENERATED')),
  trust_before REAL NOT NULL,
  trust_after REAL NOT NULL,
  detail TEXT,
  at TEXT NOT NULL
) WITHOUT ROWID;
