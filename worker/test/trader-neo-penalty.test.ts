import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { NEO_KILL, NEO_PENALTY, NEO_REGENERATED_TRUST, penaliseTraderNeo } from '../src/agents/lifecycle';

vi.mock('../src/lib/telegram', () => ({ sendTelegram: vi.fn(async () => undefined) }));

interface TestDatabase {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined; all(...args: unknown[]): Record<string, unknown>[]; run(...args: unknown[]): { changes: number | bigint } };
}
const runtime = (globalThis as unknown as { process: { getBuiltinModule(name: string): unknown } }).process;
const { DatabaseSync } = runtime.getBuiltinModule('node:sqlite') as { DatabaseSync: new (path: string) => TestDatabase };

let sqlite: TestDatabase;
let env: Env;

// A minimal D1-style wrapper over node:sqlite, enough for the statements the penalty uses.
function shim(db: TestDatabase): Env {
  const prepare = (sql: string) => {
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => { args = values; return statement; },
      first: async () => db.prepare(sql).get(...args) ?? null,
      run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
      all: async () => ({ results: db.prepare(sql).all(...args) }),
    };
    return statement;
  };
  const DB = { prepare, batch: async (statements: { run(): Promise<unknown> }[]) => Promise.all(statements.map(item => item.run())) };
  return { DB } as unknown as Env;
}

function trust(): { trust_score: number; generation: number; state: string } {
  return sqlite.prepare("SELECT trust_score, generation, state FROM agent_scorecards WHERE agent = 'trader_neo'").get() as { trust_score: number; generation: number; state: string };
}

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE coordinator_events (id INTEGER PRIMARY KEY, at TEXT DEFAULT CURRENT_TIMESTAMP, detail TEXT);
    CREATE TABLE db_operation_logs (target_table TEXT, operation_type TEXT, record_count INTEGER, status TEXT, source TEXT, detailed_reason TEXT);
    CREATE TABLE agent_scorecards (agent TEXT PRIMARY KEY, trust_score REAL, generation INTEGER, rewards INTEGER DEFAULT 0, punishments INTEGER DEFAULT 0, state TEXT DEFAULT 'TRUSTED', updated_at TEXT);
    CREATE TABLE agent_state (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE agent_lifecycle (id TEXT PRIMARY KEY, agent TEXT NOT NULL, generation INTEGER NOT NULL,
      event TEXT NOT NULL CHECK (event IN ('WARNED', 'KILLED', 'REGENERATED', 'UPGRADED')), trust_before REAL, trust_after REAL, detail TEXT, at TEXT NOT NULL);
    INSERT INTO agent_scorecards (agent, trust_score, generation) VALUES ('trader_neo', 50, 1);
  `);
  env = shim(sqlite);
});

describe('Trader Neo penalty (user decision 2026-10-27)', () => {
  it('a missed majority suggestion costs 5 trust and does not regenerate above 30', async () => {
    await penaliseTraderNeo(env, 'majority BULLISH not executed (NO_TRADE)');
    expect(NEO_PENALTY).toBe(5);
    expect(trust()).toEqual({ trust_score: 45, generation: 1, state: 'TRUSTED' });
    const history = JSON.parse((sqlite.prepare("SELECT value_json FROM agent_state WHERE key = 'trader_neo.penalties'").get() as { value_json: string }).value_json) as { trust_after: number }[];
    expect(history.map(item => item.trust_after)).toEqual([45]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM agent_lifecycle').get()).toEqual({ n: 0 });
  });

  it('kills and regenerates Trader Neo with the same name at 100 when trust falls below 30', async () => {
    sqlite.exec("UPDATE agent_scorecards SET trust_score = 32 WHERE agent = 'trader_neo'");
    await penaliseTraderNeo(env, 'majority BEARISH not executed (REJECTED)');
    expect(NEO_KILL).toBe(30);
    expect(trust()).toEqual({ trust_score: NEO_REGENERATED_TRUST, generation: 2, state: 'TRUSTED' });
    const events = sqlite.prepare('SELECT event, generation FROM agent_lifecycle ORDER BY at, event').all();
    expect(events).toEqual(expect.arrayContaining([{ event: 'KILLED', generation: 1 }, { event: 'REGENERATED', generation: 2 }]));
  });

  it('kills exactly at the threshold boundary: 35 -> 30 is not below 30, 31 -> 26 is', async () => {
    sqlite.exec("UPDATE agent_scorecards SET trust_score = 35 WHERE agent = 'trader_neo'");
    await penaliseTraderNeo(env, 'boundary');
    expect(trust().generation).toBe(1);
    expect(trust().trust_score).toBe(30);
    await penaliseTraderNeo(env, 'boundary again');
    expect(trust()).toEqual({ trust_score: NEO_REGENERATED_TRUST, generation: 2, state: 'TRUSTED' });
  });
});
