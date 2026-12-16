-- AI Usage page: token use per analysis run and per trade, estimated cost, and exhausted / revive status per model.

-- Which analysis run or trade a call belonged to (NULL for chat, explain, tests and older rows).
ALTER TABLE ai_usage_log ADD COLUMN run_id TEXT;
ALTER TABLE ai_usage_log ADD COLUMN trade_id TEXT;
CREATE INDEX idx_ai_usage_at ON ai_usage_log (at);

-- Prices entered by the user (per 1 million tokens) for the cost estimate; NULL = not set, no cost shown.
ALTER TABLE ai_providers ADD COLUMN price_in_per_m REAL;
ALTER TABLE ai_providers ADD COLUMN price_out_per_m REAL;
ALTER TABLE ai_providers ADD COLUMN price_currency TEXT NOT NULL DEFAULT 'USD' CHECK (price_currency IN ('USD', 'INR'));

-- Exhaustion: BUDGET (this app's daily call/token budget), QUOTA (provider rate/quota limit), CREDITS (provider
-- balance/billing used up). revive_at = when it should work again (NULL for CREDITS: after a top-up);
-- next_check_at = when the cron re-tests it; the router skips the model until then.
ALTER TABLE ai_providers ADD COLUMN exhausted_kind TEXT CHECK (exhausted_kind IN ('BUDGET', 'QUOTA', 'CREDITS'));
ALTER TABLE ai_providers ADD COLUMN exhausted_at TEXT;
ALTER TABLE ai_providers ADD COLUMN exhausted_detail TEXT;
ALTER TABLE ai_providers ADD COLUMN revive_at TEXT;
ALTER TABLE ai_providers ADD COLUMN revive_basis TEXT;
ALTER TABLE ai_providers ADD COLUMN next_check_at TEXT;
