// Local models as shadow voters (orchestration step 2) and the voting-eligibility rule (step 6). Real migration 0057 in SQLite.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { directionOf, judgeShadowVotes, recordShadowVotes, shadowCorrect, votingEligibility, MIN_JUDGED, SHADOW_DAYS } from '../src/ai/local-shadow';

vi.mock('../src/lib/telegram', () => ({ sendTelegram: vi.fn(async () => 1) }));

const { DatabaseSync } = globalThis.process.getBuiltinModule('node:sqlite');
const MIGRATION = readFileSync(resolve(globalThis.process.cwd(), '..', 'migrations', '0057_local_shadow_votes.sql'), 'utf8');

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
  db.exec(MIGRATION);
  db.exec('CREATE TABLE agent_state (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)');
  env = { DB: d1(db) };
});

describe('direction and correctness', () => {
  it('takes the highest probability; ties and no clear winner are SIDEWAYS', () => {
    expect(directionOf({ bullish: 0.5, bearish: 0.3, sideways: 0.2 })).toBe('BULLISH');
    expect(directionOf({ bullish: 0.2, bearish: 0.6, sideways: 0.2 })).toBe('BEARISH');
    expect(directionOf({ bullish: 0.4, bearish: 0.4, sideways: 0.2 })).toBe('SIDEWAYS');
  });
  it('judges BULLISH and BEARISH against the move from spot to close; SIDEWAYS and missing data are not judged', () => {
    expect(shadowCorrect('BULLISH', 22000, 22100)).toBe(1);
    expect(shadowCorrect('BULLISH', 22000, 21900)).toBe(0);
    expect(shadowCorrect('BEARISH', 22000, 21900)).toBe(1);
    expect(shadowCorrect('SIDEWAYS', 22000, 22100)).toBeNull();
    expect(shadowCorrect('BULLISH', null, 22100)).toBeNull();
  });
});

describe('recording and judging shadow votes', () => {
  const votes = [
    { model: 'xgboost_intraday', horizon: 0, bullish: 0.7, bearish: 0.2, sideways: 0.1 },
    { model: 'lightgbm', horizon: 1, bullish: 0.2, bearish: 0.3, sideways: 0.5 },
    { model: 'Bad Name!', horizon: 0, bullish: 0.5, bearish: 0.3, sideways: 0.2 },   // invalid name: skipped
    { model: 'hmm', horizon: 11, bullish: 0.5, bearish: 0.3, sideways: 0.2 },          // invalid horizon: skipped
    { model: 'egarch', horizon: 0, bullish: 1.5, bearish: 0, sideways: 0 },            // invalid probability: skipped
  ];

  it('stores only valid votes, with their direction', async () => {
    const n = await recordShadowVotes(env, 'p1', '2026-11-03T10:00:00.000Z', 22000, votes);
    expect(n).toBe(2);
    const rows = db.prepare('SELECT model, horizon, direction FROM local_model_votes ORDER BY model').all();
    expect(rows).toEqual([{ model: 'lightgbm', horizon: 1, direction: 'SIDEWAYS' }, { model: 'xgboost_intraday', horizon: 0, direction: 'BULLISH' }]);
  });

  it('ignores a payload with no votes and a repeated prediction', async () => {
    expect(await recordShadowVotes(env, 'p1', '2026-11-03T10:00:00.000Z', 22000, undefined)).toBe(0);
    await recordShadowVotes(env, 'p1', '2026-11-03T10:00:00.000Z', 22000, votes);
    expect(await recordShadowVotes(env, 'p1', '2026-11-03T10:00:00.000Z', 22000, votes)).toBe(0);
  });

  it('judges same-day (horizon 0) calls at the close and leaves other horizons alone', async () => {
    await recordShadowVotes(env, 'p1', '2026-11-03T10:00:00.000Z', 22000, votes);
    const judged = await judgeShadowVotes(env, '2026-11-03T00:00:00.000Z', '2026-11-04T00:00:00.000Z', 22150);
    expect(judged).toBe(1);
    const row = db.prepare("SELECT judged, correct FROM local_model_votes WHERE model = 'xgboost_intraday'").get();
    expect(row).toEqual({ judged: 1, correct: 1 });
    expect(db.prepare("SELECT judged FROM local_model_votes WHERE model = 'lightgbm'").get().judged).toBeNull();
  });
});

describe('voting eligibility (step 6)', () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  const firstAt = new Date(now - SHADOW_DAYS * 86_400_000 - 1000).toISOString();
  it('is not eligible before the shadow period has run', () => {
    expect(votingEligibility({ firstAt: new Date(now - 10 * 86_400_000).toISOString(), now, judged: 100, correct: 80 }).eligible).toBe(false);
  });
  it('is not eligible with too few judged calls or an accuracy below the floor', () => {
    expect(votingEligibility({ firstAt, now, judged: MIN_JUDGED - 1, correct: MIN_JUDGED - 1 }).eligible).toBe(false);
    expect(votingEligibility({ firstAt, now, judged: 100, correct: 49 }).eligible).toBe(false);
  });
  it('is eligible after 30 days with enough calls at or above 50%', () => {
    const s = votingEligibility({ firstAt, now, judged: 100, correct: 50 });
    expect(s.eligible).toBe(true);
    expect(s.accuracy).toBe(0.5);
  });
});
