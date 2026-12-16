// Step 5 of the AI orchestration plan: the local models are retrained on the laptop when either (a) it is the weekly
// retrain day (Sunday, IST), or (b) a local model's 30-day live direction accuracy is below 50% with enough judged calls.
// The request uses the existing local.retrain_request path; the laptop claims it and trains, and a candidate is promoted
// only by the walk-forward gate on the laptop (ai_agent/training.py). This module never promotes a model itself.
import type { Env } from '../env';
import { logOp, nowIso } from '../lib/db';

export const RETRAIN_WEEKDAY_IST = 0;     // Sunday
export const ACCURACY_FLOOR = 0.5;        // 30-day direction accuracy below this triggers a retrain
export const MIN_JUDGED = 30;             // calls needed before the accuracy rule may fire
export const MIN_GAP_DAYS = 6;            // at most one request per six days

export interface RetrainDecision { request: boolean; reason: string | null }

// Pure: decides whether a request is due. `accuracy` is the live30d rows of model_metrics for local models.
export function retrainDecision(p: { istWeekday: number; lastRequestAt: string | null; pending: boolean; now: number;
  accuracy: { model: string; horizon: number; accuracy: number | null; n: number }[] }): RetrainDecision {
  if (p.pending) return { request: false, reason: null };
  const gapOk = !p.lastRequestAt || p.now - Date.parse(p.lastRequestAt) > MIN_GAP_DAYS * 86_400_000;
  if (!gapOk) return { request: false, reason: null };
  const weak = p.accuracy.find(r => r.accuracy !== null && r.n >= MIN_JUDGED && r.accuracy < ACCURACY_FLOOR);
  if (weak) return { request: true, reason: `${weak.model} (horizon ${weak.horizon}) direction accuracy ${(weak.accuracy! * 100).toFixed(1)}% over 30 days (${weak.n} calls), below 50%` };
  if (p.istWeekday === RETRAIN_WEEKDAY_IST) return { request: true, reason: 'weekly scheduled retrain (Sunday)' };
  return { request: false, reason: null };
}

export async function localRetrainTrigger(env: Env, now = Date.now()): Promise<RetrainDecision> {
  const istWeekday = new Date(now + 19_800_000).getUTCDay();
  const pending = !!(await env.DB.prepare("SELECT 1 FROM agent_state WHERE key = 'local.retrain_request'").first());
  const last = await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'local.retrain_last'").first<{ value_json: string }>();
  const accuracy = (await env.DB.prepare("SELECT model, horizon, accuracy, n FROM model_metrics WHERE period = 'live30d'")
    .all<{ model: string; horizon: number; accuracy: number | null; n: number }>()).results;
  const decision = retrainDecision({ istWeekday, lastRequestAt: last ? JSON.parse(last.value_json) : null, pending, now, accuracy });
  if (!decision.request) return decision;
  const at = nowIso();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO agent_state (key, value_json, updated_at) VALUES ('local.retrain_request', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
      .bind(JSON.stringify({ requestedAt: at, reason: decision.reason, by: 'orchestrator' }), at),
    env.DB.prepare("INSERT INTO agent_state (key, value_json, updated_at) VALUES ('local.retrain_last', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
      .bind(JSON.stringify(at), at),
  ]);
  await logOp(env, { table: 'agent_state', op: 'BATCH', count: 2, status: 'SUCCESS', source: 'orchestrator.local_retrain', reason: decision.reason ?? '' });
  return decision;
}
