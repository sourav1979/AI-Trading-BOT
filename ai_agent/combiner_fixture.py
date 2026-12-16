"""Writes the parity fixture for the Worker's combiner port (worker/src/engine/combine.ts).

Runs one real cycle's inputs through the local models (read-only Worker data), then records the model outputs, the freshness,
the spot and the Python combiner's result. The Worker test checks its combiner against the same numbers.

    models\\.venv\\Scripts\\python -m ai_agent.combiner_fixture worker\\test\\fixtures\\combiner-parity.json
"""
from __future__ import annotations

import json
import sys
from datetime import datetime
from pathlib import Path

from .inference_poller import to_jsonable
from .prediction_agent import Engine
from .prediction_combiner import combine
from .workflow import Cycle


def build() -> dict:
    from .worker_client import make_client

    engine = Engine(make_client())
    engine.load_models()
    ctx = Cycle(run_id="fixture", trigger="MANUAL", slot=datetime.now(), t0=0.0)
    engine._n_sync(ctx)
    engine._n_prepare(ctx)
    outputs = engine.run_models(ctx.v["mctx"])
    fresh = ctx.v["fresh"]
    spot = ctx.v["spot"]
    combined = combine(outputs, fresh, spot)
    # The live cycle may have no reliable horizon. The second case marks both directional models as beating the baseline
    # (synthetic walk-forward metrics, labelled as such) so the reliable path is checked against Python as well.
    from .config import HORIZONS
    import copy
    synthetic = copy.deepcopy(outputs)
    for i, name in enumerate(("xgboost", "lightgbm")):
        wf = synthetic[name]["meta"].setdefault("walkforward", {})
        for h in HORIZONS:
            wf[str(h)] = {**(wf.get(str(h)) or {}), "beats_baseline": True, "skill_vs_baseline": 0.05 + 0.01 * i,
                          "skill_test": {"mean_gain": 0.01 + 0.004 * i + 0.001 * h}}
    return {
        "spot": spot,
        "freshness": {"missing": list(fresh.get("missing", [])), "market_open": bool(fresh.get("market_open"))},
        "cases": [
            {"name": "live", "outputs": to_jsonable(outputs), "expected": to_jsonable(combined)},
            {"name": "synthetic-reliable", "outputs": to_jsonable(synthetic), "expected": to_jsonable(combine(synthetic, fresh, spot))},
        ],
    }


def main(argv: list[str]) -> int:
    out = Path(argv[0]) if argv else Path("worker/test/fixtures/combiner-parity.json")
    out.parent.mkdir(parents=True, exist_ok=True)
    payload = build()
    out.write_text(json.dumps(payload, separators=(",", ":"), allow_nan=False), encoding="utf-8")
    print(f"wrote {out} ({len(payload['cases'])} cases, missing {payload['freshness']['missing']})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
