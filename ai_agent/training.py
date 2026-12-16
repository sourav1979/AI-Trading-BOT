"""Training, walk-forward validation and promotion.

Promotion rule (never replace a validated production model with an untested one):
  1. a candidate is trained only on data available now and evaluated by chronological walk-forward;
  2. its output on the latest row must pass validation;
  3. directional: mean out-of-sample log-loss across horizons ≤ production's + promotion_tolerance;
     volatility: mean σ-RMSE ≤ production's × 1.02; Monte Carlo: 90%-interval coverage error ≤ production's + 0.01;
     regime: the high-volatility regime must be followed by higher realised σ out of sample;
  4. otherwise production stays and the rejection is recorded in the registry and logs."""
from __future__ import annotations

import logging
import math
import time
from typing import Any, Callable

import numpy as np
import pandas as pd

from models import directional, registry
from models import intraday as intraday_models
from models.garch import model as garch
from models.hmm import model as hmm
from models.lightgbm import model as lgbm
from models.monte_carlo import model as mc
from models.xgboost import model as xgbm

from . import news as news_mod
from . import state
from .config import CACHE_DIR, HORIZONS, now_ist, settings
from . import intraday
from .features import dataset
from .logging_setup import event, get_logger
from .model_validator import InvalidOutput, validate_probs, validate_sigma

log = get_logger("ai_agent")

DIRECTIONAL = {"xgboost": xgbm, "lightgbm": lgbm}
INTRADAY = {"xgboost_intraday": xgbm, "lightgbm_intraday": lgbm}   # today's (0d) models, horizon 0
VOLATILITY = {"garch": "garch", "egarch": "egarch"}   # name → arch kind
ORDER = ["hmm", "xgboost", "lightgbm", "garch", "egarch", "monte_carlo", "xgboost_intraday", "lightgbm_intraday"]   # regime first: it is a directional feature
REGIME_CACHE = CACHE_DIR / "regime_features.pkl"


def regime_features(nifty: pd.DataFrame) -> pd.DataFrame:
    """Causal regime probabilities, cached per (last date, rows) because re-estimating takes a while."""
    key = f"{nifty.index[-1].date()}|{len(nifty)}|v{hmm.LABEL_VERSION}|{sorted(settings('regime').items())}"
    try:
        cached = pd.read_pickle(REGIME_CACHE)
        if cached.attrs.get("key") == key:
            return cached
    except (OSError, ValueError, AttributeError, EOFError):
        pass
    feats = hmm.causal_features(nifty)
    feats.attrs["key"] = key
    REGIME_CACHE.parent.mkdir(parents=True, exist_ok=True)
    feats.to_pickle(REGIME_CACHE)
    return feats


EXTRA_FEATURES: list[Callable[[pd.DataFrame], pd.DataFrame]] = [regime_features]


def extra_features(nifty: pd.DataFrame, store=None) -> pd.DataFrame | None:
    """Regime features, plus headline sentiment per session when a store is given (missing → NaN, never invented)."""
    frames = []
    if store is not None:
        try:
            news, start = store.news()
            frames.append(news_mod.daily_features(news, nifty.index, start))
        except Exception as e:
            event(log, logging.ERROR, "news features failed", error=str(e))
            state.push_error("features.news", str(e))
    for fn in EXTRA_FEATURES:
        try:
            frames.append(fn(nifty))
        except Exception as e:   # a failed regime model leaves the features missing (NaN), never invented
            event(log, logging.ERROR, "extra features failed", feature=fn.__name__, error=str(e))
            state.push_error(f"features.{fn.__name__}", str(e))
    if not frames:
        return None
    out = frames[0]
    for f in frames[1:]:
        out = out.join(f, how="outer")
    return out


def wf_at(meta: dict[str, Any], h: int) -> dict[str, Any]:
    """Walk-forward metrics for horizon h (keys are strings once the registry has been through JSON)."""
    wf = meta.get("walkforward") or {}
    return wf.get(str(h)) or wf.get(h) or {}


def _mean(xs) -> float:
    xs = [x for x in xs if x is not None and math.isfinite(x)]
    return float(np.mean(xs)) if xs else math.inf


def metric_rows(model: str, version: str, wf: dict[Any, dict[str, Any]]) -> list[dict[str, Any]]:
    rows = []
    for h, m in wf.items():
        if not m.get("n"):
            continue
        rows.append({
            "model": model, "horizon": int(h), "period": "walkforward", "model_version": version, "n": int(m["n"]),
            "accuracy": m.get("accuracy"), "balanced_accuracy": m.get("balanced_accuracy"), "brier": m.get("brier", m.get("p_up_brier")),
            "log_loss": m.get("log_loss"), "baseline_log_loss": m.get("baseline_log_loss"), "beats_baseline": bool(m.get("beats_baseline")),
            "vol_error": m.get("vol_rmse"), "range_coverage": m.get("coverage95", m.get("coverage90")),
            "detail": {k: m[k] for k in ("baseline_accuracy", "momentum_accuracy", "skill_vs_baseline", "skill_test", "coverage68", "coverage90",
                                         "baseline_vol_rmse", "baseline_brier", "test_start", "test_end", "calibration") if k in m},
        })
    return rows


def _save_candidate(store, name, version, models, meta):
    meta["learningAccess"] = store.learning.provenance()
    registry.save_candidate(name, version, models, meta)


def train_directional(name: str, store) -> dict[str, Any]:
    mod = DIRECTIONAL[name]
    nifty, vix, chain = store.daily("NIFTY"), store.daily("INDIAVIX"), store.chain()
    X, Y, R = dataset(nifty, vix, chain, extra_features(nifty, store))
    version = registry.new_version(name)
    t0 = time.perf_counter()
    wf = directional.walk_forward(mod.make, X, Y, R)
    models = directional.fit_production(mod.make, X, Y)
    for h, p in directional.predict(models, X.iloc[[-1]]).items():
        validate_probs(p, f"{name} h={h}")
    meta = {"version": version, "trained_at": now_ist().isoformat(timespec="seconds"), "data_start": str(X.index[0].date()),
            "data_end": str(X.index[-1].date()), "rows": len(X), "features": list(X.columns), "params": mod.PARAMS,
            "labels": settings("labels"), "walkforward": wf, "train_seconds": round(time.perf_counter() - t0, 1)}
    _save_candidate(store, name, version, models, meta)
    return _decide(name, version, meta, _mean([wf[h].get("log_loss") for h in HORIZONS]), "log_loss",
                   lambda limit: limit + settings("training")["promotion_tolerance"])


def train_intraday(name: str, store) -> dict[str, Any]:
    mod = INTRADAY[name]
    bars, nifty, vix = store.intraday("NIFTY"), store.daily("NIFTY"), store.daily("INDIAVIX")
    X, y, info = intraday.dataset(bars, nifty, vix, store.news())
    if X.empty:
        raise ValueError("no complete intraday sessions with 1-minute bars and daily history")
    version = registry.new_version(name)
    t0 = time.perf_counter()
    wf = {0: intraday_models.walk_forward(mod.make, X, y, info)}
    models = intraday_models.fit_production(mod.make, X, y, info)
    validate_probs(directional.predict(models, X.iloc[[-1]])[0], f"{name} h=0")
    meta = {"version": version, "trained_at": now_ist().isoformat(timespec="seconds"), "data_start": str(info["day"].iloc[0]),
            "data_end": str(info["day"].iloc[-1]), "rows": len(X), "sessions": int(info["day"].nunique()), "features": list(X.columns),
            "params": mod.PARAMS, "labels": settings("labels"), "intraday": settings("intraday"), "walkforward": wf,
            "train_seconds": round(time.perf_counter() - t0, 1)}
    _save_candidate(store, name, version, models, meta)
    return _decide(name, version, meta, _mean([wf[0].get("log_loss")]), "log_loss",
                   lambda limit: limit + settings("training")["promotion_tolerance"], horizons=[0])


def train_volatility(name: str, store) -> dict[str, Any]:
    kind = VOLATILITY[name]
    close = store.daily("NIFTY")["close"]
    version = registry.new_version(name)
    t0 = time.perf_counter()
    wf = garch.walk_forward(close, kind)
    res = garch.fit(close, kind)
    for h, s in garch.horizon_sigmas(res, kind).items():
        validate_sigma(s, f"{name} h={h}")
    meta = {"version": version, "trained_at": now_ist().isoformat(timespec="seconds"), "kind": kind, "data_end": str(close.index[-1].date()),
            "params": {k: round(float(v), 6) for k, v in res.params.items()}, "walkforward": wf, "train_seconds": round(time.perf_counter() - t0, 1)}
    _save_candidate(store, name, version, {"kind": kind, "params": res.params.to_dict()}, meta)
    return _decide(name, version, meta, _mean([wf[h].get("vol_rmse") for h in HORIZONS]), "vol_rmse", lambda limit: limit * 1.02)


def train_regime(store) -> dict[str, Any]:
    nifty = store.daily("NIFTY")
    version = registry.new_version("hmm")
    t0 = time.perf_counter()
    feats = regime_features(nifty)
    ev = hmm.evaluate(nifty, feats)
    cur = hmm.current(nifty["close"])
    total = sum(cur["probabilities"].values())
    if abs(total - 1) > 0.01:
        raise InvalidOutput(f"hmm: regime probabilities sum to {total:.3f}")
    # Sanity: out of sample, the HIGH_VOLATILITY regime must be followed by higher realised σ than the others.
    hv = ev.get("HIGH_VOLATILITY", {}).get("fwd10_sigma_pct")
    others = [v["fwd10_sigma_pct"] for k, v in ev.items() if k != "HIGH_VOLATILITY" and v["n"] >= 20]
    meaningful = hv is None or not others or hv > max(others)
    meta = {"version": version, "trained_at": now_ist().isoformat(timespec="seconds"), "data_end": str(nifty.index[-1].date()),
            "config": settings("regime"), "evaluation": ev, "current": cur, "meaningful": meaningful, "train_seconds": round(time.perf_counter() - t0, 1)}
    _save_candidate(store, "hmm", version, {"labels": [r["label"] for r in cur["regimes"]]}, meta)
    if not meaningful:
        reason = f"high-volatility regime not followed by higher σ out of sample ({hv} vs {max(others)})"
        registry.record_rejection("hmm", version, reason)
        return {"model": "hmm", "version": version, "promoted": False, "reason": reason}
    registry.promote("hmm", version, meta)
    registry.prune("hmm")
    return {"model": "hmm", "version": version, "promoted": True, "reason": f"regimes: {', '.join(r['label'] for r in cur['regimes'])}"}


def _coverage_error(meta: dict[str, Any]) -> float:
    return _mean([abs(wf_at(meta, h)["coverage90"] - 0.9) for h in HORIZONS if wf_at(meta, h).get("n")])


def train_monte_carlo(store) -> dict[str, Any]:
    close = store.daily("NIFTY")["close"]
    version = registry.new_version("monte_carlo")
    t0 = time.perf_counter()
    wf = mc.walk_forward(close)
    out = mc.run(close, float(close.iloc[-1]), seed=1)
    for h, v in out["horizons"].items():
        q = v["quantiles"]
        if not (q["p5"] < q["p50"] < q["p95"]):
            raise InvalidOutput(f"monte_carlo h={h}: quantiles not ordered")
    meta = {"version": version, "trained_at": now_ist().isoformat(timespec="seconds"), "data_end": str(close.index[-1].date()),
            "config": settings("monte_carlo"), "walkforward": wf, "train_seconds": round(time.perf_counter() - t0, 1)}
    _save_candidate(store, "monte_carlo", version, {}, meta)
    return _decide("monte_carlo", version, meta, _coverage_error(meta), "coverage error", lambda limit: limit + 0.01, prod_score=_coverage_error)


def _decide(name: str, version: str, meta: dict[str, Any], cand: float, metric: str, allowance: Callable[[float], float],
            prod_score: Callable[[dict[str, Any]], float] | None = None, horizons=HORIZONS) -> dict[str, Any]:
    prod_meta = registry.read_registry().get(name, {}).get("meta")
    prod = None if not prod_meta else prod_score(prod_meta) if prod_score else _mean([wf_at(prod_meta, h).get(metric) for h in horizons])
    # When adding horizons, compare candidate and production on the same legacy horizons.
    # New horizons still need their own finite walk-forward result before promotion.
    if any(not wf_at(meta, h).get("n") for h in horizons):
        cand = math.inf
    shared = [h for h in horizons if prod_meta and wf_at(prod_meta, h).get("n")]
    if prod_meta and len(shared) < len(horizons):
        shared_meta = {**meta, "walkforward": {str(h): wf_at(meta, h) for h in shared}}
        comparable = prod_score(shared_meta) if prod_score else _mean([wf_at(meta, h).get(metric) for h in shared])
    else:
        comparable = cand
    limit = None if prod is None or not math.isfinite(prod) else allowance(prod)
    if not math.isfinite(cand):
        registry.record_rejection(name, version, f"walk-forward produced no {metric}")
        return {"model": name, "version": version, "promoted": False, "reason": f"no walk-forward {metric}"}
    if limit is not None and comparable > limit:
        reason = f"candidate {metric} {comparable:.4f} worse than production {prod:.4f} (limit {limit:.4f})"
        registry.record_rejection(name, version, reason)
        event(log, logging.WARNING, "candidate rejected", model=name, version=version, reason=reason)
        return {"model": name, "version": version, "promoted": False, "reason": reason}
    registry.promote(name, version, meta)
    registry.prune(name)
    event(log, logging.INFO, "model promoted", model=name, version=version, metric=metric, candidate=round(cand, 4), production=prod)
    return {"model": name, "version": version, "promoted": True, "reason": f"{metric} {cand:.4f}" + (f" vs production {prod:.4f}" if prod is not None else " (first model)")}


def train_all(store, client=None, only: list[str] | None = None) -> list[dict[str, Any]]:
    results = []
    for name in ORDER:
        if only and name not in only:
            continue
        prior = state.read().get("models", {}).get(name, {})
        state.set_model_health(name, "TRAINING", "walk-forward evaluation running")
        try:
            if name in DIRECTIONAL:
                r = train_directional(name, store)
            elif name in INTRADAY:
                r = train_intraday(name, store)
            elif name in VOLATILITY:
                r = train_volatility(name, store)
            elif name == "hmm":
                r = train_regime(store)
            else:
                r = train_monte_carlo(store)
            results.append(r)
            has_prod = bool(registry.read_registry().get(name, {}).get("production"))
            if has_prod and prior.get("status") in ("ACCURACY_DROP", "VALIDATING"):
                detail = "new artifact awaiting live validation" if r["promoted"] else prior.get("detail", r["reason"])
                state.set_model_health(name, "VALIDATING" if r["promoted"] else prior["status"], detail,
                                       version=r["version"] if r["promoted"] else prior.get("version"))
            else:
                state.set_model_health(name, "HEALTHY" if has_prod else "NOT_TRAINED", r["reason"])
            if client is not None and r["promoted"]:
                meta = registry.read_registry()[name]["meta"]
                rows = metric_rows(name, meta["version"], meta.get("walkforward", {}))
                if rows:
                    client.post("/api/predictor/metrics", {"rows": rows})
        except Exception as e:   # one model failing must not stop the others
            event(log, logging.ERROR, "training failed", model=name, error=str(e), exc_info=True)
            has_prod = bool(registry.read_registry().get(name, {}).get("production"))
            status = prior["status"] if has_prod and prior.get("status") in ("ACCURACY_DROP", "VALIDATING") else "DEGRADED" if has_prod else "FAILED_LOAD"
            state.set_model_health(name, status, f"training failed: {e}")
            state.push_error(f"train.{name}", str(e))
            results.append({"model": name, "promoted": False, "reason": f"error: {e}"})
    state.stamp("last_training")
    return results
