"""JSON encoding of one cycle's model inputs for the Worker's inference jobs (docs/ONLINE_PREDICTION_MIGRATION.md, step 1).

The Worker queues one job per model with this payload; the laptop decodes it and runs the model. Round-trip rules:
- floats are written with Python's repr, so a float survives JSON exactly;
- NaN and infinity become null and come back as NaN (JSON has no NaN);
- timestamps are ISO strings and come back as pandas Timestamps.
The directional and intraday models only read the latest feature row, so only that row is sent for X."""
from __future__ import annotations

import math
from typing import Any

import pandas as pd


def _num(v: Any) -> float | None:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _row(X: pd.DataFrame) -> dict[str, Any]:
    last = X.iloc[-1]
    return {"index": pd.Timestamp(X.index[-1]).isoformat(), "columns": [str(c) for c in X.columns],
            "values": [_num(last[c]) for c in X.columns]}


def _frame(row: dict[str, Any]) -> pd.DataFrame:
    X = pd.DataFrame([[math.nan if v is None else v for v in row["values"]]], columns=row["columns"],
                     index=pd.DatetimeIndex([pd.Timestamp(row["index"])]))
    return X


def encode_inputs(mctx: dict[str, Any]) -> dict[str, Any]:
    """The model inputs of one cycle (prediction_agent._n_prepare's mctx) as a JSON-safe dict."""
    close = mctx["close"]
    intraday = mctx["intraday"]
    if intraday.get("unavailable"):
        live: dict[str, Any] = {"unavailable": str(intraday["unavailable"])}
    else:
        live = {"X": _row(intraday["X"]), "p": _num(intraday["p"]), "minutes_left": _num(intraday["minutes_left"]), "t": str(intraday["t"])}
    return {
        "X": _row(mctx["X"]),
        "close": {"index": [pd.Timestamp(i).isoformat() for i in close.index], "values": [_num(v) for v in close.values]},
        "spot": _num(mctx["spot"]),
        "as_of": str(mctx["as_of"]),
        "intraday": live,
    }


def decode_inputs(payload: dict[str, Any]) -> dict[str, Any]:
    """The inverse of encode_inputs: the same keys the models read (X, close, spot, as_of, intraday)."""
    close = payload["close"]
    series = pd.Series([math.nan if v is None else v for v in close["values"]], index=pd.DatetimeIndex([pd.Timestamp(i) for i in close["index"]]), dtype=float)
    live = payload["intraday"]
    if live.get("unavailable"):
        intraday: dict[str, Any] = {"unavailable": live["unavailable"]}
    else:
        intraday = {"X": _frame(live["X"]), "p": math.nan if live["p"] is None else live["p"],
                    "minutes_left": math.nan if live["minutes_left"] is None else live["minutes_left"], "t": live["t"]}
    return {"X": _frame(payload["X"]), "close": series, "spot": math.nan if payload["spot"] is None else payload["spot"],
            "as_of": payload["as_of"], "intraday": intraday}
