CREATE TABLE coordinator_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  detail TEXT NOT NULL
);
CREATE INDEX coordinator_events_at ON coordinator_events(at);
CREATE TABLE agent_score_history (
  date TEXT NOT NULL, agent TEXT NOT NULL, trust_score REAL NOT NULL,
  rewards INTEGER NOT NULL, punishments INTEGER NOT NULL, generation INTEGER NOT NULL,
  PRIMARY KEY(date, agent)
);
INSERT INTO agent_score_history
SELECT date('now', '+5 hours', '+30 minutes'), agent, trust_score, rewards, punishments, generation FROM agent_scorecards;
CREATE TABLE coordinator_daily_reports (
  date TEXT PRIMARY KEY, status TEXT NOT NULL, claimed_at TEXT NOT NULL, sent_at TEXT, error TEXT
);
