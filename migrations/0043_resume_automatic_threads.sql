-- Agent discussions run automatically; they do not need the user's consent to start (user decision 2026-10-27).
-- Resumes threads paused by the old daily-budget note or that were paused with no reason. Threads the user paused
-- by hand ("Paused by human...") stay paused.
UPDATE agent_conversations SET status = 'ACTIVE', notice = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE status = 'PAUSED'
    AND (notice IS NULL OR notice LIKE 'The hub daily model-request budget%' OR notice LIKE 'READY:%');
