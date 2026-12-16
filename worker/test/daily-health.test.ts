import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { runDailyHealth } from '../src/jobs/daily-health';

// A DB stub that records every statement; the claim insert reports `changes` rows so the test controls "already ran".
function fakeEnv(changes: number) {
  const sql: string[] = [];
  const prepare = (text: string) => {
    sql.push(text);
    return { bind: () => ({ run: async () => ({ meta: { changes } }), first: async () => null, all: async () => ({ results: [] }) }) };
  };
  return { env: { DB: { prepare } } as unknown as Env, sql };
}

describe('daily health run (00:00 IST)', () => {
  it('does nothing outside the 00:00 IST minute', async () => {
    const { env, sql } = fakeEnv(1);
    expect(await runDailyHealth(env, Date.parse('2026-11-01T10:00:00+05:30'))).toBeNull();
    expect(sql).toHaveLength(0);
  });

  it('does not run twice on the same IST day', async () => {
    const { env, sql } = fakeEnv(0);
    expect(await runDailyHealth(env, Date.parse('2026-11-01T00:00:00+05:30'))).toBeNull();
    expect(sql).toHaveLength(1);
    expect(sql[0]).toMatch(/INSERT OR IGNORE INTO agent_state/);
  });
});
