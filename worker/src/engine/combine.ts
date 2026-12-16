// The combiner, ported from ai_agent/prediction_combiner.py (online prediction cycle, step 3). It turns the local models' outputs
// into one forecast. The rules are the Python ones: a directional model is eligible only when healthy, validated and
// significantly better than the climatology baseline in walk-forward tests; eligible models are averaged with weights
// proportional to their out-of-sample log-loss gain; no eligible model means NO_RELIABLE_PREDICTION. Missing models are
// listed, never imputed. Model outputs arrive as JSON, so horizon keys are strings ("1", "0", …).

export const HORIZONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
export const COMBINER = { primaryHorizon: 1, fallbackOrder: [1] as number[] };
const DIRECTIONAL = ['xgboost', 'lightgbm'] as const;
const INTRADAY: Record<string, string> = { xgboost_intraday: 'xgboost', lightgbm_intraday: 'lightgbm' };   // model → display name
const VOL = ['garch', 'egarch'] as const;
const Z: Record<string, number> = { '68': 1.0, '95': 1.96 };
const PROB_KEYS = ['bearish', 'sideways', 'bullish'] as const;
const NAN = Number.NaN;

export interface ModelOutput { ok: boolean; health?: string | null; error?: string | null; version?: string | null; meta?: any; result?: any; importance?: Record<string, any[]>; note?: string | null; anchor?: number; minutes_left?: number }
export interface Freshness { missing: string[]; market_open?: boolean }

// Python round(x, n): round half to even, on the decimal value. Used so ties land where the Python version puts them.
export function roundPy(x: number, n: number): number {
  if (!Number.isFinite(x)) return x;
  const f = 10 ** n;
  const scaled = x * f;
  const fl = Math.floor(scaled);
  const diff = scaled - fl;
  const eps = 1e-9;
  let r: number;
  if (Math.abs(diff - 0.5) < eps) r = fl % 2 === 0 ? fl : fl + 1;
  else r = Math.round(scaled);
  return r / f;
}

const wf = (meta: any, h: number): any => {
  const w = meta?.walkforward ?? {};
  return w[String(h)] ?? {};
};

function argmax(p: Record<string, number>): string {
  let best: string | null = null;
  for (const k of Object.keys(p)) if (best === null || p[k] > p[best]) best = k;
  return best as string;
}

// Combined direction for one horizon from the models' raw probabilities (keyed by display name).
function direction(raw: Record<string, Record<string, number>>, metas: Record<string, any>, h: number, stale: string | null): any {
  const weights: Record<string, number> = {};
  for (const n of Object.keys(raw)) {
    const m = wf(metas[n], h);
    const gain = m?.skill_test?.mean_gain ?? 0;
    if (m?.beats_baseline && typeof gain === 'number' && Number.isFinite(gain) && gain > 0) weights[n] = gain;
  }
  const entry: any = { model_probabilities: raw };
  const names = Object.keys(raw);
  if (names.length >= 2) {
    const tops: Record<string, string> = {};
    for (const n of names) tops[n] = argmax(raw[n]);
    entry.agreement = new Set(Object.values(tops)).size === 1 ? 'AGREE' : 'DISAGREE';
    entry.model_tops = tops;
    if (raw.xgboost && raw.lightgbm) {
      entry.max_prob_gap = roundPy(Math.max(...Object.keys(raw.xgboost).map(k => Math.abs(raw.xgboost[k] - raw.lightgbm[k]))), 4);
    } else {
      entry.max_prob_gap = null;
    }
  }
  const wNames = Object.keys(weights);
  if (wNames.length && !stale) {
    const total = wNames.reduce((a, n) => a + weights[n], 0);
    const probs: Record<string, number> = {};
    for (const k of PROB_KEYS) probs[k] = roundPy(wNames.reduce((a, n) => a + raw[n][k] * weights[n], 0) / total, 4);
    const s = PROB_KEYS.reduce((a, k) => a + probs[k], 0);
    for (const k of PROB_KEYS) probs[k] = roundPy(probs[k] / s, 4);
    entry.reliable = true;
    entry.outlook = argmax(probs).toUpperCase();
    entry.probabilities = probs;
    entry.weights = Object.fromEntries(wNames.map(n => [n, roundPy(weights[n] / total, 3)]));
    entry.skill_vs_baseline = Object.fromEntries(wNames.map(n => [n, wf(metas[n], h)?.skill_vs_baseline ?? null]));
  } else {
    const reason = stale && wNames.length ? stale
      : Object.keys(raw).length ? 'no directional model beat the naive baseline significantly in walk-forward tests'
      : 'no directional model available';
    entry.reliable = false;
    entry.outlook = 'NO_RELIABLE_PREDICTION';
    entry.reason = reason;
  }
  return entry;
}

// Horizon 0: now → today's close, from the intraday models (absent outside the session window).
function today(ok: Record<string, ModelOutput>, outputs: Record<string, ModelOutput>, dataMissing: string[]): any {
  const live = Object.keys(ok).filter(n => n in INTRADAY && ok[n].result).map(n => n);
  if (!live.length) {
    const notes = Object.keys(ok).filter(n => n in INTRADAY && ok[n].note).map(n => ok[n].note as string);
    const anyIntraday = Object.keys(outputs).some(n => n in INTRADAY && outputs[n].ok);
    const reason = notes.length ? notes[0]
      : !anyIntraday ? "today's intraday models are not trained yet"
      : 'no intraday model output';
    return { model_probabilities: {}, reliable: false, outlook: 'NO_RELIABLE_PREDICTION', reason, today: true };
  }
  const raw: Record<string, Record<string, number>> = {};
  const metas: Record<string, any> = {};
  for (const n of live) { raw[INTRADAY[n]] = ok[n].result['0']; metas[INTRADAY[n]] = ok[n].meta; }
  const entry = direction(raw, metas, 0, dataMissing.includes('nifty_live') ? 'live 1-minute data is stale' : null);
  const first = ok[live[0]];
  return { ...entry, today: true, anchor: first.anchor ?? null, minutes_left: first.minutes_left ?? null };
}

export function dataMissingAffecting(missing: string[]): boolean {
  return ['nifty_daily', 'vix_daily', 'option_chain_eod'].some(k => missing.includes(k));
}

export function combine(outputs: Record<string, ModelOutput>, freshness: Freshness, spot: number | null): any {
  const ok: Record<string, ModelOutput> = {};
  for (const n of Object.keys(outputs)) if (outputs[n].ok && !['ACCURACY_DROP', 'VALIDATING'].includes(outputs[n].health ?? '')) ok[n] = outputs[n];
  const missingModels = Object.keys(outputs).filter(n => !ok[n]).sort();
  const dataMissing = [...(freshness.missing ?? [])];
  const dailyStale = dataMissing.includes('nifty_daily') || dataMissing.includes('vix_daily');

  const horizons: Record<string, any> = {};
  for (const h of HORIZONS) {
    const raw: Record<string, Record<string, number>> = {};
    const metas: Record<string, any> = {};
    for (const n of DIRECTIONAL) if (ok[n]?.result?.[String(h)]) { raw[n] = ok[n].result[String(h)]; metas[n] = ok[n].meta; }
    horizons[String(h)] = direction(raw, metas, h, dailyStale ? 'daily NIFTY/VIX data is stale' : null);
  }
  horizons['0'] = today(ok, outputs, dataMissing);

  // Volatility and ranges.
  const vol: any = {};
  for (const n of VOL) {
    if (ok[n]) {
      vol[n] = { by_horizon: ok[n].result, walkforward: Object.fromEntries(HORIZONS.map(h => [String(h), Object.fromEntries(
        ['coverage68', 'coverage95', 'vol_rmse', 'baseline_vol_rmse', 'beats_baseline'].map(k => [k, wf(ok[n].meta, h)[k] ?? null]))])) };
    }
  }
  let lead: string | null = null;
  if (Object.keys(vol).length) {
    const cands = VOL.filter(n => vol[n]);
    const score = (n: string) => HORIZONS.reduce((a, h) => a + (wf(ok[n].meta, h).vol_rmse || 9e9), 0);
    lead = cands.reduce((best, n) => (best === null || score(n) < score(best) ? n : best), null as string | null);
    vol.lead_model = lead;
    for (const h of HORIZONS) if (ok[lead!].result?.[String(h)]) horizons[String(h)].expected_range = ok[lead!].result[String(h)];
    const left = horizons['0'].minutes_left;
    if (left && spot) {
      const sd = ok[lead!].result['1'].sigma_pct / 100 * Math.sqrt(left / 375);
      horizons['0'].expected_range = {
        sigma_pct: roundPy(sd * 100, 3),
        expected_move_pts: roundPy(spot * (Math.exp(sd) - 1), 1),
        ...Object.fromEntries(Object.entries(Z).map(([k, z]) => [`range${k}`, [roundPy(spot * Math.exp(-z * sd), 1), roundPy(spot * Math.exp(z * sd), 1)]])),
      };
    }
  }
  if (ok.monte_carlo) {
    vol.monte_carlo = { simulated: true, ...ok.monte_carlo.result,
      walkforward: Object.fromEntries(HORIZONS.map(h => [String(h), wf(ok.monte_carlo.meta, h)])) };
  }

  const regime = ok.hmm ? ok.hmm.result : null;
  const order = [COMBINER.primaryHorizon, ...COMBINER.fallbackOrder.filter(h => h !== COMBINER.primaryHorizon)];
  const head = order.find(h => horizons[String(h)].reliable) ?? null;
  const primary = head ?? COMBINER.primaryHorizon;
  const outlook = head !== null ? horizons[String(head)].outlook : 'NO_RELIABLE_PREDICTION';
  const degradedModels = Object.keys(outputs).filter(n => outputs[n].ok && outputs[n].health !== 'HEALTHY' && outputs[n].health !== null && outputs[n].health !== undefined).sort();
  const dailyMissing = missingModels.filter(n => !(n in INTRADAY));
  const status = head === null ? 'NO_RELIABLE_PREDICTION'
    : dailyMissing.length || dataMissingAffecting(dataMissing) || degradedModels.length ? 'DEGRADED' : 'OK';

  const factors: any[] = [];
  if (head !== null) {
    for (const n of Object.keys(horizons[String(head)].weights ?? {})) {
      for (const f of ok[n].importance?.[String(head)] ?? []) factors.push({ model: n, ...f });
    }
  }
  if (regime) factors.push({ model: 'hmm', feature: 'regime', value: regime.regime });
  if (lead) factors.push({ model: lead, feature: `${primary}d sigma %`, value: ok[lead].result[String(primary)].sigma_pct });

  return {
    outlook, status, primary_horizon: primary, horizons,
    volatility: Object.keys(vol).length ? vol : null,
    regime: regime ? regime.regime : null,
    regime_detail: regime ?? null,
    factors,
    missing_models: missingModels,
    degraded_models: degradedModels,
    spot,
  };
}

export { NAN };
