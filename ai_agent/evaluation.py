"""Live accuracy: every model output is stored locally (one row per model, horizon and as-of session — intraday
re-runs on the same completed session replace it) and judged once the horizon has elapsed, using the same label
rule as training. Results go to D1 as period 'live30d'; a model whose live accuracy falls well below its
walk-forward accuracy is flagged ACCURACY_DROP and excluded from the combined forecast. Today's (0d) outputs are
kept per decision time (as_of 'YYYY-MM-DDTHH:MM', horizon 0) and judged against that session's official close."""
from __future__ import annotations

import logging
import math
from datetime import datetime, timedelta
from typing import Any

import numpy as np
import pandas as pd

from models import registry

from . import state
from .config import HORIZONS, now_ist, settings
from .logging_setup import event, get_logger
from .model_validator import EPS, accuracy_deteriorated, multiclass_brier

log = get_logger("prediction")
health_log = get_logger("model_health")
CLASS_IDX = {"bearish": 0, "sideways": 1, "bullish": 2}
DIRECTIONAL_MODELS = ("xgboost", "lightgbm", "xgboost_intraday", "lightgbm_intraday")
INTRADAY_MODELS = ("xgboost_intraday", "lightgbm_intraday")


def ensure_tables(con) -> None:
    con.executescript("""
        CREATE TABLE IF NOT EXISTS model_outputs (as_of TEXT, model TEXT, horizon INTEGER, created_at TEXT, version TEXT,
            p_bear REAL, p_side REAL, p_bull REAL, sigma_pct REAL, lo95 REAL, hi95 REAL, anchor REAL, latency_ms REAL,
            PRIMARY KEY (as_of, model, horizon));
        CREATE TABLE IF NOT EXISTS predictions_local (id TEXT PRIMARY KEY, created_at TEXT, payload TEXT, sent INTEGER DEFAULT 0, error TEXT);
    """)


def record_outputs(con, as_of: str, outputs: dict[str, dict[str, Any]], now: datetime | None = None) -> None:
    now = now or now_ist()
    created = now.isoformat(timespec="seconds")
    rows = []
    for name, o in outputs.items():
        if not o.get("ok"):
            continue
        res = o["result"]
        if name in INTRADAY_MODELS:
            if res:
                p = res[0]
                rows.append((now.strftime("%Y-%m-%dT%H:%M"), name, 0, created, o["version"], p["bearish"], p["sideways"], p["bullish"],
                             None, None, None, o.get("anchor"), o.get("latency_ms")))
            continue
        for h in HORIZONS:
            if name in ("xgboost", "lightgbm") and h in res:
                p = res[h]
                rows.append((as_of, name, h, created, o["version"], p["bearish"], p["sideways"], p["bullish"], None, None, None, None, o.get("latency_ms")))
            elif name in ("garch", "egarch") and h in res:
                r = res[h]
                rows.append((as_of, name, h, created, o["version"], None, None, None, r["sigma_pct"], r["range95"][0], r["range95"][1], o.get("anchor"), o.get("latency_ms")))
    con.executemany("INSERT OR REPLACE INTO model_outputs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", rows)
    con.commit()


def evaluate(store, client=None) -> dict[str, Any]:
    con = store.con
    ensure_tables(con)
    nifty = store.daily("NIFTY")
    if len(nifty) < 30:
        return {"judged": 0}
    close = nifty["close"]
    rv20 = np.log(close).diff().rolling(20).std()
    k = settings("labels")["sideways_k"]
    dates = list(close.index)
    pos = {d.date().isoformat(): i for i, d in enumerate(dates)}
    since = (now_ist().date() - timedelta(days=45)).isoformat()
    df = pd.read_sql_query("SELECT * FROM model_outputs WHERE as_of >= ?", con, params=(since,))
    mcfg = settings("monitor")
    today = now_ist().strftime("%Y-%m-%d")
    metrics, summary = [], {}
    production = {name: entry.get("production") for name, entry in registry.read_registry().items()}
    for (model, h), g in df.groupby(["model", "horizon"]):
        # Walk-forward belongs to the promoted artifact. Older forecasts must not
        # determine the health of a different production version.
        g = g[g["version"] == production.get(model)]
        judged = []
        for _, r in g.iterrows():
            if h == 0:   # today's model: price at the decision time → that session's close, band scaled to the time left
                day, hm = str(r["as_of"])[:10], str(r["as_of"])[11:16]
                i = pos.get(day)
                session_over = day < today or now_ist().hour * 60 + now_ist().minute >= 15 * 60 + 45
                if i is None or i < 1 or pd.isna(r["anchor"]) or not session_over:
                    continue   # close not known yet
                left = max(15 * 60 + 30 - (int(hm[:2]) * 60 + int(hm[3:])), 1)
                ret = math.log(close.iloc[i] / r["anchor"])
                band = k * rv20.iloc[i - 1] * math.sqrt(left / 375)
            else:
                i = pos.get(r["as_of"])
                if i is None or i + h >= len(dates):
                    continue   # outcome not known yet
                ret = math.log(close.iloc[i + h] / close.iloc[i])
                band = k * rv20.iloc[i] * math.sqrt(h)
            label = 2 if ret > band else 0 if ret < -band else 1
            judged.append((r, label, ret))
        if not judged:
            continue
        row: dict[str, Any] = {"model": model, "horizon": int(h), "period": "live30d", "model_version": judged[-1][0]["version"], "n": len(judged),
                               "detail": {"latency_ms_avg": round(float(np.nanmean([j[0]["latency_ms"] or np.nan for j in judged])), 1)}}
        if model in DIRECTIONAL_MODELS:
            p = np.array([[j[0]["p_bear"], j[0]["p_side"], j[0]["p_bull"]] for j in judged], dtype=float)
            y = np.array([j[1] for j in judged])
            hits = (p.argmax(axis=1) == y).astype(int).tolist()
            row.update({"accuracy": round(float(np.mean(hits)), 4), "brier": round(multiclass_brier(y, p), 4),
                        "log_loss": round(float(-np.mean(np.log(np.clip(p[np.arange(len(y)), y], EPS, 1)))), 4)})
            wf_acc = _wf_accuracy(model, int(h))
            if model in INTRADAY_MODELS:
                by_session: dict[str, list[int]] = {}
                for j, hit in zip(judged, hits):
                    by_session.setdefault(str(j[0]["as_of"])[:10], []).append(hit)
                sessions = len(by_session)
                recent_days = sorted(by_session)[-mcfg["accuracy_min_sessions"]:]
                monitored_acc = float(np.mean([np.mean(by_session[day]) for day in recent_days]))
                dropped = (sessions >= mcfg["accuracy_min_sessions"] and wf_acc is not None
                           and monitored_acc < wf_acc - mcfg["accuracy_drop"])
            else:
                sessions = len(hits)
                monitored_acc = float(np.mean(hits[-mcfg["accuracy_window"]:]))
                dropped = accuracy_deteriorated(hits, wf_acc, mcfg["accuracy_window"], mcfg["accuracy_drop"])
            summary[f"{model}:{h}"] = {"n": len(hits), "sessions": sessions, "version": production.get(model),
                                      "live_accuracy": row["accuracy"], "monitored_accuracy": round(monitored_acc, 4),
                                      "walkforward_accuracy": wf_acc, "deteriorated": dropped}
        else:
            inside = [1 if j[0]["lo95"] <= j[0]["anchor"] * math.exp(j[2]) <= j[0]["hi95"] else 0 for j in judged if j[0]["anchor"]]
            err = [j[0]["sigma_pct"] - abs(j[2]) * 100 * math.sqrt(math.pi / 2) for j in judged]
            row.update({"range_coverage": round(float(np.mean(inside)), 4) if inside else None, "vol_error": round(float(np.sqrt(np.mean(np.square(err)))), 4)})
        metrics.append(row)

    for model in DIRECTIONAL_MODELS:
        dropped = [k2 for k2, v in summary.items() if k2.startswith(model + ":") and v["deteriorated"]]
        cur = state.read().get("models", {}).get(model, {}).get("status")
        if dropped:
            state.set_model_health(model, "ACCURACY_DROP", f"live accuracy fell ≥{mcfg['accuracy_drop']:.0%} below walk-forward at {', '.join(dropped)}")
            event(health_log, logging.WARNING, "accuracy deteriorated", model=model, horizons=dropped, detail={k2: summary[k2] for k2 in dropped})
        elif cur in ("ACCURACY_DROP", "VALIDATING") and any(k2.startswith(model + ":") and v["sessions"] >= (mcfg["accuracy_min_sessions"] if model in INTRADAY_MODELS else mcfg["accuracy_window"])
                                              for k2, v in summary.items()):
            state.set_model_health(model, "HEALTHY", "live accuracy back within tolerance")
    if client is not None and metrics:
        client.post("/api/predictor/metrics", {"rows": metrics})
    state.stamp("last_evaluation")
    event(log, logging.INFO, "evaluation done", judged_groups=len(metrics), summary=summary)
    return {"judged": len(metrics), "summary": summary}


def _wf_accuracy(model: str, h: int) -> float | None:
    meta = registry.read_registry().get(model, {}).get("meta") or {}
    wf = meta.get("walkforward") or {}
    return (wf.get(str(h)) or wf.get(h) or {}).get("accuracy")
