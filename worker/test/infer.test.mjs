// Prediction job endpoints (worker/src/routes/infer.ts) against the real 0055 migration, in an in-memory SQLite (node:sqlite).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sendTelegram } from '../src/lib/telegram';
import infer, { expireOverdue, INFER_MODELS, inferenceStatus, JOB_DEADLINE_MS, openCycle } from '../src/routes/infer';

const { DatabaseSync } = globalThis.process.getBuiltinModule('node:sqlite');

vi.mock('../src/lib/telegram', () => ({ sendTelegram: vi.fn(async () => 1) }));
vi.mock('../src/lib/db', () => ({
  nowIso: () => new Date().toISOString(),
  write: async (env, _meta, stmts) => env.DB.batch(Array.isArray(stmts) ? stmts : [stmts]),
}));

// A D1-shaped wrapper over node:sqlite: prepare().bind().run()/first()/all() and batch().
function d1(db) {
  const stmt = (sql, args) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: Number(r.changes) } }; },
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    exec: () => db.prepare(sql).run(...args),
  });
  return { prepare: sql => stmt(sql, []), batch: async list => list.map(s => ({ success: true, meta: { changes: Number(s.exec().changes) } })) };
}

const MIGRATION = readFileSync(resolve(globalThis.process.cwd(), '..', 'migrations', '0055_prediction_jobs.sql'), 'utf8') + readFileSync(resolve(globalThis.process.cwd(), '..', 'migrations', '0059_online_cycle.sql'), 'utf8');
const INPUTS = { X: { index: '2026-10-30', columns: ['ret1'], values: [0.1] }, spot: 22000 };

let db;
let env;
const sent = () => vi.mocked(sendTelegram).mock.calls.map(c => String(c[1]));

async function claim() {
  const r = await infer.request('/claim', { method: 'POST' }, env);
  return await r.json();
}

async function answer(jobId, body = { result: { ok: true } }) {
  return infer.request('/result', { method: 'POST', body: JSON.stringify({ jobId, ...body }), headers: { 'Content-Type': 'application/json' } }, env);
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(MIGRATION);
  db.exec('CREATE TABLE agent_state (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)');
  env = { DB: d1(db) };
  vi.mocked(sendTelegram).mockClear();
});

describe('opening a cycle', () => {
  it('queues one pending job per local model, all with the same deadline and inputs', async () => {
    const cycleId = await openCycle(env, INPUTS, new Date());
    expect(db.prepare('SELECT status FROM prediction_cycles').all()).toEqual([{ status: 'WAITING_LAPTOP' }]);
    const jobs = db.prepare('SELECT model, status, cycle_id, input_json FROM prediction_jobs ORDER BY model').all();
    expect(jobs.map(j => j.model)).toEqual([...INFER_MODELS].sort());
    expect(new Set(jobs.map(j => j.status))).toEqual(new Set(['PENDING']));
    expect(new Set(jobs.map(j => j.cycle_id))).toEqual(new Set([cycleId]));
    expect(JSON.parse(jobs[0].input_json)).toEqual({});   // the inputs live once, on the cycle
    expect(JSON.parse(db.prepare('SELECT inputs_json FROM prediction_cycles').get().inputs_json)).toEqual(INPUTS);
  });
});

describe('claiming jobs', () => {
  it('hands out each job once, then reports nothing left to do', async () => {
    await openCycle(env, INPUTS, new Date());
    const seen = [];
    for (let i = 0; i < INFER_MODELS.length; i++) {
      const { job } = await claim();
      expect(job).not.toBeNull();
      expect(job.input).toEqual(INPUTS);
      seen.push(job.model);
    }
    expect(new Set(seen).size).toBe(INFER_MODELS.length);
    expect((await claim()).job).toBeNull();
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM prediction_jobs WHERE status = 'CLAIMED'").get().n)).toBe(INFER_MODELS.length);
  });
});

describe('posting results', () => {
  it('refuses unknown jobs, bad bodies, oversize results and jobs that were never claimed', async () => {
    await openCycle(env, INPUTS, new Date());
    expect((await answer('job_missing')).status).toBe(404);
    expect((await infer.request('/result', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } }, env)).status).toBe(400);
    const { job } = await claim();
    expect((await answer(job.id, {})).status).toBe(400);
    expect((await answer(job.id, { result: 'x'.repeat(300_000) })).status).toBe(413);
    const pending = db.prepare("SELECT id FROM prediction_jobs WHERE status = 'PENDING' LIMIT 1").get();
    expect((await answer(pending.id)).status).toBe(409);
  });

  it('stores the answer, and a second answer for the same job is refused', async () => {
    await openCycle(env, INPUTS, new Date());
    const { job } = await claim();
    expect((await answer(job.id, { result: { p: 0.61 } })).status).toBe(200);
    const row = db.prepare('SELECT status, result_json FROM prediction_jobs WHERE id = ?').get(job.id);
    expect(row.status).toBe('DONE');
    expect(JSON.parse(row.result_json)).toEqual({ p: 0.61 });
    expect((await answer(job.id)).status).toBe(409);
  });

  it('closes the cycle once every model has answered, and sends no alert for a normal cycle', async () => {
    const cycleId = await openCycle(env, INPUTS, new Date());
    for (let i = 0; i < INFER_MODELS.length; i++) {
      const { job } = await claim();
      expect((await answer(job.id)).status).toBe(200);
    }
    expect(db.prepare('SELECT status FROM prediction_cycles WHERE id = ?').get(cycleId).status).toBe('DONE');
    expect(sent()).toEqual([]);
    expect(await inferenceStatus(env)).toEqual({ state: 'ONLINE', since: null });
  });
});

describe('deadline, outage and recovery', () => {
  it('expires an overdue cycle as LAPTOP_OFFLINE, alerts once, and stays silent on later checks', async () => {
    await openCycle(env, INPUTS, new Date(Date.now() - JOB_DEADLINE_MS - 60_000));
    const { job } = await claim();   // the claim runs the overdue check first, so every job is already expired
    expect(job).toBeNull();
    expect(db.prepare('SELECT status FROM prediction_cycles').get().status).toBe('LAPTOP_OFFLINE');
    expect(Number(db.prepare("SELECT COUNT(*) AS n FROM prediction_jobs WHERE status = 'EXPIRED'").get().n)).toBe(INFER_MODELS.length);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain('Local models offline');
    await claim();
    await expireOverdue(env, new Date());
    expect(sent()).toHaveLength(1);
    expect(await inferenceStatus(env)).toMatchObject({ state: 'OFFLINE' });
  });

  it('refuses an answer that arrives after its job expired', async () => {
    const cycleId = await openCycle(env, INPUTS, new Date());
    const { job } = await claim();
    await expireOverdue(env, new Date(Date.now() + JOB_DEADLINE_MS + 1000));
    expect(db.prepare('SELECT status FROM prediction_cycles WHERE id = ?').get(cycleId).status).toBe('LAPTOP_OFFLINE');
    expect((await answer(job.id)).status).toBe(409);
  });

  it('ends the outage with one "back online" alert when a later cycle is fully answered', async () => {
    await openCycle(env, INPUTS, new Date(Date.now() - JOB_DEADLINE_MS - 60_000));
    await expireOverdue(env, new Date());
    expect(await inferenceStatus(env)).toMatchObject({ state: 'OFFLINE' });
    await openCycle(env, INPUTS, new Date());
    for (let i = 0; i < INFER_MODELS.length; i++) {
      const { job } = await claim();
      await answer(job.id);
    }
    expect(sent()).toHaveLength(2);
    expect(sent()[1]).toContain('back online');
    expect(await inferenceStatus(env)).toMatchObject({ state: 'ONLINE' });
  });

  it('reports NO_CYCLES before the first cycle exists', async () => {
    expect(await inferenceStatus(env)).toEqual({ state: 'NO_CYCLES', since: null });
  });
});
