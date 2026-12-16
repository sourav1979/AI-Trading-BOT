-- Hub daily model-request budget raised to 500 (user decision 2026-10-27). The CHECK from 0039 caps the column at 100,
-- so the table is rebuilt with the same columns and data. Nothing references it.
CREATE TABLE agent_hub_settings_new (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  autonomous INTEGER NOT NULL DEFAULT 0 CHECK(autonomous IN (0,1)),
  daily_requests INTEGER NOT NULL DEFAULT 500 CHECK(daily_requests BETWEEN 1 AND 500)
);

INSERT INTO agent_hub_settings_new (id, enabled, autonomous, daily_requests)
SELECT id, enabled, autonomous, 500 FROM agent_hub_settings;

DROP TABLE agent_hub_settings;
ALTER TABLE agent_hub_settings_new RENAME TO agent_hub_settings;
