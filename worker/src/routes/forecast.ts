// AI Forecast tab: the laptop engine's latest forecast, its health, model metrics, and "Explain with AI" (read-only).
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { expandForecast, latestForecastRow, PREDICTOR_ONLINE_MIN, type ForecastRow } from '../lib/forecast';
import { route } from '../ai/router';
import { inferenceStatus } from './infer';

const forecast = new Hono<AppContext>();
const ONLINE_MIN = PREDICTOR_ONLINE_MIN;

forecast.get('/latest', async c => {
  const DB = c.env.DB;
  const [row, status, metrics, spot] = await Promise.all([
    latestForecastRow(c.env),
    DB.prepare('SELECT * FROM predictor_status WHERE id = 1').first<{ updated_at: string; host: string | null; overall: string; health_json: string }>(),
    DB.prepare('SELECT * FROM model_metrics ORDER BY model, horizon, period').all(),
    DB.prepare("SELECT ts, close FROM hist_candles_1m WHERE symbol = 'NIFTY' ORDER BY ts DESC LIMIT 1").first<{ ts: string; close: number }>(),
  ]);
  const online = !!status && Date.now() - Date.parse(status.updated_at) < ONLINE_MIN * 60_000;
  const inference = await inferenceStatus(c.env);
  return c.json({
    inference,
    forecast: row ? expandForecast(row) : null,
    engine: status ? { updatedAt: status.updated_at, host: status.host, reported: status.overall, online, overall: online ? status.overall : 'OFFLINE', health: JSON.parse(status.health_json) } : null,
    metrics: metrics.results,
    spot,
  });
});

forecast.get('/history', async c => {
  const rows = await c.env.DB.prepare('SELECT id, created_at, valid_until, trigger, spot, outlook, status, primary_horizon, regime FROM model_predictions ORDER BY id DESC LIMIT 40').all();
  return c.json({ history: rows.results });
});

// Explanation of the stored numbers by the configured AI model. Nothing is written and no ticket is created.
forecast.post('/explain', async c => {
  const row = await latestForecastRow(c.env);
  if (!row) return c.json({ error: 'No forecast yet — start the local prediction engine (start_models.bat).' }, 404);
  const f = expandForecast(row as ForecastRow);
  try {
    const res = await route(c.env, 'chat', 'EXPLAIN', {
      system: `You explain the output of local statistical NIFTY forecasting models to a trader. Use ONLY the numbers in the JSON. Do not invent, round away or replace any figure; quote probabilities and ranges exactly as given. ${f.stale ? 'This forecast is STALE (past its valid_until) — say so first.' : ''} Explain: the outlook per horizon, where models agree or disagree, the volatility range and regime, which inputs were missing or degraded, and the walk-forward reliability (horizons marked NO_RELIABLE_PREDICTION did not beat a naive baseline). These are probabilities, not trade instructions. Keep it under 300 words.`,
      messages: [{ role: 'user', content: JSON.stringify(f) }],
      maxTokens: 1200,
    });
    return c.json({ explanation: res.text, model: res.providerName, forecastId: f.id, stale: f.stale });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

export default forecast;
