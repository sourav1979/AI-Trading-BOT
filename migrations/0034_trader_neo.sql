-- Trader Neo (user decision 2026-10-26): trades whenever the AI or local models indicate a direction; paper-only until the
-- broker balance is confirmed. Gets a trust scorecard like the other agents.
INSERT OR IGNORE INTO agent_scorecards (agent) VALUES ('trader_neo');
