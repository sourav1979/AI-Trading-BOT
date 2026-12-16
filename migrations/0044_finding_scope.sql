-- Incident scope: the check a finding belongs to. A finding with a scope is resolved only by a run that completed that
-- check (AGENT_CAPABILITY_AUDIT P1). NULL keeps the previous behaviour: resolved by any completed run that no longer reports it.
ALTER TABLE agent_findings ADD COLUMN scope TEXT;
