---
name: local-prediction-advisor
description: Use when an AI agent needs to read or weigh forecasts from the local laptop prediction engine (ai_agent/ and models/). Forecasts are advisory only and never replace the risk rules.
---

# Local prediction advisor

Project memory: the local prediction engine runs on the laptop with its own `PREDICTOR_HMAC_SECRET`. Its forecasts are advisory to the AI only. There is no VPS component.

## Steps
1. Read the forecast through the existing predictor route (`worker/src/routes/predictor.ts`) or the local outputs in `ai_agent/prediction_agent.py` and `ai_agent/prediction_combiner.py`. Verify the HMAC signature before using any forecast.
2. Treat the forecast as one input among the agent votes. Report its confidence, horizon and the model that produced it.
3. If the forecast is stale or its signature fails, drop it and say so. Do not use it.

## Limits
- A forecast can never loosen a risk rule, raise the lot cap or override a NO_TRADE from the gap or exhaustion checks (see `gap-and-exhaustion-check`).
- Never store the HMAC secret in code, logs or `.env`.
- Do not send forecasts to the VPS.

## Output
Forecast value, confidence, horizon, model name, signature status, and how it counted in the vote.
