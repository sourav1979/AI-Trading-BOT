import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { candidates, providerCooldownMinutes } from '../src/ai/router';

describe('provider cooldown policy', () => {
  it('backs off unavailable configured models rather than repeatedly calling them', () => {
    expect(providerCooldownMinutes('HTTP 404: No upstream available for model gemma')).toBe(30);
    expect(providerCooldownMinutes('reply cut off at 3000 tokens')).toBe(15);
    expect(providerCooldownMinutes('reply contains no JSON object')).toBe(15);
    expect(providerCooldownMinutes('refiner: no answer within 120 s')).toBe(5);
  });
  it('leaves billing/quota to existing exhaustion handling', () => {
    expect(providerCooldownMinutes('HTTP 402: insufficient credits')).toBeNull();
    expect(providerCooldownMinutes('HTTP 429: rate limit')).toBeNull();
  });
  it('skips active cooldowns for prediction, not chat, and clears the effect after a successful Test', async () => {
    const runtime = (globalThis as unknown as { process: { getBuiltinModule(name: string): unknown } }).process;
    const { DatabaseSync } = runtime.getBuiltinModule('node:sqlite') as { DatabaseSync: new (path: string) => any };
    const database = new DatabaseSync(':memory:');
    database.exec(`CREATE TABLE ai_providers (id TEXT, model TEXT, enabled INTEGER, last_test_status TEXT, use_analysis INTEGER, use_refiner INTEGER, use_chat INTEGER, priority INTEGER, created_at TEXT, updated_at TEXT, last_test_at TEXT);
      CREATE TABLE agent_state (key TEXT, value_json TEXT, updated_at TEXT);
      INSERT INTO ai_providers VALUES ('p1','text-model',1,'PASS',1,1,1,1,'2020-01-01','2020-01-01','2020-01-01');`);
    const at = new Date().toISOString();
    database.prepare('INSERT INTO agent_state VALUES (?, ?, ?)').run('ai.cooldown.p1', JSON.stringify({ until: new Date(Date.now() + 60_000).toISOString() }), at);
    const env = { DB: { prepare: (sql: string) => ({ all: async () => ({ results: database.prepare(sql).all() }) }) } } as unknown as Env;
    expect(await candidates(env, 'analysis')).toHaveLength(0);
    expect(await candidates(env, 'chat')).toHaveLength(1);
    database.prepare('UPDATE ai_providers SET last_test_at = ?').run(new Date(Date.now() + 1000).toISOString());
    expect(await candidates(env, 'analysis')).toHaveLength(1);
    database.close();
  });
});
