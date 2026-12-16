"""Local prediction engine (one process): data sync → model inference → combination → publish to D1.

Run via start_models.bat (python -m ai_agent.control start). Prediction-only — this process holds no broker
credentials and can reach only /api/predictor/* (enforced in worker_client.py and by the Worker's separate secret)."""
from __future__ import annotations

import json
import logging
import math
import os
import signal
import sys
import time
from datetime import datetime, timedelta, timezone
from typing import Any

import pandas as pd

from models import directional, registry
from models.garch import model as garch
from models.hmm import model as hmm
from models.monte_carlo import model as mc

from . import ENGINE_VERSION, evaluation, intraday, news as news_mod, state
from .config import HORIZONS, IST, RUN_DIR, now_ist, settings
from .data_store import DataStore, _parse_ts, freshness, is_trading_day
from .features import dataset
from .logging_setup import event, get_logger
from .procs import SingleInstance
from .model_validator import InvalidOutput, validate_probs, validate_range, validate_sigma
from .prediction_combiner import combine
from .training import DIRECTIONAL, INTRADAY, ORDER, VOLATILITY, extra_features, metric_rows, train_all
from .worker_client import WorkerError, make_client
from .workflow import Cycle, build_graph, run_cycle

log = get_logger("ai_agent")
plog = get_logger("prediction")
hlog = get_logger("model_health")

HEARTBEAT = RUN_DIR / "engine.heartbeat"
STOP_FLAG = RUN_DIR / "stop.flag"
MANUAL_FLAG = RUN_DIR / "manual_request.flag"
RETRAIN_FLAG = RUN_DIR / "retrain_request.flag"
RETRAIN_CLAIM_SEC = 300   # how often the engine asks the Worker whether Trader Neo requested a retrain
FAULT_FILE = RUN_DIR / "simulate_fault.json"   # tests only: {"model": "xgboost", "mode": "error"|"invalid"}


def _model_votes(outputs: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    """Each directional model's bullish/bearish/sideways probabilities per horizon, for the Worker's shadow votes
    (orchestration step 2). Models that failed or returned no forecast are left out."""
    votes: list[dict[str, Any]] = []
    for name, o in outputs.items():
        if not o.get("ok") or o.get("health") in ("ACCURACY_DROP", "VALIDATING") or (name not in DIRECTIONAL and name not in INTRADAY):
            continue
        for h, probs in (o.get("result") or {}).items():
            if not isinstance(probs, dict) or not {"bullish", "bearish", "sideways"} <= probs.keys():
                continue
            votes.append({"model": name, "horizon": int(h), "bullish": float(probs["bullish"]),
                          "bearish": float(probs["bearish"]), "sideways": float(probs["sideways"])})
    return votes


def _hm(s: str) -> int:
    h, m = s.split(":")
    return int(h) * 60 + int(m)


class Engine:
    def __init__(self, client=None):
        self.client = client or make_client()
        self.store = DataStore(self.client)
        self._last_retrain_claim = 0.0
        evaluation.ensure_tables(self.store.con)
        self.models: dict[str, tuple[Any, dict[str, Any]]] = {}
        self.latest: dict[str, Any] = {}
        self.running = True

    # ---------- models ----------
    def load_models(self) -> None:
        for name in ORDER:
            try:
                self.models[name] = registry.load_production(name)
                meta = self.models[name][1]
                prior = state.read().get("models", {}).get(name, {})
                # A restart does not make a deteriorated production artifact accurate again.
                if prior.get("status") in ("ACCURACY_DROP", "VALIDATING") and prior.get("version") == meta["version"]:
                    state.set_model_health(name, prior["status"], prior.get("detail", "awaiting live validation"),
                                           version=meta["version"], trained_at=meta["trained_at"])
                else:
                    state.set_model_health(name, "HEALTHY", "loaded", version=meta["version"], trained_at=meta["trained_at"])
            except FileNotFoundError as e:
                self.models.pop(name, None)
                state.set_model_health(name, "NOT_TRAINED", str(e))
            except Exception as e:
                self.models.pop(name, None)
                state.set_model_health(name, "FAILED_LOAD", f"{type(e).__name__}: {e}")
                state.push_error(f"load.{name}", str(e))
                event(hlog, logging.ERROR, "model failed to load", model=name, error=str(e), likely_cause="corrupt or incompatible artifact; retrain")

    def _restart_allowed(self, name: str) -> bool:
        cap = settings("monitor")["max_restarts_per_hour"]
        st = state.read()
        hist = [t for t in st.get("model_restarts", {}).get(name, []) if datetime.fromisoformat(t) > now_ist() - timedelta(hours=1)]
        if len(hist) >= cap:
            return False
        hist.append(now_ist().isoformat(timespec="seconds"))
        restarts = st.get("model_restarts", {})
        restarts[name] = hist
        state.update(model_restarts=restarts)
        return True

    def _fault(self, name: str) -> str | None:
        try:
            f = json.loads(FAULT_FILE.read_text(encoding="utf-8"))
            return f.get("mode") if f.get("model") == name else None
        except (OSError, ValueError):
            return None

    # ---------- inference ----------
    def _infer(self, name: str, ctx: dict[str, Any]) -> dict[str, Any]:
        obj, meta = self.models[name]
        fault = self._fault(name)
        if fault == "error":
            raise RuntimeError("simulated inference failure")
        t0 = time.perf_counter()
        out: dict[str, Any] = {"version": meta["version"], "meta": meta, "learningAccess": self.store.learning.provenance()}
        if name in DIRECTIONAL:
            X = ctx["X"].reindex(columns=meta["features"])
            res = directional.predict(obj, X.iloc[[-1]])
            if fault == "invalid":
                res[1] = {"bearish": 0.9, "sideways": 0.9, "bullish": 0.9}
            out["result"] = {h: validate_probs(p, f"{name} h={h}") for h, p in res.items()}
            out["importance"] = {h: directional.importance(obj, meta["features"], h) for h in HORIZONS}
        elif name in INTRADAY:
            live = ctx["intraday"]
            if live.get("unavailable"):   # outside the session window: not a failure, just no 0d forecast now
                out["result"], out["note"] = None, live["unavailable"]
            else:
                res = directional.predict(obj, live["X"].reindex(columns=meta["features"]))
                if fault == "invalid":
                    res[0] = {"bearish": 0.9, "sideways": 0.9, "bullish": 0.9}
                out["result"] = {0: validate_probs(res[0], f"{name} h=0")}
                out["importance"] = {0: directional.importance(obj, meta["features"], 0)}
                out["anchor"], out["minutes_left"], out["decision_minute"] = live["p"], live["minutes_left"], live["t"]
        elif name in VOLATILITY:
            kind = VOLATILITY[name]
            try:
                fit = garch.fit(ctx["close"], kind)
                out["refit"] = True
            except Exception as e:   # fall back to the validated production parameters
                r = garch.returns_pct(ctx["close"]).iloc[-garch.FIT_WINDOW:]
                fit = garch.spec(r, kind).fix(pd.Series(obj["params"]))
                out.update(refit=False, health="DEGRADED", warning=f"refit failed ({e}); using production parameters")
            sig = garch.horizon_sigmas(fit, kind, seed=int(ctx["as_of"].replace("-", ""))) if kind == "egarch" else garch.horizon_sigmas(fit, kind)
            for h, s in sig.items():
                validate_sigma(s, f"{name} h={h}")
            rng = garch.ranges(ctx["spot"], sig)
            for h, r in rng.items():
                validate_range(ctx["spot"], *r["range95"], f"{name} h={h}")
            out["result"], out["anchor"] = rng, ctx["spot"]
        elif name == "hmm":
            cur = hmm.current(ctx["close"])
            if abs(sum(cur["probabilities"].values()) - 1) > 0.01:
                raise InvalidOutput("hmm: regime probabilities do not sum to 1")
            out["result"] = cur
        elif name == "monte_carlo":
            seed = int(ctx["as_of"].replace("-", ""))   # reproducible within a session
            res = mc.run(ctx["close"], ctx["spot"], seed)
            for h, v in res["horizons"].items():
                q = v["quantiles"]
                if not (q["p5"] < q["p50"] < q["p95"]) or not (0 <= v["p_up"] <= 1):
                    raise InvalidOutput(f"monte_carlo h={h}: invalid simulation summary")
            out["result"] = res
        out["latency_ms"] = round((time.perf_counter() - t0) * 1000, 1)
        out["ok"] = True
        out.setdefault("health", "HEALTHY")
        return out

    def run_models(self, ctx: dict[str, Any]) -> dict[str, dict[str, Any]]:
        outputs: dict[str, dict[str, Any]] = {}
        st_models = state.read().get("models", {})
        for name in ORDER:
            if name not in self.models:
                status = st_models.get(name, {}).get("status", "NOT_TRAINED")
                outputs[name] = {"ok": False, "health": status, "error": st_models.get(name, {}).get("detail", "not loaded")}
                continue
            quarantined = st_models.get(name, {}).get("status") in ("ACCURACY_DROP", "VALIDATING")
            for attempt in (1, 2):
                try:
                    o = self._infer(name, ctx)
                    if quarantined:
                        # Keep scoring the artifact, but the combiner must exclude its shadow output.
                        o["health"] = st_models[name]["status"]
                    outputs[name] = o
                    state.set_model_health(name, o["health"], st_models[name].get("detail", "awaiting live validation") if quarantined else o.get("warning", "inference ok"),
                                           version=o["version"], latency_ms=o["latency_ms"],
                                           last_inference=now_ist().isoformat(timespec="seconds"))
                    break
                except InvalidOutput as e:
                    kind, cause = "INVALID_OUTPUT", "model returned out-of-range values"
                    err = e
                except Exception as e:
                    kind, cause = "UNHEALTHY", f"inference raised {type(e).__name__}"
                    err = e
                event(hlog, logging.ERROR, "model inference failed", model=name, status=kind, error=str(err), attempt=attempt, likely_cause=cause)
                state.push_error(f"infer.{name}", str(err))
                if attempt == 1 and self._restart_allowed(name):
                    try:   # limited safe restart: reload the production artifact and retry once
                        self.models[name] = registry.load_production(name)
                        event(hlog, logging.WARNING, "model reloaded after failure", model=name)
                        continue
                    except Exception as e2:
                        err = e2
                state.set_model_health(name, kind, str(err))
                outputs[name] = {"ok": False, "health": kind, "error": str(err)}
                break
        return outputs

    # ---------- one prediction cycle: a sequential workflow (ai_agent/workflow.py, no LangGraph); each _n_* method is one traced stage ----------
    def predict(self, trigger: str, slot: datetime) -> dict[str, Any]:
        ctx = Cycle(run_id=f"{slot:%Y-%m-%dT%H:%M}|{trigger}|{time.time_ns()}", trigger=trigger, slot=slot, t0=time.perf_counter())
        return run_cycle(self._cycle_graph(), ctx, self.store.con)["payload"]

    def _cycle_graph(self):
        if getattr(self, "_graph", None) is None:
            self._graph = build_graph({"sync": self._n_sync, "prepare": self._n_prepare, "models": self._n_models, "combine": self._n_combine,
                                       "enrich": self._n_enrich, "assemble": self._n_assemble, "validate": self._n_validate,
                                       "store": self._n_store, "publish": self._n_publish})
        return self._graph

    def _n_sync(self, ctx: Cycle) -> None:
        try:
            latest = self.store.sync().latest
        except WorkerError as e:
            event(plog, logging.ERROR, "data sync failed — prediction skipped", error=str(e), likely_cause="Worker/D1 unreachable")
            state.push_error("sync", str(e))
            state.update(last_prediction_error=str(e))
            raise
        self.latest = latest
        ctx.v["latest"] = latest

    def _n_prepare(self, ctx: Cycle) -> None:
        latest = ctx.v["latest"]
        state.update(holidays=latest.get("holidays") or [])   # the monitor's market-hours checks use them too
        fresh = freshness(latest)
        nifty, vix, chain = self.store.daily("NIFTY"), self.store.daily("INDIAVIX"), self.store.chain()
        news = self.store.news()
        X, _, _ = dataset(nifty, vix, chain, extra_features(nifty, self.store))
        close = nifty["close"]
        live = fresh["inputs"]["nifty_live"]
        bar = latest.get("nifty1m") or {}
        live_ts = _parse_ts(bar.get("ts"))
        if fresh["market_open"] and live["ok"] and bar.get("close"):
            spot, spot_at = float(bar["close"]), live_ts.isoformat()
        else:
            spot, spot_at = float(close.iloc[-1]), close.index[-1].date().isoformat()
        as_of = close.index[-1].date().isoformat()
        now = now_ist()
        if fresh["market_open"] and live["ok"]:
            today = intraday.live_row(self.store.intraday("NIFTY", now.strftime("%Y-%m-%d")), nifty, vix, now, news)
        else:
            today = {"unavailable": "market closed — today's (0d) forecast runs during the session" if not fresh["market_open"] else "live 1-minute data is stale"}
        mctx = {"X": X, "close": close, "spot": spot, "as_of": as_of, "intraday": today, "learning": self.store.learning}
        ctx.v.update(fresh=fresh, nifty=nifty, news=news, spot=spot, spot_at=spot_at, as_of=as_of, now=now, mctx=mctx)

    def _n_models(self, ctx: Cycle) -> None:
        ctx.v["outputs"] = self.run_models(ctx.v["mctx"])

    def _n_combine(self, ctx: Cycle) -> None:
        v = ctx.v
        v["combined"] = combine(v["outputs"], v["fresh"], v["spot"])
        evaluation.record_outputs(self.store.con, v["as_of"], v["outputs"], v["now"])

    def _n_enrich(self, ctx: Cycle) -> None:
        v = ctx.v
        v["chart"] = self._chart_summary()
        v["intel"] = self._market_intel()
        v["created"] = now_ist()
        v["news_analysis"] = self._news_analysis(v["news"], v["nifty"], v["now"])

    def _n_assemble(self, ctx: Cycle) -> None:
        v = ctx.v
        c, fresh, chart = v["combined"], v["fresh"], v["chart"]
        v["payload"] = {
            "id": f"{ctx.slot:%Y-%m-%dT%H:%M}|{ctx.trigger}", "trigger": ctx.trigger, "engine_version": ENGINE_VERSION,
            "created_at": v["created"].astimezone(timezone.utc).isoformat(), "valid_until": self.valid_until(ctx.trigger, v["created"]).isoformat(),
            "spot": round(v["spot"], 2), "spot_at": v["spot_at"], "outlook": c["outlook"], "status": c["status"],
            "primary_horizon": c["primary_horizon"], "horizons": c["horizons"], "regime": c["regime"],
            "volatility": c["volatility"],
            "models": {n: {"ok": o.get("ok", False), "health": o.get("health"), "version": o.get("version"), "error": o.get("error"),
                           "latency_ms": o.get("latency_ms"), "warning": o.get("warning")} for n, o in v["outputs"].items()},
            "data": {**fresh, "directional_as_of": v["as_of"], "missingModels": c["missing_models"], "degradedModels": c["degraded_models"],
                     "regime_detail": c["regime_detail"], "news": v["news_analysis"], "chart": chart, "marketIntel": v["intel"],
                     "learningAccess": self.store.learning.provenance()},
            "modelVotes": _model_votes(v["outputs"]),
            "factors": c["factors"] + ([{"model": "chart", "feature": "multi-timeframe trend (up/down/sideways)",
                                         "value": "{up}/{down}/{sideways}".format(**chart["consensus"])}] if chart else []),
        }

    def _n_validate(self, ctx: Cycle) -> None:
        self._validate_payload(ctx.v["payload"])

    def _n_store(self, ctx: Cycle) -> None:
        p = ctx.v["payload"]
        self.store.con.execute("INSERT OR REPLACE INTO predictions_local (id, created_at, payload) VALUES (?, ?, ?)", (p["id"], p["created_at"], json.dumps(p, default=str)))
        self.store.con.commit()

    def _n_publish(self, ctx: Cycle) -> None:
        v = ctx.v
        payload, c, fresh, outputs = v["payload"], v["combined"], v["fresh"], v["outputs"]
        res = self.client.post("/api/predictor/predictions", payload)
        self.store.con.execute("UPDATE predictions_local SET sent = 1 WHERE id = ?", (payload["id"],))
        self.store.con.commit()
        state.stamp("last_prediction")
        state.update(last_prediction_id=payload["id"], last_outlook=payload["outlook"], last_status=payload["status"], last_prediction_error=None,
                     data_missing=fresh["missing"])
        event(plog, logging.INFO, "prediction published", id=payload["id"], outlook=payload["outlook"], status=payload["status"], spot=payload["spot"],
              missing_models=c["missing_models"], data_missing=fresh["missing"], duplicate=(res or {}).get("duplicate"), seconds=round(time.perf_counter() - ctx.t0, 1))

    def _chart_summary(self) -> dict[str, Any] | None:
        """The Live Analysis chart's per-timeframe read (5m … 5Y) from the Worker, kept with the forecast for the AI. Optional."""
        try:
            r = self.client.post("/api/predictor/data/chart", {})
        except WorkerError as e:
            event(plog, logging.WARNING, "chart summary unavailable", error=str(e))
            return None
        if not isinstance(r, dict) or not isinstance(r.get("consensus"), dict):
            return None
        frames = [{k: f.get(k) for k in ("tf", "trend", "close", "changePct", "rsi14", "macdHist", "bollingerPctB")} for f in r.get("frames", []) if f.get("trend")]
        return {"sessionDate": r.get("sessionDate"), "consensus": r.get("consensus"), "frames": frames}

    def _market_intel(self) -> dict[str, Any] | None:
        """Heavyweight breadth, OI velocity and the IV strategy selector, as the Worker's engine computes them for the AI.
        Context for the forecast and its explanation only — the local models' features are not changed by it."""
        try:
            r = self.client.post("/api/predictor/data/intel", {})
        except WorkerError as e:
            event(plog, logging.WARNING, "market intel unavailable", error=str(e))
            return None
        if not isinstance(r, dict) or not isinstance(r.get("intel"), dict):
            return None
        return {k: r.get(k) for k in ("at", "sessionDate", "live", "spot", "vix", "ivPercentile", "chainAt", "divergenceBlocked")} | {"intel": r["intel"]}

    @staticmethod
    def _news_analysis(news: intraday.NewsData, nifty: pd.DataFrame, now: datetime) -> dict[str, Any] | None:
        """Headline sentiment since the last completed session's close — passed to the AI next to the forecast."""
        try:
            closes = [c for c in (news_mod.session_close(d) for d in nifty.index[-3:]) if c <= pd.Timestamp(now)]
            return news_mod.analysis(news[0], pd.Timestamp(now), closes[-1] if closes else None)
        except Exception as e:   # context only: a failure here never blocks the forecast
            event(plog, logging.ERROR, "news analysis failed", error=str(e))
            return None

    @staticmethod
    def _validate_payload(p: dict[str, Any]) -> None:
        for h, v in p["horizons"].items():
            if v.get("probabilities"):
                validate_probs(v["probabilities"], f"combined h={h}")
        if p["spot"] is None or not (1000 < p["spot"] < 100000) or not math.isfinite(p["spot"]):
            raise InvalidOutput(f"implausible spot {p['spot']}")

    def valid_until(self, trigger: str, created: datetime) -> datetime:
        v = settings("validity")
        mins = v.get(f"{trigger}_min", 45)
        holidays = set(self._holidays())
        t = created.hour * 60 + created.minute
        if not is_trading_day(created.date(), holidays) or t >= _hm("15:30"):
            d = created.date() + timedelta(days=1)
            while not is_trading_day(d, holidays):
                d += timedelta(days=1)
            hh, mm = map(int, v["after_close_until"].split(":"))
            return datetime(d.year, d.month, d.day, hh, mm, tzinfo=IST)
        return created + timedelta(minutes=mins)

    # ---------- scheduling ----------
    def due_jobs(self, now: datetime, holidays: set[str]) -> list[tuple[str, str, datetime]]:
        """Returns [(job_key, kind, slot_time)] that are due now and not yet done."""
        s = settings("schedule")
        done = state.read().get("jobs_done", {})
        jobs = []
        day = now.date().isoformat()
        t = now.hour * 60 + now.minute

        def add(kind: str, hm: str, trigger: str | None = None):
            slot_min = _hm(hm)
            key = f"{day}|{kind}|{hm}"
            if slot_min <= t < slot_min + 20 and key not in done:   # 20-minute grace; missed slots are not back-filled
                jobs.append((key, trigger or kind, now.replace(hour=slot_min // 60, minute=slot_min % 60, second=0, microsecond=0)))

        if is_trading_day(now.date(), holidays):
            add("PRE_MARKET", s["pre_market"])
            add("MARKET_OPEN", s["market_open"])
            m = _hm(s["intraday_start"])
            while m <= _hm(s["intraday_end"]):
                add("INTRADAY", f"{m // 60:02d}:{m % 60:02d}")
                m += s["intraday_every_min"]
        if now.weekday() < 5:
            add("EOD_EVAL", s["eod_evaluation"])
        if now.weekday() == s["retrain_weekday"]:
            add("RETRAIN", s["retrain_time"])
        return jobs

    def mark_done(self, key: str) -> None:
        done = state.read().get("jobs_done", {})
        cutoff = (now_ist().date() - timedelta(days=3)).isoformat()
        done = {k: v for k, v in done.items() if k[:10] >= cutoff}
        done[key] = now_ist().isoformat(timespec="seconds")
        state.update(jobs_done=done)

    def startup_trigger(self, now: datetime, holidays: set[str]) -> str:
        t = now.hour * 60 + now.minute
        if not is_trading_day(now.date(), holidays) or t >= _hm("15:30"):
            return "STARTUP"   # first cycle after the engine starts, outside trading hours
        if t < _hm("09:15"):
            return "PRE_MARKET"
        return "MARKET_OPEN" if t < _hm("09:45") else "INTRADAY"

    def retrain(self) -> None:
        event(log, logging.INFO, "retraining started")
        state.update(engine_status="TRAINING")
        try:
            self.store.sync()
            results = train_all(self.store, self.client)
            event(log, logging.INFO, "retraining finished", results=results)
            self.load_models()
        finally:
            state.update(engine_status="RUNNING")

    def run_job(self, kind: str, slot: datetime) -> None:
        try:
            if kind in ("PRE_MARKET", "MARKET_OPEN", "INTRADAY", "MANUAL", "STARTUP"):
                self.predict(kind, slot)
            elif kind == "EOD_EVAL":
                self.store.sync()
                evaluation.evaluate(self.store, self.client)
            elif kind == "RETRAIN":
                self.retrain()
        except Exception as e:
            event(log, logging.ERROR, f"{kind} failed", error=str(e), exc_info=True)
            state.push_error(kind.lower(), str(e))
            if kind not in ("EOD_EVAL", "RETRAIN"):
                state.update(last_prediction_error=str(e))

    def startup(self) -> None:
        checks: dict[str, Any] = {"at": now_ist().isoformat(timespec="seconds")}
        state.update(engine_status="STARTING", startup=checks, recent_errors=state.read().get("recent_errors", []))
        try:
            self.client.post("/api/predictor/ping", {})
            checks["worker"] = "OK"
        except WorkerError as e:
            checks["worker"] = f"FAILED: {e}"
        if checks["worker"] == "OK":
            try:
                r = self.store.sync()
                self.latest = r.latest
                state.update(holidays=r.latest.get("holidays") or [])
                fresh = freshness(r.latest)
                checks["d1_data"] = {"fetched": r.fetched, "rejected": r.rejected, "missing": fresh["missing"]}
            except WorkerError as e:
                checks["d1_data"] = f"FAILED: {e}"
        state.update(startup=checks)
        self.load_models()
        untrained = [n for n in ORDER if n not in self.models]
        expanded = [n for n in (*DIRECTIONAL, *VOLATILITY, "monte_carlo") if n in self.models
                    and any(str(h) not in self.models[n][1].get("walkforward", {})
                            and h not in self.models[n][1].get("walkforward", {}) for h in HORIZONS)]
        to_train = list(dict.fromkeys([*untrained, *expanded]))
        if to_train and checks["worker"] == "OK":   # first start or newly configured forecast horizons
            state.update(engine_status="TRAINING", startup={**checks, "models": f"training {', '.join(to_train)} (several minutes)"})
            train_all(self.store, self.client, only=to_train)
            self.load_models()
        checks["models"] = {n: state.read().get("models", {}).get(n, {}).get("status") for n in ORDER}
        if checks["worker"] == "OK":
            self.publish_metrics()
        state.update(startup=checks)
        if checks["worker"] == "OK":
            now = now_ist()
            holidays = set(self._holidays())
            self.run_job(self.startup_trigger(now, holidays), now.replace(second=0, microsecond=0))
            checks["first_prediction"] = state.read().get("last_prediction_error") or "OK"
            if checks["first_prediction"] == "OK":
                state.resolve_startup_errors(checks["at"])
        state.update(engine_status="RUNNING", startup=checks)
        event(log, logging.INFO, "engine started", checks=checks)

    def publish_metrics(self) -> None:
        """Walk-forward metrics of the loaded production models → D1 (one upsert per model/horizon, once per start)."""
        rows = [r for _, meta in self.models.values() for r in metric_rows(meta["version"].rsplit("-", 2)[0], meta["version"], meta.get("walkforward", {}))]
        if rows:
            try:
                self.client.post("/api/predictor/metrics", {"rows": rows})
            except WorkerError as e:
                event(log, logging.ERROR, "metrics publish failed", error=str(e))

    def _holidays(self) -> list[str]:
        return list((self.latest or {}).get("holidays") or [])

    def claim_retrain_request(self) -> bool:
        """Trader Neo asks for a retrain when no local horizon is reliable; the request is claimed once."""
        try:
            res = self.client.post("/api/predictor/retrain/claim", {})
        except WorkerError as e:
            event(log, logging.WARNING, "retrain request check failed", error=str(e))
            return False
        if res and res.get("requested"):
            event(log, logging.INFO, "retrain requested by Trader Neo", reason=res.get("reason"))
            return True
        return False

    def loop(self) -> None:
        while self.running:
            HEARTBEAT.write_text(now_ist().isoformat(timespec="seconds"), encoding="utf-8")
            if STOP_FLAG.exists():
                break
            now = now_ist()
            if MANUAL_FLAG.exists():
                MANUAL_FLAG.unlink(missing_ok=True)
                self.run_job("MANUAL", now.replace(second=0, microsecond=0))
            if RETRAIN_FLAG.exists():
                RETRAIN_FLAG.unlink(missing_ok=True)
                self.run_job("RETRAIN", now)
            if time.time() - self._last_retrain_claim > RETRAIN_CLAIM_SEC:
                self._last_retrain_claim = time.time()
                if self.claim_retrain_request():
                    self.run_job("RETRAIN", now)
            for key, kind, slot in self.due_jobs(now, set(self._holidays())):
                self.mark_done(key)
                self.run_job(kind, slot)
            for _ in range(20):
                if STOP_FLAG.exists() or not self.running:
                    break
                time.sleep(1)

    def shutdown(self) -> None:
        state.update(engine_status="STOPPED")
        self.store.close()
        event(log, logging.INFO, "engine stopped")


def main() -> int:
    try:
        lock = SingleInstance("engine")
    except OSError:
        print("Another prediction engine is already running.", file=sys.stderr)
        return 1
    engine = Engine()

    def _stop(*_):
        engine.running = False
    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    try:
        engine.startup()
        engine.loop()
    except Exception as e:
        event(log, logging.CRITICAL, "engine crashed", error=str(e), exc_info=True)
        state.update(engine_status="ERROR")
        state.push_error("engine", str(e))
        return 2
    finally:
        engine.shutdown()
        lock.release("engine")
    return 0


if __name__ == "__main__":
    sys.exit(main())
