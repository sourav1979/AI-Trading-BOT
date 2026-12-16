-- Daily improvement log: one row per logged change or measured improvement per IST trading day and component. The EOD job
-- writes a NO_IMPROVEMENT row for each component that had neither a logged change nor a measured gain that day, and then
-- applies the punishment (agent trust, model confidence multiplier, lot cap). WITHOUT ROWID: a few writes per day.
CREATE TABLE improvement_log (
  day TEXT NOT NULL,                                  -- IST trading day (YYYY-MM-DD)
  component TEXT NOT NULL,                            -- see COMPONENTS in worker/src/ai/improvement.ts
  detail TEXT NOT NULL,                               -- what changed, or NO_IMPROVEMENT / AUTO: ... for evidence rows
  at TEXT NOT NULL,
  PRIMARY KEY (day, component, detail)
) WITHOUT ROWID;
