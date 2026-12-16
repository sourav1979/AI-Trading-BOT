import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { penalizeOnce, plantSlot, recordCanaryOutcome, resolveCanaryFindings } from '../src/agents/coordinator';
import { runAgent } from '../src/agents/core';

vi.mock('../src/lib/telegram', () => ({ sendTelegram: vi.fn(async () => undefined), }));

interface TestDatabase {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined; all(...args: unknown[]): Record<string, unknown>[]; run(...args: unknown[]): { changes: number | bigint; lastInsertRowid?: number | bigint } };
}
const runtime = (globalThis as unknown as { process: { getBuiltinModule(name: string): unknown } }).process;
const { DatabaseSync } = runtime.getBuiltinModule('node:sqlite') as { DatabaseSync: new (path: string) => TestDatabase };

let sqlite: TestDatabase;

// A minimal D1-style wrapper over node:sqlite, enough for the statements these paths use.
function shim(db: TestDatabase): Env {
  const prepare = (sql: string) => {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => { args = values; return statement; },
      first: async () => db.prepare(sql).get(...args) ?? null,
      run: async () => {
        const r = db.prepare(sql).run(...args);
        return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid ?? 0) } };
      },
      all: async () => ({ results: db.prepare(sql).all(...args) }),
    };
    return statement;
  };
  const DB = { prepare, batch: async (statements: { run(): Promise<unknown> }[]) => Promise.all(statements.map(item => item.run())) };
  return { DB } as unknown as Env;
}

let env: Env;
const trust = () => (sqlite.prepare("SELECT trust_score FROM agent_scorecards WHERE agent = 'data_pipeline'").get() as { trust_score: number }).trust_score;

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE agent_scorecards (agent TEXT PRIMARY KEY, trust_score REAL, generation INTEGER, rewards INTEGER DEFAULT 0, punishments INTEGER DEFAULT 0, state TEXT DEFAULT 'TRUSTED', updated_at TEXT);
    CREATE TABLE agent_state (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE agent_lifecycle (id TEXT PRIMARY KEY, agent TEXT NOT NULL, generation INTEGER NOT NULL, event TEXT NOT NULL, trust_before REAL, trust_after REAL, detail TEXT, at TEXT NOT NULL);
    CREATE TABLE agent_heartbeats (agent TEXT PRIMARY KEY, last_run_at TEXT, last_status TEXT, next_due_at TEXT);
    CREATE TABLE agent_evidence (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, run_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), checks_performed INTEGER, rows_examined INTEGER, input_hash TEXT, summary TEXT);
    CREATE TABLE agent_findings (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, severity TEXT, title TEXT, detail TEXT, evidence_json TEXT, suggested_action TEXT,
      fingerprint TEXT, first_seen_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), last_seen_at TEXT, resolved_at TEXT, notified_at TEXT, occurrences INTEGER DEFAULT 1, is_canary INTEGER DEFAULT 0, scope TEXT);
    CREATE TABLE canary_tests (id INTEGER PRIMARY KEY AUTOINCREMENT, planted_at TEXT DEFAULT CURRENT_TIMESTAMP, target_agent TEXT NOT NULL, canary_type TEXT NOT NULL,
      detected_at TEXT, outcome TEXT, canary_id TEXT);
    CREATE TABLE canary_sandbox (id TEXT PRIMARY KEY, target_agent TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, planted_at TEXT DEFAULT CURRENT_TIMESTAMP, caught_at TEXT);
    INSERT INTO canary_sandbox (id, target_agent, kind, payload) VALUES ('cn_a', 'security', 'login_flood', '{}'), ('cn_b', 'security', 'login_flood', '{}');
    INSERT INTO agent_scorecards (agent, trust_score, generation) VALUES ('data_pipeline', 80, 1);
  `);
  env = shim(sqlite);
});

describe('penalties are applied once per incident', () => {
  it('a repeated incident key moves trust once, however many manager runs see it', async () => {
    expect(await penalizeOnce(env, 'zero.data_pipeline.7', 'data_pipeline', -15, 'punishments')).toBe(true);
    expect(await penalizeOnce(env, 'zero.data_pipeline.7', 'data_pipeline', -15, 'punishments')).toBe(false);
    expect(await penalizeOnce(env, 'zero.data_pipeline.7', 'data_pipeline', -15, 'punishments')).toBe(false);
    expect(trust()).toBe(65);
  });

  it('a different incident is scored separately', async () => {
    await penalizeOnce(env, 'zero.data_pipeline.7', 'data_pipeline', -15, 'punishments');
    await penalizeOnce(env, 'zero.data_pipeline.8', 'data_pipeline', -15, 'punishments');
    expect(trust()).toBe(50);
  });
});

describe('canary findings are closed only for their own canary', () => {
  it('two canaries with the same title keep separate findings, and closing one leaves the other open', async () => {
    await runAgent(env, 'security', 5, async run => {
      run.find({ severity: 'CRITICAL', title: '[CANARY] login flood not caught', canaryId: 'cn_a' });
      run.find({ severity: 'CRITICAL', title: '[CANARY] login flood not caught', canaryId: 'cn_b' });
    });
    const rows = () => sqlite.prepare("SELECT scope, resolved_at FROM agent_findings WHERE is_canary = 1 ORDER BY scope").all() as { scope: string; resolved_at: string | null }[];
    expect(rows().map(r => r.scope)).toEqual(['canary:cn_a', 'canary:cn_b']);
    await resolveCanaryFindings(env, 'cn_a');
    expect(rows()).toEqual([
      expect.objectContaining({ scope: 'canary:cn_a', resolved_at: expect.any(String) }),
      expect.objectContaining({ scope: 'canary:cn_b', resolved_at: null }),
    ]);
  });
});

describe('canary outcomes are attributed to the exact canary', () => {
  it('judging one canary never changes the outcome of another of the same agent and kind', async () => {
    sqlite.exec(`INSERT INTO canary_tests (target_agent, canary_type, canary_id) VALUES ('security', 'login_flood', 'cn_1'), ('security', 'login_flood', 'cn_2');`);
    await recordCanaryOutcome(env, 'cn_1', 'CAUGHT', '2026-10-28T10:00:00Z');
    const outcomes = () => sqlite.prepare("SELECT canary_id, outcome FROM canary_tests ORDER BY canary_id").all() as { canary_id: string; outcome: string | null }[];
    expect(outcomes()).toEqual([{ canary_id: 'cn_1', outcome: 'CAUGHT' }, { canary_id: 'cn_2', outcome: null }]);
    await recordCanaryOutcome(env, 'cn_2', 'MISSED', null);
    expect(outcomes()).toEqual([{ canary_id: 'cn_1', outcome: 'CAUGHT' }, { canary_id: 'cn_2', outcome: 'MISSED' }]);
  });

  it('keeps the first outcome if a canary is judged again', async () => {
    sqlite.exec(`INSERT INTO canary_tests (target_agent, canary_type, canary_id) VALUES ('security', 'login_flood', 'cn_3');`);
    await recordCanaryOutcome(env, 'cn_3', 'MISSED', null);
    await recordCanaryOutcome(env, 'cn_3', 'CAUGHT', '2026-10-28T10:05:00Z');
    expect((sqlite.prepare("SELECT outcome FROM canary_tests WHERE canary_id = 'cn_3'").get() as { outcome: string }).outcome).toBe('MISSED');
  });
});

describe('canary planting is one slot, not every manager run', () => {
  const ist = (hhmm: string) => new Date(`2026-10-28T${hhmm}:00Z`);   // a Wednesday; IST wall clock in UTC fields
  it('plants at 08:30 IST pre-market, and only at that minute', () => {
    expect(plantSlot(ist('08:30'), 0)).toBe(true);
    expect(plantSlot(ist('08:31'), 0)).toBe(false);
    expect(plantSlot(ist('08:00'), 0)).toBe(false);
  });

  it('plants only on the hour in the chosen session hours, never mid-hour or outside the session', () => {
    expect(plantSlot(ist('10:00'), 0)).toBe(true);   // seed 0 → hours 10, 12, 14
    expect(plantSlot(ist('10:05'), 0)).toBe(false);
    expect(plantSlot(ist('11:00'), 0)).toBe(false);
    expect(plantSlot(ist('20:00'), 0)).toBe(false);
  });

  it('plants at most four times in a whole day, whatever the cadence of the manager', () => {
    let planted = 0;
    for (let m = 0; m < 24 * 60; m++) {
      const d = new Date(Date.UTC(2026, 9, 28, 0, m));
      if (plantSlot(d, 1)) planted++;
    }
    expect(planted).toBeLessThanOrEqual(4);
  });
});

describe('an agent run that fails part-way does not clear open incidents', () => {
  it('keeps an open finding when the run threw before rechecking it', async () => {
    // Run 1 completes and reports the problem.
    await runAgent(env, 'security', 5, async run => { run.check('probe'); run.find({ severity: 'WARN', title: 'probe failing' }); });
    // Run 2 throws part-way through, so it never rechecks the problem.
    await runAgent(env, 'security', 5, async () => { throw new Error('timeout reading probe'); });
    const open = sqlite.prepare("SELECT COUNT(*) AS n FROM agent_findings WHERE agent = 'security' AND title = 'probe failing' AND resolved_at IS NULL").get() as { n: number };
    expect(open.n).toBe(1);
  });

  it('a scoped problem stays open when its check did not complete, and resolves once that check completes', async () => {
    await runAgent(env, 'security', 5, async run => { run.check('login'); run.find({ severity: 'WARN', title: 'login probe failing', scope: 'login' }); run.find({ severity: 'WARN', title: 'webhook probe failing', scope: 'webhook' }); });
    // Run 2 completes only the login check and no longer reports either problem: the webhook problem was not rechecked.
    await runAgent(env, 'security', 5, async run => { run.check('login'); run.completeScope('login'); });
    const open = (title: string) => (sqlite.prepare("SELECT COUNT(*) AS n FROM agent_findings WHERE agent = 'security' AND title = ? AND resolved_at IS NULL").get(title) as { n: number }).n;
    expect(open('login probe failing')).toBe(0);
    expect(open('webhook probe failing')).toBe(1);
    // Run 3 completes the webhook check and no longer reports it: now it resolves.
    await runAgent(env, 'security', 5, async run => { run.check('webhook'); run.completeScope('webhook'); });
    expect(open('webhook probe failing')).toBe(0);
  });

  it('a completed run that no longer reports the problem still resolves it', async () => {
    await runAgent(env, 'security', 5, async run => { run.check('probe'); run.find({ severity: 'WARN', title: 'probe failing' }); });
    await runAgent(env, 'security', 5, async run => { run.check('probe'); });
    const open = sqlite.prepare("SELECT COUNT(*) AS n FROM agent_findings WHERE agent = 'security' AND title = 'probe failing' AND resolved_at IS NULL").get() as { n: number };
    expect(open.n).toBe(0);
  });
});
