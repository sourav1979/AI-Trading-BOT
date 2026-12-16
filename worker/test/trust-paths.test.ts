import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { rewardAllAgents } from '../src/trading/rewards';
import { punishAgents } from '../src/ai/improvement';
import { adjustTrust } from '../src/agents/coordinator';

vi.mock('../src/lib/telegram', () => ({ sendTelegram: vi.fn(async () => undefined) }));

interface TestDatabase {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined; all(...args: unknown[]): Record<string, unknown>[]; run(...args: unknown[]): { changes: number | bigint; lastInsertRowid?: number | bigint } };
}
const runtime = (globalThis as unknown as { process: { getBuiltinModule(name: string): unknown } }).process;
const { DatabaseSync } = runtime.getBuiltinModule('node:sqlite') as { DatabaseSync: new (path: string) => TestDatabase };

let sqlite: TestDatabase;
let env: Env;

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

const card = (agent: string) => sqlite.prepare('SELECT trust_score, generation, state FROM agent_scorecards WHERE agent = ?').get(agent) as { trust_score: number; generation: number; state: string };

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE coordinator_events (id INTEGER PRIMARY KEY, at TEXT DEFAULT CURRENT_TIMESTAMP, detail TEXT);
    CREATE TABLE db_operation_logs (target_table TEXT, operation_type TEXT, record_count INTEGER, status TEXT, source TEXT, detailed_reason TEXT);
    CREATE TABLE agent_scorecards (agent TEXT PRIMARY KEY, trust_score REAL, generation INTEGER, rewards INTEGER DEFAULT 0, punishments INTEGER DEFAULT 0, state TEXT DEFAULT 'TRUSTED', updated_at TEXT);
    CREATE TABLE agent_state (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE agent_lifecycle (id TEXT PRIMARY KEY, agent TEXT NOT NULL, generation INTEGER NOT NULL, event TEXT NOT NULL, trust_before REAL, trust_after REAL, detail TEXT, at TEXT NOT NULL);
    INSERT INTO agent_scorecards (agent, trust_score, generation, state) VALUES
      ('coordination_manager', 235, 2, 'DEGRADED'), ('data_pipeline', 80, 1, 'TRUSTED'), ('trader_neo', 40, 3, 'TRUSTED');
  `);
  env = shim(sqlite);
});

describe('agent rewards keep version and state in step with trust', () => {
  it('a profitable trade raises every agent and upgrades a version the new trust reaches', async () => {
    // 2% return on margin: 10 trust points for every agent.
    await rewardAllAgents(env, 'trade_1', 200, 10_000);

    const cm = card('coordination_manager');
    expect(cm.trust_score).toBe(245);
    expect(cm.generation).toBe(3);
    expect(cm.state).toBe('TRUSTED');
    expect(card('data_pipeline').trust_score).toBe(90);
    const upgrades = sqlite.prepare("SELECT agent FROM agent_lifecycle WHERE event = 'UPGRADED'").all();
    expect(upgrades.map(u => u.agent)).toContain('coordination_manager');
  });
});

describe('the daily improvement punishment', () => {
  it('moves ordinary agents but never Coordination Manager, and Trader Neo keeps its own rule', async () => {
    await punishAgents(env, '2026-10-30T11:00:00.000Z');

    expect(card('data_pipeline').trust_score).toBe(75);
    expect(card('coordination_manager').trust_score).toBe(235);
    // Trader Neo loses only its own 5 points: 40 → 35, still above the kill line of 30, so it is not regenerated.
    expect(card('trader_neo').trust_score).toBe(35);
    expect(card('trader_neo').generation).toBe(3);
  });

  it('a Coordination Manager penalty that takes Trader Neo below 30 regenerates it, not 0', async () => {
    await adjustTrust(env, 'trader_neo', -15, 'punishments');

    expect(card('trader_neo')).toMatchObject({ trust_score: 100, generation: 4, state: 'TRUSTED' });
  });

  it('a Trader Neo drop below the kill line regenerates it at 100 with the next generation', async () => {
    sqlite.exec("UPDATE agent_scorecards SET trust_score = 3 WHERE agent = 'trader_neo'");

    await punishAgents(env, '2026-10-30T11:00:00.000Z');

    expect(card('trader_neo')).toMatchObject({ trust_score: 100, generation: 4, state: 'TRUSTED' });
  });
});
