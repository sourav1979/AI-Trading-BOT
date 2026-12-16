// Reads the laptop prediction engine's latest forecast for the dashboard, the AI models and the agents.
// Forecasts are advisory: nothing here feeds the validator, the risk limits or order execution.
import type { Env } from '../env';

export const PREDICTOR_ONLINE_MIN = 20;

export interface ForecastRow {
  id: string; created_at: string; valid_until: string; trigger: string; engine_version: string;
  spot: number | null; spot_at: string | null; outlook: string; status: string; primary_horizon: number;
  horizons_json: string; models_json: string; regime: string | null; volatility_json: string | null; data_json: string; factors_json: string | null;
}

const parse = (s: string | null) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };

export function expandForecast(r: ForecastRow) {
  return {
    id: r.id, createdAt: r.created_at, validUntil: r.valid_until, trigger: r.trigger, engineVersion: r.engine_version,
    spot: r.spot, spotAt: r.spot_at, outlook: r.outlook, status: r.status, primaryHorizon: r.primary_horizon, regime: r.regime,
    stale: Date.parse(r.valid_until) < Date.now(),
    horizons: parse(r.horizons_json), models: parse(r.models_json), volatility: parse(r.volatility_json), data: parse(r.data_json), factors: parse(r.factors_json),
  };
}

// id is '<IST slot>|<trigger>', so the newest row is the last primary-key entry.
export async function latestForecastRow(env: Env): Promise<ForecastRow | null> {
  return env.DB.prepare('SELECT * FROM model_predictions ORDER BY id DESC LIMIT 1').first<ForecastRow>();
}

// Compact, non-stale forecast for AI prompts (null when there is none or it has expired — never pass an old one as live).
export async function advisoryForecast(env: Env) {
  const r = await latestForecastRow(env).catch(() => null);
  if (!r) return null;
  const f = expandForecast(r);
  if (f.stale) return null;
  return {
    note: 'Input from local statistical models (XGBoost, LightGBM, GARCH/EGARCH, regime model, Monte Carlo); you make the final prediction. today is the running session (now → the session close) from intraday XGBoost/LightGBM models, refreshed every 30 minutes 09:30–15:15 (reason says why it is missing outside that window); nextDay is the 1-trading-day horizon: model_probabilities are the raw XGBoost/LightGBM bearish/sideways/bullish probabilities, expected_range the GARCH range. reliable=false means no model beat a naive baseline in walk-forward tests, so weigh those probabilities lightly. A high sideways probability with a narrow expected range supports a neutral strategy. horizons holds 2–10 days for context. The daily and intraday models also use headline-sentiment features; newsAnalysis is the engine summary of headline sentiment since the previous session close (finance-lexicon scores in [-1, 1], strongest positive/negative headlines; context only). It never overrides the indicator snapshot, blocks or risk rules.',
    today: f.horizons?.['0'] ?? null,
    nextDay: f.horizons?.['1'] ?? null,
    createdAt: f.createdAt, validUntil: f.validUntil, status: f.status, outlook: f.outlook, primaryHorizonDays: f.primaryHorizon,
    regime: f.regime, horizons: Object.fromEntries(Object.entries(f.horizons ?? {}).filter(([horizon]) => horizon !== '0' && horizon !== '1')), volatility: f.volatility, missingInputs: f.data?.missing ?? [], degradedModels: f.data?.degradedModels ?? [],
    newsAnalysis: f.data?.news ?? null,
  };
}
