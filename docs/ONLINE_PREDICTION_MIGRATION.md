# Online prediction cycle: migration plan

Decided by the user on 2026-11-02:
- Cycle host: **Cloudflare Worker**, rewritten in TypeScript. The Worker owns the schedule and every non-model stage.
- Laptop: **model inference only** (XGBoost, LightGBM, GARCH, HMM, Monte Carlo). Nothing else runs locally.
- Laptop offline: **skip the cycle and publish a stale flag**. No local-model predictions are made, and the dashboard shows the local models as offline.
- Migration: **one stage at a time, with parity checks** against the Python result on the same inputs before each switch-over.

## Current flow (Python, laptop)

`ai_agent/prediction_agent.py` runs nine stages through `ai_agent/workflow.py` (sequential, traced):

| Stage | What it does today | Where it runs after migration |
|---|---|---|
| sync | pulls daily, intraday, chain, news, chart and intel data from `/api/predictor/data/*` | Worker (reads D1 directly) |
| prepare | builds feature frames (`features.py`, `intraday.py`, `data_store.py`) | Worker (TypeScript) |
| models | runs the eight models (`run_models`, `_infer`) | **Laptop**, via inference job |
| combine | weighs model outputs (`prediction_combiner.py`) | Worker |
| enrich | news and extra features (`news.py`) | Worker |
| assemble | builds the prediction payload | Worker |
| validate | range and probability checks (`model_validator.py`) | Worker, plus laptop-side checks on model output |
| store | writes the local SQLite cache (`data_store.py`) | Worker (D1); the laptop keeps no cache |
| publish | POSTs to `/api/predictor/predictions` | Worker writes directly; the existing endpoint stays for the transition |

Training (`training.py`) and the walk-forward tests stay on the laptop because they run as separate jobs. They are not part of the cycle.

## Target flow

1. **Worker cron** (every 5 minutes, in the same slot as today) starts a cycle and stores it in a new table `prediction_cycles` with `status = PENDING`.
2. The Worker runs the sync, prepare and enrich stages, then writes an **inference job** `prediction_jobs` containing the feature inputs for each model.
3. **Laptop poller** (`ai_agent/inference_client.py`, replacing the cycle loop) claims one job at a time, runs only the model inference function, and posts the raw output back to `/api/predictor/infer/result`. Each request is HMAC-signed with `PREDICTOR_HMAC_SECRET`, as today.
4. The Worker runs combine, assemble, validate and store, then publishes, and marks the cycle `DONE`.
5. **Timeout**: if no laptop result arrives within the cycle's deadline, the cycle is marked `LAPTOP_OFFLINE`. The dashboard shows the stale flag. No predictions are invented.
6. Trader Neo, the AI pipeline and the trading rules read the same published prediction, unchanged.

## Migration steps (each step needs a parity check before the next)

1. **Inference job protocol (additive).** New D1 tables `prediction_cycles` and `prediction_jobs`, new endpoints under `/api/predictor/infer/*`, and the laptop poller. The old Python cycle keeps running. Parity: the poller reproduces the same model outputs for a recorded input set.
2. **Sync and prepare in TypeScript.** Port `features.py` and `intraday.py` to `worker/src/engine/` and check the feature values against Python on recorded data.
3. **Combine in TypeScript.** Port `prediction_combiner.py`. Check the combined output against Python on the same model outputs.
4. **Enrich, assemble and validate.** Port `news.py` (scoring only), the payload builder and `model_validator.py` rules.
5. **Store and publish.** Worker writes the prediction directly to D1. The Python publish path is turned off.
6. **Switch-over.** Turn off the Python cycle loop on the laptop. The laptop runs only the inference poller. The 5-minute scheduled task starts the poller, not the cycle.
7. **Remove dead code.** Delete the Python stage code that the Worker now owns, keeping model code and training.

## Parity rules

- Each ported stage is checked against Python on the same recorded inputs. Numeric outputs must match within a documented tolerance (for example 1e-6 for features, 1e-4 for model outputs).
- GARCH, HMM and Monte Carlo are not re-implemented in TypeScript. The laptop runs them, so their numbers do not change.
- Until a stage's parity check passes, the Python version stays live for that stage.

## Open items

- The tolerance values above need confirming.
- The 5-minute scheduled task must change from "run the cycle" to "run the poller" at step 6.
- `docs/ONLINE_PREDICTION_MIGRATION.md` supersedes the "no VPS" note in the local-prediction-engine memory, since the cycle no longer runs on the laptop. Nothing runs on a VPS.

## Status (2026-11-02)

- **Step 1, inference job protocol: done.** Migration 0055, `/api/predictor/infer/claim` and `/infer/result`, the stale-forecast notice on the AI Forecast tab, one Telegram alert per outage and one "back online" alert. Worker tests: `worker/test/infer.test.mjs` (9). Deployed.
- **Model-output parity (1e-4): passes for all eight models** (`python -m ai_agent.inference_parity`). EGARCH now uses a seeded re-implementation of its simulation (`models/garch/model.py egarch_seeded_variance`). Its first step matches arch exactly; ten-day variance is within 0.23% of arch's 20,000-path estimate. Training still uses arch.
- **Step 2, features: daily, news and intraday ports done (parity 1e-6).** Daily core: `worker/src/engine/daily-features.ts` (31 features, largest difference 1.5e-13). News: `worker/src/engine/news.ts` (headline scores exact; daily and intraday news features match). Intraday: `worker/src/engine/intraday.ts` (40 sessions of decision rows plus one live row match). Checks: `worker/test/*-parity.test.mjs`, fixtures from `ai_agent/feature_fixture.py` and `ai_agent/market_feature_fixture.py` (about 6 MB together). Earlier notes: `worker/src/engine/daily-features.ts` reproduces the 31 daily technical and option-chain features of `features.build_features`. Parity at 1e-6 against Python on 1,253 recorded sessions: largest difference 1.5e-13 (`worker/test/daily-features-parity.test.mjs`, fixture from `python -m ai_agent.feature_fixture`).
- **Step 2 still to port:** the regime features (a laptop model, so they become an inference job input). Labels and the training dataset stay on the laptop. Nothing calls the new Worker feature code yet; it is wired in at step 3.
- **Not yet built:** the laptop poller that claims jobs, the Worker cycle scheduler, and the switch-over (steps 3 to 7).
