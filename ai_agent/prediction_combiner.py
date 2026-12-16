"""Combines the individual model outputs into one forecast.

Direction, per horizon:
  • a directional model is ELIGIBLE only if it is healthy, its output validated, and its walk-forward log-loss beat
    the climatology baseline significantly (beats_baseline);
  • eligible models are averaged with weights ∝ their out-of-sample log-loss gain over the baseline;
  • no eligible model → that horizon is NO_RELIABLE_PREDICTION (raw model probabilities are still shown, labelled
    unvalidated). Missing models are listed, never imputed.
Volatility/range comes from GARCH and EGARCH (the one with lower walk-forward σ-RMSE leads); the regime from the
Markov-switching model; Monte Carlo is reported separately as simulated, not observed, probabilities.
Horizon "0" (today: now → session close) comes from the intraday XGBoost/LightGBM models under the same rules; it is
context next to the daily headline, which stays the configured primary horizon."""
from __future__ import annotations

from typing import Any

import math

from .config import HORIZONS, settings

DIRECTIONAL = ("xgboost", "lightgbm")
INTRADAY = {"xgboost_intraday": "xgboost", "lightgbm_intraday": "lightgbm"}   # model → name shown for horizon 0
Z = {"68": 1.0, "95": 1.96}
VOL = ("garch", "egarch")


def _wf(meta: dict[str, Any] | None, h: int) -> dict[str, Any]:
    wf = (meta or {}).get("walkforward") or {}
    return wf.get(str(h)) or wf.get(h) or {}


def _argmax(p: dict[str, float]) -> str:
    return max(p, key=p.get)


def combine(outputs: dict[str, dict[str, Any]], freshness: dict[str, Any], spot: float | None) -> dict[str, Any]:
    """outputs[name] = {"ok": bool, "health": str, "error": str|None, "version": str, "meta": dict, "result": ...}"""
    cfg = settings("combiner")
    ok = {n: o for n, o in outputs.items() if o.get("ok") and o.get("health") not in ("ACCURACY_DROP", "VALIDATING")}
    missing_models = sorted(n for n in outputs if n not in ok)
    data_missing = list(freshness.get("missing", []))
    daily_stale = any(k in data_missing for k in ("nifty_daily", "vix_daily"))

    horizons: dict[str, Any] = {}
    for h in HORIZONS:
        raw = {n: ok[n]["result"][h] for n in DIRECTIONAL if n in ok and h in ok[n]["result"]}
        metas = {n: ok[n]["meta"] for n in raw}
        horizons[str(h)] = _direction(raw, metas, h, "daily NIFTY/VIX data is stale" if daily_stale else None)
    horizons["0"] = _today(ok, outputs, data_missing)

    # Volatility and ranges.
    vol: dict[str, Any] = {}
    for n in VOL:
        if n in ok:
            vol[n] = {"by_horizon": ok[n]["result"], "walkforward": {str(h): {k: _wf(ok[n]["meta"], h).get(k) for k in ("coverage68", "coverage95", "vol_rmse", "baseline_vol_rmse", "beats_baseline")} for h in HORIZONS}}
    lead = None
    if vol:
        lead = min(vol, key=lambda n: sum(_wf(ok[n]["meta"], h).get("vol_rmse") or 9e9 for h in HORIZONS))
        vol["lead_model"] = lead
        for h in HORIZONS:
            if h in ok[lead]["result"]:
                horizons[str(h)]["expected_range"] = ok[lead]["result"][h]
        left = horizons["0"].get("minutes_left")
        if left and spot:   # today's range: the 1-day σ scaled to the time left in the session
            sd = ok[lead]["result"][1]["sigma_pct"] / 100 * math.sqrt(left / 375)
            horizons["0"]["expected_range"] = {"sigma_pct": round(sd * 100, 3), "expected_move_pts": round(spot * (math.exp(sd) - 1), 1),
                                               **{f"range{k}": [round(spot * math.exp(-z * sd), 1), round(spot * math.exp(z * sd), 1)] for k, z in Z.items()}}
    if "monte_carlo" in ok:
        vol["monte_carlo"] = {"simulated": True, **ok["monte_carlo"]["result"],
                              "walkforward": {str(h): _wf(ok["monte_carlo"]["meta"], h) for h in HORIZONS}}

    regime = ok["hmm"]["result"] if "hmm" in ok else None

    order = [cfg["primary_horizon"], *[h for h in cfg["fallback_order"] if h != cfg["primary_horizon"]]]
    head = next((h for h in order if horizons[str(h)].get("reliable")), None)
    primary = head or cfg["primary_horizon"]
    outlook = horizons[str(head)]["outlook"] if head else "NO_RELIABLE_PREDICTION"
    degraded_models = sorted(n for n, o in outputs.items() if o.get("ok") and o.get("health") not in ("HEALTHY", None))
    daily_missing = [n for n in missing_models if n not in INTRADAY]   # today's models don't degrade the daily headline
    status = "NO_RELIABLE_PREDICTION" if not head else "DEGRADED" if (daily_missing or data_missing_affecting(data_missing) or degraded_models) else "OK"

    factors = []
    if head:
        for n in horizons[str(head)]["weights"]:
            factors.extend({"model": n, **f} for f in ok[n].get("importance", {}).get(head, []))
    if regime:
        factors.append({"model": "hmm", "feature": "regime", "value": regime["regime"]})
    if lead:
        factors.append({"model": lead, "feature": f"{primary}d sigma %", "value": ok[lead]["result"][primary]["sigma_pct"]})

    return {
        "outlook": outlook, "status": status, "primary_horizon": primary, "horizons": horizons, "volatility": vol or None,
        "regime": regime["regime"] if regime else None, "regime_detail": regime, "factors": factors,
        "missing_models": missing_models, "degraded_models": degraded_models, "spot": spot,
    }


def _direction(raw: dict[str, dict[str, float]], metas: dict[str, dict], h: int, stale: str | None) -> dict[str, Any]:
    """Combined direction for one horizon from the models' raw probabilities (keyed by display name)."""
    weights = {}
    for n in raw:
        m = _wf(metas[n], h)
        gain = (m.get("skill_test") or {}).get("mean_gain", 0.0)
        if m.get("beats_baseline") and isinstance(gain, (int, float)) and math.isfinite(gain) and gain > 0:
            weights[n] = gain
    entry: dict[str, Any] = {"model_probabilities": raw}
    if len(raw) >= 2:
        tops = {n: _argmax(p) for n, p in raw.items()}
        entry["agreement"] = "AGREE" if len(set(tops.values())) == 1 else "DISAGREE"
        entry["model_tops"] = tops
        entry["max_prob_gap"] = round(max(abs(raw["xgboost"][k] - raw["lightgbm"][k]) for k in raw["xgboost"]), 4) if {"xgboost", "lightgbm"} <= raw.keys() else None
    if weights and not stale:
        total = sum(weights.values())
        probs = {k: round(sum(raw[n][k] * w for n, w in weights.items()) / total, 4) for k in ("bearish", "sideways", "bullish")}
        s = sum(probs.values())
        probs = {k: round(v / s, 4) for k, v in probs.items()}
        entry.update({
            "reliable": True, "outlook": _argmax(probs).upper(), "probabilities": probs,
            "weights": {n: round(w / total, 3) for n, w in weights.items()},
            "skill_vs_baseline": {n: _wf(metas[n], h).get("skill_vs_baseline") for n in weights},
        })
    else:
        reason = (stale if stale and weights else
                  "no directional model beat the naive baseline significantly in walk-forward tests" if raw else "no directional model available")
        entry.update({"reliable": False, "outlook": "NO_RELIABLE_PREDICTION", "reason": reason})
    return entry


def _today(ok: dict[str, dict[str, Any]], outputs: dict[str, dict[str, Any]], data_missing: list[str]) -> dict[str, Any]:
    """Horizon 0: now → today's close, from the intraday models (absent outside the session window)."""
    live = {n: o for n, o in ok.items() if n in INTRADAY and o.get("result")}
    if not live:
        notes = [o.get("note") for n, o in outputs.items() if n in INTRADAY and o.get("note")]
        validating = any(n in outputs and outputs[n].get("health") == "VALIDATING" for n in INTRADAY)
        reason = notes[0] if notes else "intraday models awaiting live validation" if validating else "today's intraday models are not trained yet" if not any(n in outputs and outputs[n].get("ok") for n in INTRADAY) else "no intraday model output"
        return {"model_probabilities": {}, "reliable": False, "outlook": "NO_RELIABLE_PREDICTION", "reason": reason, "today": True}
    raw = {INTRADAY[n]: o["result"][0] for n, o in live.items()}
    metas = {INTRADAY[n]: o["meta"] for n, o in live.items()}
    entry = _direction(raw, metas, 0, "live 1-minute data is stale" if "nifty_live" in data_missing else None)
    first = next(iter(live.values()))
    entry.update({"today": True, "anchor": first.get("anchor"), "minutes_left": first.get("minutes_left")})
    return entry


def data_missing_affecting(missing: list[str]) -> bool:
    """Global markets are context only, and intraday feeds only affect the range anchor — they don't degrade direction."""
    return any(k in missing for k in ("nifty_daily", "vix_daily", "option_chain_eod"))
