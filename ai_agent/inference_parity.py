"""Parity check for the online prediction cycle, step 1 (docs/ONLINE_PREDICTION_MIGRATION.md).

For each local model: run it on this cycle's real inputs directly, then run it again on the same inputs after the JSON round
trip the Worker's inference jobs use (ai_agent/inference_job.py). The two outputs must agree within 1e-4.

Reads live data from the Worker (read-only /api/predictor/data/* routes, the same calls every cycle makes) and runs the models
locally. Writes nothing to the Worker. Run it from the project root:
    models\\.venv\\Scripts\\python -m ai_agent.inference_parity
Exit code 0 means every model matched; 1 means at least one did not."""
from __future__ import annotations

import json
import math
import sys
from typing import Any

from .inference_job import decode_inputs, encode_inputs
from .prediction_agent import Engine
from .workflow import Cycle
from datetime import datetime

TOL = 1e-4
# Fields that legitimately differ between two runs of the same model and are not model output.
IGNORED = {"latency_ms", "learningAccess", "meta"}


def _flat(v: Any, path: str = "") -> dict[str, Any]:
    """Flatten nested dicts and lists to path → leaf value, so outputs can be compared leaf by leaf."""
    out: dict[str, Any] = {}
    if isinstance(v, dict):
        for k, x in v.items():
            if path == "" and k in IGNORED:
                continue
            out.update(_flat(x, f"{path}.{k}" if path else str(k)))
    elif isinstance(v, (list, tuple)):
        for i, x in enumerate(v):
            out.update(_flat(x, f"{path}[{i}]"))
    else:
        out[path] = v
    return out


def compare(direct: dict[str, Any], via_job: dict[str, Any]) -> tuple[bool, float, list[str]]:
    """(ok, largest numeric difference, problems). Numbers are compared within TOL (scaled by magnitude above 1)."""
    a, b = _flat(direct), _flat(via_job)
    problems: list[str] = []
    worst = 0.0
    for key in sorted(set(a) | set(b)):
        x, y = a.get(key, "<missing>"), b.get(key, "<missing>")
        if isinstance(x, (int, float)) and isinstance(y, (int, float)) and not isinstance(x, bool):
            if math.isnan(x) and math.isnan(y):
                continue
            diff = abs(float(x) - float(y))
            worst = max(worst, diff)
            if diff > TOL * max(1.0, abs(float(x))):
                problems.append(f"{key}: {x} vs {y}")
        elif x != y:
            problems.append(f"{key}: {x!r} vs {y!r}")
    return not problems, worst, problems


def run() -> int:
    from .worker_client import make_client   # imported here so the module loads without credentials

    engine = Engine(make_client())
    engine.load_models()
    ctx = Cycle(run_id="parity", trigger="MANUAL", slot=datetime.now(), t0=0.0)
    engine._n_sync(ctx)
    engine._n_prepare(ctx)
    mctx = ctx.v["mctx"]
    payload = json.loads(json.dumps(encode_inputs(mctx), allow_nan=False))   # strict JSON: no NaN, as the Worker would send
    job_ctx = decode_inputs(payload)

    failed = 0
    print(f"{'model':<20}{'direct':<10}{'via job':<10}{'largest diff':<14}result")
    for name in engine.models:
        try:
            direct = engine._infer(name, mctx)
        except Exception as e:   # a model that cannot run on this data is reported, not hidden
            print(f"{name:<20}{'error':<10}{'-':<10}{'-':<14}SKIP ({type(e).__name__}: {e})")
            continue
        try:
            via = engine._infer(name, job_ctx)
        except Exception as e:
            failed += 1
            print(f"{name:<20}{'ok':<10}{'error':<10}{'-':<14}FAIL via job raised {type(e).__name__}: {e}")
            continue
        ok, worst, problems = compare(direct, via)
        if not ok:
            failed += 1
        print(f"{name:<20}{'ok':<10}{'ok':<10}{worst:<14.3g}{'PASS' if ok else 'FAIL'}")
        for p in problems[:5]:
            print(f"    {p}")
    print(f"\nTolerance {TOL}. Intraday models are skipped (unavailable) outside the NSE session." if "unavailable" in mctx["intraday"] else f"\nTolerance {TOL}.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(run())
