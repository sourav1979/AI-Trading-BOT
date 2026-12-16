-- Daily schedule (Settings → Engine): on every NSE trading day the AI analysis starts at 09:15 IST and stops at 14:00 IST.
-- Inside the window it stops while an intraday/positional trade limit is reached (schedule_held) and restarts once it clears.
ALTER TABLE ai_system_settings ADD COLUMN auto_schedule INTEGER NOT NULL DEFAULT 1 CHECK (auto_schedule IN (0, 1));
ALTER TABLE ai_system_settings ADD COLUMN schedule_started_on TEXT;                              -- IST date (YYYY-MM-DD) the 09:15 start was done
ALTER TABLE ai_system_settings ADD COLUMN schedule_held INTEGER NOT NULL DEFAULT 0 CHECK (schedule_held IN (0, 1));
