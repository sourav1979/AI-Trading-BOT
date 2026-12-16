-- Expand AI models access by AI agents quota to 100 calls/day (user decision 2026-10-27)
CREATE TABLE agent_hub_settings_new (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  autonomous INTEGER NOT NULL DEFAULT 0 CHECK(autonomous IN (0,1)),
  daily_requests INTEGER NOT NULL DEFAULT 100 CHECK(daily_requests BETWEEN 1 AND 100)
);

INSERT INTO agent_hub_settings_new (id, enabled, autonomous, daily_requests)
SELECT id, enabled, autonomous, 100 FROM agent_hub_settings;

DROP TABLE agent_hub_settings;
ALTER TABLE agent_hub_settings_new RENAME TO agent_hub_settings;
