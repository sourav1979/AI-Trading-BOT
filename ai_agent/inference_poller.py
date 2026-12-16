"""Laptop side of the online prediction cycle (docs/ONLINE_PREDICTION_MIGRATION.md, step 3).

The Worker builds a cycle's inputs and queues one inference job per local model. This process claims jobs, runs ONLY the model
inference, and posts the raw output back. Nothing else runs here: no sync, no features beyond the regime columns, no publish.

Per job:
  1. decode the JSON inputs (ai_agent/inference_job.py);
  2. add the regime columns the directional models were trained with. They come from the close series (causal Markov
     regime, ai_agent/training.regime_features), which the Worker does not compute;
  3. run the model's inference (Engine._infer, the same function the live cycle uses);
  4. post the output as strict JSON (NaN becomes null) to /api/predictor/infer/result, or the error text if it failed.

Run from the project root:  models\\.venv\\Scripts\\python -m ai_agent.inference_poller
"""
from __future__ import annotations

import logging
import math
import sys
import time
from typing import Any

import numpy as np
import pandas as pd

from .inference_job import decode_inputs
from .logging_setup import event, get_logger

log = get_logger("inference_poller")
IDLE_SECONDS = 15.0
ACTIVE_SECONDS = 0.5


def to_jsonable(v: Any) -> Any:
    """Strict-JSON form of a model output: numpy and pandas values become plain numbers, NaN and infinity become null."""
    if isinstance(v, dict):
        return {str(k): to_jsonable(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [to_jsonable(x) for x in v]
    if isinstance(v, (np.floating, float)):
        f = float(v)
        return f if math.isfinite(f) else None
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, (np.bool_,)):
        return bool(v)
    if isinstance(v, pd.Timestamp):
        return v.isoformat()
    if isinstance(v, (str, int, bool)) or v is None:
        return v
    return str(v)


def add_regime_columns(ctx: dict[str, Any], needed: list[str]) -> dict[str, Any]:
    """Adds any regime feature the model expects and the job's X row lacks, from the regime model on the close series."""
    from .training import regime_features   # imported here: the regime model is heavy and only needed for directional models

    X = ctx["X"]
    missing = [c for c in needed if c not in X.columns]
    if not missing:
        return ctx
    close = ctx["close"]
    regime = regime_features(pd.DataFrame({"close": close}))
    last = regime.index[-1]
    row = regime.loc[[last]]
    X = X.copy()
    for c in missing:
        if c in row.columns:
            X[c] = row[c].to_numpy()[0]
        else:
            X[c] = math.nan
    return {**ctx, "X": X}


def run_job(engine, job: dict[str, Any]) -> dict[str, Any]:
    name = job["model"]
    if name not in engine.models:
        raise RuntimeError(f"model {name} is not loaded on this laptop")
    ctx = decode_inputs(job["input"])
    meta = engine.models[name][1]
    ctx = add_regime_columns(ctx, list(meta["features"])) if "features" in meta else ctx
    out = engine._infer(name, ctx)
    return to_jsonable(out)


def poll_once(client, engine) -> bool:
    """Claims and runs at most one job. Returns False when there was nothing to do."""
    reply = client.post("/api/predictor/infer/claim", {})
    job = reply.get("job") if isinstance(reply, dict) else None
    if not job:
        return False
    try:
        result = run_job(engine, job)
        client.post("/api/predictor/infer/result", {"jobId": job["id"], "result": result})
        event(log, logging.INFO, "inference job answered", model=job["model"], job=job["id"])
    except Exception as e:   # a failed model is reported to the Worker; the poller keeps going
        event(log, logging.ERROR, "inference job failed", model=job.get("model"), job=job.get("id"), error=str(e))
        client.post("/api/predictor/infer/result", {"jobId": job["id"], "error": f"{type(e).__name__}: {e}"[:300]})
    return True


def main() -> int:
    from .prediction_agent import Engine
    from .worker_client import make_client

    client = make_client()
    engine = Engine(client)
    engine.load_models()
    event(log, logging.INFO, "inference poller started", models=sorted(engine.models))
    while True:
        try:
            busy = poll_once(client, engine)
        except Exception as e:   # the Worker unreachable: wait and retry
            event(log, logging.WARNING, "inference poller could not reach the Worker", error=str(e))
            busy = False
        time.sleep(ACTIVE_SECONDS if busy else IDLE_SECONDS)


if __name__ == "__main__":
    sys.exit(main())
