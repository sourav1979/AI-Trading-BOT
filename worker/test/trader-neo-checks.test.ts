import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { AgentRun } from '../src/agents/core';
import { traderNeo } from '../src/agents/trader-neo';

interface TestDatabase {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined };
}
const runtime = (globalThis as unknown as { process: { getBuiltinModule(name: string): unknown } }).process;
const { DatabaseSync } = runtime.getBuiltinModule('node:sqlite') as { DatabaseSync: new (path: string) => TestDatabase };

let env: Env;

beforeEach(() => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE ai_system_settings (id INTEGER PRIMARY KEY, engine_running INTEGER, ai_active INTEGER);
    INSERT INTO ai_system_settings (id, engine_running, ai_active) VALUES (1, 0, 0);
  `);
  // Only the settings read runs on the idle path, so a single statement is enough.
  const DB = { prepare: (sql: string) => ({ first: async () => sqlite.prepare(sql).get() ?? null }) };
  env = { DB } as unknown as Env;
});

describe('Trader Neo idle runs', () => {
  it('records its gate check even when it returns early, so an idle minute is not zero work', async () => {
    const run = new AgentRun(env, 'trader_neo');
    await traderNeo(run);
    expect(run.checks).toBe(1);
  });
});
