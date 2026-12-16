// The online prediction cycle (src/engine/online-cycle.ts): when a cycle opens, how a fully answered cycle becomes one forecast
// (checked against the Python combiner's outlook on the fixture), and how old cycles are retired. Real migrations, node:sqlite.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { shouldOpenCycle, finalizeOnlineCycles } from '../src/engine/online-cycle';
import { INFER_MODELS } from '../src/routes/infer';

vi.mock('../src/lib/telegram', () => ({ sendTelegram: vi.fn(async () => 1) }));
vi.mock('../src/lib/db', () => ({
  nowIso: () => new Date().toISOString(),
  write: async (env, _meta, stmts) => env.DB.batch(Array.isArray(stmts) ? stmts : [stmts]),
}));

const { DatabaseSync } = globalThis.process.getBuiltinModule('node:sqlite');
const root = resolve(globalThis.process.cwd(), '..', 'migrations');
const MIGRATIONS = ['0055_prediction_jobs.sql', '0059_online_cycle.sql'].map(f => readFileSync(resolve(root, f), 'utf8')).join('\n');
const fx = JSON.parse(readFileSync(resolve(globalThis.process.cwd(), 'test', 'fixtures', 'combiner-parity.json'), 'utf8'));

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

let db, env;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(MIGRATIONS);
  env = { DB: d1(db) };
});

// IST helpers: 2026-11-03 is a Tuesday. 10:00 IST = 04:30 UTC.
const ist = (hhmm, day = '2026-11-03') => new Date(`${day}T${hhmm}:00+05:30`);

describe('when a cycle opens', () => {
  it('opens on each 15-minute grid minute of a session weekday', () => {
    expect(shouldOpenCycle(ist('09:30'), null)).toBe(true);
    expect(shouldOpenCycle(ist('10:15'), null)).toBe(true);
    expect(shouldOpenCycle(ist('15:15'), null)).toBe(true);
  });
  it('does not open off the grid, outside the session, or at weekends', () => {
    expect(shouldOpenCycle(ist('10:07'), null)).toBe(false);
    expect(shouldOpenCycle(ist('09:15'), null)).toBe(false);
    expect(shouldOpenCycle(ist('15:30'), null)).toBe(false);
    expect(shouldOpenCycle(ist('10:00', '2026-11-08'), null)).toBe(false);   // Sunday
  });
  it('does not open twice in the same slot', () => {
    const now = ist('10:15');
    expect(shouldOpenCycle(now, new Date(now.getTime() - 5 * 60_000).toISOString())).toBe(false);
    expect(shouldOpenCycle(now, new Date(now.getTime() - 15 * 60_000).toISOString())).toBe(true);
  });
});

function seedCycle({ id, createdAt, status = 'DONE', spot = 22000, freshness = { missing: [], market_open: true }, outputs }) {
  db.prepare(`INSERT INTO prediction_cycles (id, created_at, deadline_at, status, inputs_json, kind, slot, spot, freshness_json)
    VALUES (?, ?, ?, ?, '{}', 'SCHEDULED', ?, ?, ?)`).run(id, createdAt, createdAt, status, '2026-11-03T10:15', spot, JSON.stringify(freshness));
  for (const model of INFER_MODELS) {
    const out = outputs?.[model];
    db.prepare(`INSERT INTO prediction_jobs (id, cycle_id, model, status, input_json, result_json, error, created_at, deadline_at)
      VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?)`).run(`${id}-${model}`, id, model, out ? 'DONE' : 'EXPIRED', out ? JSON.stringify(out) : null,
      out ? null : 'no answer from the laptop', createdAt, createdAt);
  }
}

describe('combining a fully answered cycle', () => {
  it('stores one forecast whose outlook and status match the Python combiner', async () => {
    const reliable = fx.cases[1];   // the synthetic-reliable case: both directional models beat the baseline
    seedCycle({ id: 'cyc-1', createdAt: '2026-11-03T04:45:00.000Z', outputs: reliable.outputs });
    const r = await finalizeOnlineCycles(env, new Date('2026-11-03T04:50:00.000Z'));
    expect(r.combined).toBe(1);
    const row = db.prepare("SELECT outlook, status, primary_horizon, payload_json FROM online_predictions WHERE cycle_id = 'cyc-1'").get();
    expect(row.outlook).toBe(reliable.expected.outlook);
    expect(row.status).toBe(reliable.expected.status);
    expect(row.primary_horizon).toBe(reliable.expected.primary_horizon);
    expect(JSON.parse(row.payload_json).horizons['1'].probabilities).toEqual(reliable.expected.horizons['1'].probabilities);
  });

  it('marks a cycle combined once, so a retry does not publish it twice', async () => {
    seedCycle({ id: 'cyc-2', createdAt: '2026-11-03T04:45:00.000Z', outputs: fx.cases[0].outputs });
    await finalizeOnlineCycles(env, new Date('2026-11-03T04:50:00.000Z'));
    const again = await finalizeOnlineCycles(env, new Date('2026-11-03T04:51:00.000Z'));
    expect(again.combined).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM online_predictions WHERE cycle_id = 'cyc-2'").get().n).toBe(1);
  });

  it('publishes nothing for a cycle the laptop did not answer in full', async () => {
    seedCycle({ id: 'cyc-3', createdAt: '2026-11-03T04:45:00.000Z', status: 'LAPTOP_OFFLINE', outputs: fx.cases[0].outputs });
    const r = await finalizeOnlineCycles(env, new Date('2026-11-03T04:50:00.000Z'));
    expect(r.combined).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM online_predictions').get().n).toBe(0);
  });
});

describe('retention', () => {
  it('retires cycles and their jobs older than three days, and keeps recent ones', async () => {
    seedCycle({ id: 'old', createdAt: '2026-10-25T04:45:00.000Z', status: 'LAPTOP_OFFLINE', outputs: undefined });
    seedCycle({ id: 'new', createdAt: '2026-11-03T04:45:00.000Z', status: 'LAPTOP_OFFLINE', outputs: undefined });
    const r = await finalizeOnlineCycles(env, new Date('2026-11-03T05:00:00.000Z'));
    expect(r.retired).toBe(1);
    expect(db.prepare("SELECT id FROM prediction_cycles ORDER BY id").all().map(x => x.id)).toEqual(['new']);
    expect(db.prepare("SELECT COUNT(*) AS n FROM prediction_jobs WHERE cycle_id = 'old'").get().n).toBe(0);
  });
});
