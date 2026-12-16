---
name: market-prediction-workflow
description: Use when building, changing or reviewing market prediction code in the trading bot (local forecasts, prediction combiner, inference jobs, backtests). Keeps predictions advisory, prevents look-ahead bias, and keeps the risk rules in charge.
---

# Market prediction workflow

Key files: `ai_agent/prediction_agent.py`, `ai_agent/prediction_combiner.py`, `ai_agent/inference_job.py`, `ai_agent/inference_poller.py`, `ai_agent/evaluation.py`, `worker/src/routes/predictor.ts`. Design notes: `docs/ONLINE_PREDICTION_MIGRATION.md`, `docs/AI_ORCHESTRATION_DESIGN.md`.

## Rules
- A prediction is advisory to the AI only. It cannot loosen a risk rule, raise the lot cap, or override NO_TRADE from the gap or exhaustion checks.
- Forecasts are signed with the local `PREDICTOR_HMAC_SECRET`. Verify the signature before use. Never log or store the secret in code or `.env`.
- No look-ahead: features and labels for a timestamp must use only data available at that time. Check every rolling window and join.
- Train, validate and test on separate time ranges. Never shuffle time series.
- Report accuracy with a baseline (for example, always-flat or last-value). A model that does not beat the baseline is not used.

## Steps for a change
1. Identify the input data and its timestamps. Confirm no future data is used.
2. Run the existing evaluation (`ai_agent/evaluation.py`) on an out-of-sample period.
3. Compare against the baseline and report the difference, cost and slippage excluded or included, stated clearly.
4. Feed the result into the combiner as one vote, not as a decision.

## Do not
- Use exchange web pages as data. Use Bhavcopy, broker APIs via the VPS gateway, or NSE MCP tools only.
- Promise returns. Report results with their limits and sample size.
