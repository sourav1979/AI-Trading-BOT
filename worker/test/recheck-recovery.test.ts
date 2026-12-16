import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import * as aiRoutes from '../src/routes/ai';
import { recheckExhausted } from '../src/ai/exhaustion';

interface TestDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: unknown[]): Record<string, unknown> | undefined;
    all(...args: unknown[]): Record<string, unknown>[];
    run(...args: unknown[]): { changes: number | bigint; lastInsertRowid?: number | bigint };
  };
}

const runtime = (globalThis as unknown as { process: { getBuiltinModule(name: string): unknown } }).process;
const { DatabaseSync } = runtime.getBuiltinModule('node:sqlite') as { DatabaseSync: new (path: string) => TestDatabase };

let sqlite: TestDatabase;
let env: Env;

function makeEnv(db: TestDatabase): Env {
  const prepare = (sql: string) => {
    let args: unknown[] = [];
    const stmt = {
      bind: (...values: unknown[]) => { args = values; return stmt; },
      first: async () => db.prepare(sql).get(...args) ?? null,
      run: async () => {
        const r = db.prepare(sql).run(...args);
        return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid ?? 0) } };
      },
      all: async () => ({ results: db.prepare(sql).all(...args) }),
    };
    return stmt;
  };
  return { DB: { prepare } } as unknown as Env;
}

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE ai_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider_type TEXT NOT NULL,
      base_url TEXT,
      model TEXT NOT NULL,
      api_key_enc TEXT NOT NULL,
      api_key_last4 TEXT NOT NULL DEFAULT '0000',
      extra_enc TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_test_at TEXT,
      last_test_status TEXT,
      last_test_detail TEXT,
      exhausted_kind TEXT,
      exhausted_at TEXT,
      exhausted_detail TEXT,
      revive_at TEXT,
      revive_basis TEXT,
      next_check_at TEXT
    );
    CREATE TABLE ai_usage_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      provider_id TEXT NOT NULL,
      purpose TEXT NOT NULL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      latency_ms INTEGER,
      status TEXT NOT NULL,
      error TEXT,
      run_id TEXT,
      trade_id TEXT,
      cost_usd REAL
    );
    CREATE TABLE system_error_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      component TEXT NOT NULL,
      severity TEXT NOT NULL,
      message TEXT NOT NULL,
      stack TEXT,
      context_json TEXT
    );
  `);
  env = makeEnv(sqlite);
  vi.spyOn(aiRoutes, 'providerConfig').mockImplementation(async (_env, row: any) => ({
    provider_type: row.provider_type,
    base_url: row.base_url,
    model: row.model,
    apiKey: 'test-key',
    extra: {},
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('recheckExhausted recovery of failed models', () => {
  it('clears exhaustion and promotes last_test_status to PASS on non-empty availability reply', async () => {
    sqlite.exec(`
      INSERT INTO ai_providers (id, name, provider_type, base_url, model, api_key_enc, enabled, last_test_at, last_test_status, last_test_detail, exhausted_kind, next_check_at)
      VALUES ('p_quota', 'Gemma Free', 'openai_compatible', 'https://openrouter.ai/api/v1', 'google/gemma-4-31b-it:free', 'enc', 1, '2026-11-11T10:00:00.000Z', 'FAIL', '✓ Decrypt stored key · ✗ Live request', 'QUOTA', '2020-01-01T00:00:00.000Z');
    `);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      choices: [{ message: { content: 'OK' } }],
      usage: { prompt_tokens: 9, completion_tokens: 1 },
    })));

    await recheckExhausted(env);

    const row = sqlite.prepare("SELECT exhausted_kind, last_test_status, last_test_detail, last_test_at FROM ai_providers WHERE id = 'p_quota'").get() as Record<string, unknown>;
    expect(row.exhausted_kind).toBeNull();
    expect(row.last_test_status).toBe('PASS');
    expect(row.last_test_detail).toBe('✓ Decrypt stored key · ✓ Live request (auto-recheck)');
    expect(String(row.last_test_at)).not.toBe('2026-11-11T10:00:00.000Z');
  });

  it('recovers already-unexhausted models that passed RECHECK after a prior FAIL, without retrying unrelated failures', async () => {
    sqlite.exec(`
      INSERT INTO ai_providers (id, name, provider_type, base_url, model, api_key_enc, enabled, last_test_at, last_test_status, exhausted_kind)
      VALUES
        ('p_stuck', 'Gemma Stuck', 'openai_compatible', 'https://openrouter.ai/api/v1', 'google/gemma-4-31b-it:free', 'enc', 1, '2026-11-11T10:27:45.000Z', 'FAIL', NULL),
        ('p_broken', 'Broken Model', 'openai_compatible', 'https://openrouter.ai/api/v1', 'bad/model', 'enc', 1, '2026-11-11T10:27:45.000Z', 'FAIL', NULL);
      INSERT INTO ai_usage_log (at, provider_id, purpose, status) VALUES
        ('2026-11-11T11:26:06.000Z', 'p_stuck', 'RECHECK', 'OK'),
        ('2026-11-11T10:00:00.000Z', 'p_broken', 'RECHECK', 'OK');
    `);
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      choices: [{ message: { content: 'OK' } }],
      usage: { prompt_tokens: 9, completion_tokens: 1 },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await recheckExhausted(env);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const stuck = sqlite.prepare("SELECT last_test_status, last_test_detail FROM ai_providers WHERE id = 'p_stuck'").get() as Record<string, unknown>;
    const broken = sqlite.prepare("SELECT last_test_status FROM ai_providers WHERE id = 'p_broken'").get() as Record<string, unknown>;
    expect(stuck.last_test_status).toBe('PASS');
    expect(stuck.last_test_detail).toBe('✓ Decrypt stored key · ✓ Live request (auto-recheck)');
    expect(broken.last_test_status).toBe('FAIL');
  });

  it('does not promote last_test_status to PASS when the reply has empty text', async () => {
    sqlite.exec(`
      INSERT INTO ai_providers (id, name, provider_type, base_url, model, api_key_enc, enabled, last_test_at, last_test_status, exhausted_kind, next_check_at)
      VALUES ('p_empty', 'Empty Reply', 'openai_compatible', 'https://openrouter.ai/api/v1', 'some/thinking-model', 'enc', 1, '2026-11-11T10:00:00.000Z', 'FAIL', 'QUOTA', '2020-01-01T00:00:00.000Z');
    `);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
      choices: [{ message: { content: null, reasoning: 'thinking...' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 9, completion_tokens: 32 },
    })));

    await recheckExhausted(env);

    const row = sqlite.prepare("SELECT exhausted_kind, last_test_status FROM ai_providers WHERE id = 'p_empty'").get() as Record<string, unknown>;
    expect(row.exhausted_kind).toBeNull();
    expect(row.last_test_status).toBe('FAIL');
  });
});
