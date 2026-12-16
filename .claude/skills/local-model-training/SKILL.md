---
name: local-model-training
description: Use when training, validating, or evaluating the local models in models/ and ai_agent/ (GARCH, EGARCH and other local models) on the laptop. Covers the venv, pinned requirements, validation gates and what must never be changed.
---

# Local model training and validation

Environment: the laptop venv at `models\.venv`. Pinned dependencies are in `requirements.txt` (numpy, pandas, arch, xgboost, lightgbm, statsmodels, langgraph, langchain). Install with `models\.venv\Scripts\python -m pip install -r requirements.txt`.

Key files: `ai_agent/training.py`, `ai_agent/evaluation.py`, `ai_agent/model_validator.py`, `models/garch/model.py`, `ai_agent/feature_fixture.py` and `ai_agent/tests/test_egarch_seeded.py`.

## Steps
1. Use a fixed random seed and record it. Tests use seeded fixtures.
2. Train on a fixed historical window. Save the window dates with the model.
3. Validate on a later, unseen window with `model_validator.py`. Record the metric and the baseline.
4. Only promote a model if it beats the baseline on the validation window and passes its unit tests (`ai_agent/tests/`).
5. Keep the previous model file so you can roll back.

## Rules
- Never change trading limits, risk rules or the lot cap from a training script.
- Never put API keys or the HMAC secret in model files or logs.
- Models are advisory. Their outputs feed the prediction combiner, not orders.
- Do not install packages outside `requirements.txt` without recording them there.

## Output
Model name, training window, validation window, metric, baseline metric, test result, rollback file path.
