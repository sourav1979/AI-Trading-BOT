// Read-only data for the Learning Graph 3D view. Mounted under /api, so it sits behind the same session check as every
// other dashboard route. It only reads: nothing here starts a model, places an order or changes a setting.
import { Hono } from 'hono';
import type { AppContext, Env } from '../env';
import { latestForecastRow, expandForecast } from '../lib/forecast';
import { buildArchitecture, type Facts } from '../lib/architecture-graph';

const architecture = new Hono<AppContext>();

// Health details arrive as JSON from the laptop engine. Only the fields the graph needs are kept, each as a short string.
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : null);
type Health = { last_prediction?: unknown; last_training?: unknown; models?: Record<string, Record<string, unknown>> };
function parseHealth(healthJson: string | null): Health {
  if (!healthJson) return {};
  try { const h = JSON.parse(healthJson); return h && typeof h === 'object' ? h : {}; } catch { return {}; }
}
function modelStatuses(health: Health): NonNullable<NonNullable<Facts['predictor']>['models']> | null {
  if (!health.models || typeof health.models !== 'object') return null;
  const out: NonNullable<NonNullable<Facts['predictor']>['models']> = {};
  for (const [name, m] of Object.entries(health.models)) {
    const status = str(m?.status, 40);
    if (!status) continue;
    out[name] = { status, version: str(m.version, 80), lastInference: str(m.last_inference, 40), trainedAt: str(m.trained_at, 40) };
  }
  return out;
}

export async function loadFacts(env: Env): Promise<Facts> {
  const [daemons, agents, providers, predictor, settings, openTrades, lastRun, forecastRow] = await Promise.all([
    env.DB.prepare('SELECT daemon, host, last_seen_at, status FROM daemon_heartbeats LIMIT 50').all<Facts['daemons'][number]>(),
    env.DB.prepare(`SELECT s.agent, s.trust_score, s.state, s.generation, h.last_run_at, h.last_status
      FROM agent_scorecards s LEFT JOIN agent_heartbeats h ON h.agent = s.agent ORDER BY s.agent LIMIT 50`).all<Facts['agents'][number]>(),
    env.DB.prepare('SELECT id, name, provider_type, model, use_analysis, use_refiner, priority FROM ai_providers ORDER BY priority LIMIT 50')
      .all<Facts['providers'][number]>(),
    env.DB.prepare('SELECT updated_at, host, overall, health_json FROM predictor_status WHERE id = 1').first<{ updated_at: string; host: string; overall: string; health_json: string | null }>(),
    env.DB.prepare('SELECT trading_mode, ai_active FROM ai_system_settings WHERE id = 1').first<Facts['settings'] & object>(),
    env.DB.prepare("SELECT venue, COUNT(*) AS n FROM paper_trades WHERE status = 'OPEN' GROUP BY venue LIMIT 5").all<{ venue: string; n: number }>(),
    env.DB.prepare('SELECT at, status FROM ai_analysis_runs ORDER BY at DESC LIMIT 1').first<{ at: string; status: string }>(),
    latestForecastRow(env).catch(() => null),
  ]);
  const f = forecastRow ? expandForecast(forecastRow) : null;
  return {
    now: new Date().toISOString(),
    daemons: daemons.results,
    agents: agents.results,
    providers: providers.results,
    predictor: predictor ? (() => {
      const h = parseHealth(predictor.health_json);
      return { updated_at: predictor.updated_at, host: predictor.host, overall: predictor.overall,
        lastPrediction: str(h.last_prediction, 40), lastTraining: str(h.last_training, 40), models: modelStatuses(h) };
    })() : null,
    forecast: f ? { created_at: f.createdAt, valid_until: f.validUntil } : null,
    settings: settings ?? null,
    openTrades: openTrades.results,
    lastRun: lastRun ?? null,
  };
}

architecture.get('/graph', async c => {
  const graph = buildArchitecture(await loadFacts(c.env));
  c.header('Cache-Control', 'no-store');
  return c.json(graph);
});

export default architecture;
