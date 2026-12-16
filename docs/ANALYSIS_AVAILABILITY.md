# Analysis availability and majority execution

Each cycle records the models that answered, their errors, and the resulting ticket or prediction-only outcome. A later ticket or no-trade prediction supersedes an older AI-unavailable banner. A running retry or gap-only check does not erase the last prediction.

An unavailable or failed cycle is retried on the next eligible five-minute scheduler tick rather than waiting the full normal analysis interval. Trading hours, the engine switch, open-position limits, provider cooldowns and daily budgets still apply. The dashboard countdown uses the same retry interval.

Text-model analysis, refinement and re-draft calls have a shared per-call deadline. Expiry aborts the HTTP request and prevents further router retries or failover for that cancelled call. Compact JSON instructions reduce truncated replies. Failed providers do not become invented votes.

The weighted majority selects ticket direction. The deterministic engine contributes one vote rather than vetoing an opposing majority. A tie has no winning direction. Local forecasts vote only when their reliability checks pass; decision-model votes follow their configured live/shadow setting.

The selected trade must still pass every data-quality, strategy, premium, stop-loss, sizing, daily-loss, refinement and execution check. Majority agreement is not a guarantee of a valid or profitable trade. No valid model ticket means no automatic order, even if an engine signal or decision-model direction is available.

Provider quota, exhausted credits, unsupported upstream models and outages require the corresponding provider or configuration to recover. This application does not purchase credits, switch to a paid model, fabricate probabilities or disable risk protections to guarantee execution.

## Provider waste controls (28 October 2026)

Prediction, refinement and corrective redraft requests now use one transport attempt per selected provider instead of escalating truncated 3,000-token requests to 6,000/12,000 tokens. Refiner selection excludes providers that failed prediction in the same run. It may still use the successful predictor if no other eligible refiner exists; all validator and refinement-agreement rules remain unchanged.

Unusable output cools a provider down for 15 minutes, missing-model/upstream HTTP 404 responses for 30 minutes, and timeouts for five minutes. These temporary prediction/refiner cooldowns do not disable chat, edit connection settings, purchase credits or change models. A later successful provider Test or edited configuration bypasses an old cooldown. Billing and quota errors continue through the existing exhaustion handling.

Final invalid/truncated responses retain their reported input/output token usage in one failure row, rather than dropping final usage or writing another synthetic call row. Timeout responses without upstream usage remain unknown; no token refund or exact provider-billing reconciliation is claimed.

OpenRouter JSON requests use JSON-object response format with parameter-capable routing and optional reasoning disabled when requested. Other OpenAI-compatible hosts do not receive OpenRouter-only fields. Credentials and unavailable upstream capacity must still be fixed by the provider/account owner in Settings.
