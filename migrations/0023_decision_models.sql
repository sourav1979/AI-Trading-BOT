-- Decision models (TypeSafe Jev via OpenRouter's Decisions API) report their exact cost per call (usage.cost, USD);
-- the AI Usage page prefers it over the price-based estimate.
ALTER TABLE ai_usage_log ADD COLUMN cost_usd REAL;
