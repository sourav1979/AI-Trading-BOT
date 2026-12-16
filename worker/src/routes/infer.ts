// Online prediction cycle, step 1 (docs/ONLINE_PREDICTION_MIGRATION.md). The Worker opens a cycle and queues one inference job per
// local model (openCycle, internal only). The laptop, signed like the rest of /api/predictor, claims a job and posts the raw
// model output back. A job not answered by its deadline expires, and a cycle with unanswered jobs past its deadline is
// LAPTOP_OFFLINE: no local-model prediction is published for it and the dashboard shows the stale flag.
import { Hono } from 'hono';
import type { AppContext, Env } from '../env';
import { randomId } from '../lib/crypto';
import { nowIso, write } from '../lib/db';
import { sendTelegram } from '../lib/telegram';

export const INFER_MODELS = ['xgboost', 'lightgbm', 'garch', 'egarch', 'hmm', 'monte_carlo', 'xgboost_intraday', 'lightgbm_intraday'] as const;
export const JOB_DEADLINE_MS = 4 * 60_000;      // a cycle is answered within four minutes or it is LAPTOP_OFFLINE
const MAX_RESULT = 256_000;
const OUTAGE_KEY = 'laptop.outage';

// One outage at a time: OPEN from the first LAPTOP_OFFLINE cycle until a cycle is answered in full again.
export interface Outage { state: 'OPEN' | 'CLOSED'; since: string }

async function readOutage(env: Env): Promise<Outage | null> {
  const r = await env.DB.prepare('SELECT value_json FROM agent_state WHERE key = ?').bind(OUTAGE_KEY).first<{ value_json: string }>();
  return r ? (JSON.parse(r.value_json) as Outage) : null;
}

async function writeOutage(env: Env, o: Outage, at: string) {
  await env.DB.prepare(`INSERT INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`).bind(OUTAGE_KEY, JSON.stringify(o), at).run();
}

// Sends one alert when an outage starts and one when it ends. Repeated overdue checks stay silent.
async function openOutage(env: Env, at: string) {
  const cur = await readOutage(env);
  if (cur?.state === 'OPEN') return;
  await writeOutage(env, { state: 'OPEN', since: at }, at);
  await sendTelegram(env, '⚠️ Local models offline: the laptop did not answer a prediction cycle by its deadline. The forecast is stale and no local-model prediction is published until it answers again.').catch(() => 0);
}

async function closeOutage(env: Env, at: string) {
  const cur = await readOutage(env);
  if (cur?.state !== 'OPEN') return;
  await writeOutage(env, { state: 'CLOSED', since: at }, at);
  await sendTelegram(env, `✅ Local models back online (outage since ${cur.since}).`).catch(() => 0);
}

// For the dashboard: OFFLINE while an outage is open, ONLINE once one has closed, NO_CYCLES before any cycle exists.
export async function inferenceStatus(env: Env): Promise<{ state: 'ONLINE' | 'OFFLINE' | 'NO_CYCLES'; since: string | null }> {
  const cur = await readOutage(env);
  if (cur?.state === 'OPEN') return { state: 'OFFLINE', since: cur.since };
  if (cur) return { state: 'ONLINE', since: cur.since };
  const any = await env.DB.prepare('SELECT 1 AS x FROM prediction_cycles LIMIT 1').first();
  return { state: any ? 'ONLINE' : 'NO_CYCLES', since: null };
}

let lastExpireOverdueMs = 0;
let lastCheckedNoInferJobsMs = 0;
let hasPendingInferJobs = false;

export function notifyPendingInferJobs(count = 1) {
  hasPendingInferJobs = count > 0;
  lastCheckedNoInferJobsMs = 0;
}

// Opens a cycle with one PENDING job per model. Internal: called by the Worker's own scheduler, never by the laptop.
export async function openCycle(env: Env, inputs: unknown, now = new Date(),
  meta: { kind?: string; slot?: string | null; spot?: number | null; freshness?: unknown } = {}): Promise<string> {
  const cycleId = randomId('cyc');
  const created = now.toISOString();
  const deadline = new Date(now.getTime() + JOB_DEADLINE_MS).toISOString();
  // The inputs are stored once, on the cycle. Each model's job points at them through the cycle.
  const stmts = [
    env.DB.prepare(`INSERT INTO prediction_cycles (id, created_at, deadline_at, status, inputs_json, kind, slot, spot, freshness_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(cycleId, created, deadline, 'WAITING_LAPTOP', JSON.stringify(inputs),
      meta.kind ?? 'SCHEDULED', meta.slot ?? null, meta.spot ?? null, meta.freshness === undefined ? null : JSON.stringify(meta.freshness)),
    ...INFER_MODELS.map(model => env.DB.prepare(`INSERT INTO prediction_jobs (id, cycle_id, model, status, input_json, created_at, deadline_at)
      VALUES (?, ?, ?, 'PENDING', '{}', ?, ?)`).bind(randomId('job'), cycleId, model, created, deadline)),
  ];
  await env.DB.batch(stmts);
  notifyPendingInferJobs(INFER_MODELS.length);
  return cycleId;
}

// Marks overdue work: unanswered jobs past their deadline expire, and their cycle becomes LAPTOP_OFFLINE.
export async function expireOverdue(env: Env, now = new Date()): Promise<void> {
  const at = now.toISOString();
  const cycles = await env.DB.prepare("SELECT DISTINCT cycle_id AS id FROM prediction_jobs WHERE status IN ('PENDING', 'CLAIMED') AND deadline_at < ?")
    .bind(at).all<{ id: string }>();
  if (!cycles.results.length) return;
  const stmts = [
    env.DB.prepare("UPDATE prediction_jobs SET status = 'EXPIRED', done_at = ? WHERE status IN ('PENDING', 'CLAIMED') AND deadline_at < ?").bind(at, at),
    ...cycles.results.map(c => env.DB.prepare("UPDATE prediction_cycles SET status = 'LAPTOP_OFFLINE', detail = 'laptop did not answer every model by the deadline' WHERE id = ? AND status = 'WAITING_LAPTOP'").bind(c.id)),
  ];
  const results = await env.DB.batch(stmts);
  const closed = results.slice(1).reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
  if (closed > 0) await openOutage(env, at);
}

// Closes a cycle as DONE once every one of its jobs has an answer. A cycle that completes ends an open outage.
export async function closeIfAnswered(env: Env, cycleId: string, now = new Date()): Promise<boolean> {
  const r = await env.DB.prepare(`UPDATE prediction_cycles SET status = 'DONE' WHERE id = ? AND status = 'WAITING_LAPTOP'
    AND NOT EXISTS (SELECT 1 FROM prediction_jobs WHERE cycle_id = ? AND status != 'DONE')`).bind(cycleId, cycleId).run();
  const done = (r.meta?.changes ?? 0) > 0;
  if (done) await closeOutage(env, now.toISOString());
  return done;
}

const infer = new Hono<AppContext>();

// The laptop asks for its next job. Returns { job: null } when there is nothing to do.
infer.post('/claim', async c => {
  const now = Date.now();
  if (!hasPendingInferJobs && now - lastCheckedNoInferJobsMs < 20_000) {
    return c.json({ job: null });
  }
  let next = await c.env.DB.prepare("SELECT j.id, j.cycle_id, j.model, j.deadline_at, c.inputs_json FROM prediction_jobs j JOIN prediction_cycles c ON c.id = j.cycle_id WHERE j.status = 'PENDING' ORDER BY j.created_at, j.model LIMIT 1")
    .first<{ id: string; cycle_id: string; model: string; deadline_at: string; inputs_json: string }>();
  if (next && Date.parse(next.deadline_at) <= now) {
    await expireOverdue(c.env);
    next = await c.env.DB.prepare("SELECT j.id, j.cycle_id, j.model, j.deadline_at, c.inputs_json FROM prediction_jobs j JOIN prediction_cycles c ON c.id = j.cycle_id WHERE j.status = 'PENDING' ORDER BY j.created_at, j.model LIMIT 1")
      .first<{ id: string; cycle_id: string; model: string; deadline_at: string; inputs_json: string }>();
  }
  if (!next) {
    hasPendingInferJobs = false;
    lastCheckedNoInferJobsMs = Date.now();
    return c.json({ job: null });
  }
  hasPendingInferJobs = true;
  // Compare-and-set: two claims for the same job cannot both succeed.
  const [r] = await write(c.env, { table: 'prediction_jobs', op: 'UPDATE', source: 'predictor.infer.claim' },
    c.env.DB.prepare("UPDATE prediction_jobs SET status = 'CLAIMED', claimed_at = ? WHERE id = ? AND status = 'PENDING'").bind(nowIso(), next.id));
  if (!r.meta.changes) return c.json({ job: null });
  return c.json({ job: { id: next.id, cycleId: next.cycle_id, model: next.model, input: JSON.parse(next.inputs_json) } });
});

// The laptop posts a model's raw output (or its error) for a job it claimed.
infer.post('/result', async c => {
  const b = await c.req.json<{ jobId?: unknown; result?: unknown; error?: unknown }>();
  if (typeof b.jobId !== 'string' || !b.jobId) return c.json({ error: 'jobId is required' }, 400);
  const resultJson = b.result === undefined || b.result === null ? null : JSON.stringify(b.result);
  if (resultJson && resultJson.length > MAX_RESULT) return c.json({ error: 'result too large' }, 413);
  const error = typeof b.error === 'string' ? b.error.slice(0, 300) : null;
  if (!resultJson && !error) return c.json({ error: 'result or error is required' }, 400);
  const job = await c.env.DB.prepare('SELECT cycle_id FROM prediction_jobs WHERE id = ?').bind(b.jobId).first<{ cycle_id: string }>();
  if (!job) return c.json({ error: 'job not found' }, 404);
  const [r] = await write(c.env, { table: 'prediction_jobs', op: 'UPDATE', source: 'predictor.infer.result' },
    c.env.DB.prepare("UPDATE prediction_jobs SET status = 'DONE', result_json = ?, error = ?, done_at = ? WHERE id = ? AND status = 'CLAIMED'")
      .bind(resultJson, error, nowIso(), b.jobId));
  if (!r.meta.changes) return c.json({ error: 'job is not claimed (expired or already answered)' }, 409);
  await closeIfAnswered(c.env, job.cycle_id);
  return c.json({ ok: true });
});

export default infer;
