import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { runAgent } from '../src/agents/core';
import { communicationFlow } from '../src/agents/checks';

vi.mock('../src/lib/telegram', () => ({ sendTelegram: vi.fn(async () => undefined) }));
vi.mock('../src/routes/ai', () => ({
  testAiProvider: vi.fn(async (_env: any, id: string) => ({ status: 'PASS', steps: [] }))
}));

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
  return { DB: { prepare, batch: async (st: any[]) => Promise.all(st.map(s => s.run())) } } as unknown as Env;
}

describe('Communication Flow v5 — AI Model Health & Connectivity', () => {
  let env: Env;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_scorecards (agent TEXT PRIMARY KEY, trust_score REAL, generation INTEGER, rewards INTEGER DEFAULT 0, punishments INTEGER DEFAULT 0, state TEXT DEFAULT 'TRUSTED', updated_at TEXT);
      CREATE TABLE agent_state (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE agent_heartbeats (agent TEXT PRIMARY KEY, last_run_at TEXT, last_status TEXT, next_due_at TEXT);
      CREATE TABLE agent_evidence (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, run_at TEXT, checks_performed INTEGER, rows_examined INTEGER, input_hash TEXT, summary TEXT);
      CREATE TABLE agent_findings (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, severity TEXT, title TEXT, detail TEXT, evidence_json TEXT, suggested_action TEXT,
        fingerprint TEXT, first_seen_at TEXT, last_seen_at TEXT, resolved_at TEXT, notified_at TEXT, occurrences INTEGER DEFAULT 1, is_canary INTEGER DEFAULT 0, scope TEXT);
      CREATE TABLE agent_notices (id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT, severity TEXT, title TEXT, detail TEXT, action TEXT, created_at TEXT);
      CREATE TABLE db_operation_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT, target_table TEXT, operation_type TEXT, record_count INTEGER DEFAULT 0, source TEXT, detailed_reason TEXT, status TEXT);
      CREATE TABLE system_error_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT, error_source TEXT, component TEXT, severity TEXT, error_message TEXT, stack_trace TEXT, context_json TEXT);
      CREATE TABLE gateway_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT, created_at TEXT);
      CREATE TABLE daemon_heartbeats (daemon TEXT PRIMARY KEY, status TEXT, detail TEXT, last_seen_at TEXT);
      CREATE TABLE broker_connections (id INTEGER PRIMARY KEY, name TEXT, broker TEXT, session_status TEXT, session_expires_at TEXT);
      CREATE TABLE ai_system_settings (id INTEGER PRIMARY KEY, active_broker_id INTEGER, ai_active INTEGER DEFAULT 0, engine_running INTEGER DEFAULT 0);
      CREATE TABLE write_usage (day TEXT PRIMARY KEY, rejected_batches INTEGER DEFAULT 0);
      CREATE TABLE canary_sandbox (id TEXT PRIMARY KEY, target_agent TEXT, kind TEXT, payload TEXT, caught_at TEXT);
      CREATE TABLE ai_providers (id TEXT PRIMARY KEY, name TEXT, model TEXT, provider_type TEXT, base_url TEXT, priority INTEGER,
        enabled INTEGER DEFAULT 1, last_test_status TEXT, last_test_at TEXT, last_test_detail TEXT, exhausted_kind TEXT, exhausted_detail TEXT, next_check_at TEXT);

      INSERT INTO agent_scorecards (agent, trust_score, generation) VALUES ('communication_flow', 415, 5);
      INSERT INTO ai_system_settings (id, active_broker_id, ai_active, engine_running) VALUES (1, 1, 1, 1);
      INSERT INTO broker_connections (id, name, broker, session_status) VALUES (1, 'Angel One', 'angelone', 'CONNECTED');
    `);
    env = shim(sqlite);
  });

  it('verifies passing AI models and records checks and input metrics', async () => {
    sqlite.exec(`
      INSERT INTO ai_providers (id, name, model, provider_type, enabled, last_test_status, last_test_at)
      VALUES ('ai_1', 'Nvidia', 'nemotron', 'openai_compatible', 1, 'PASS', '2026-11-05T00:00:00Z');
      INSERT INTO ai_providers (id, name, model, provider_type, enabled, last_test_status, last_test_at)
      VALUES ('ai_2', 'SenseNova', 'sensenova-6.8', 'openai_compatible', 1, 'PASS', '2026-11-05T00:00:00Z');
    `);

    await runAgent(env, 'communication_flow', 5, communicationFlow);

    const hb = sqlite.prepare("SELECT last_status FROM agent_heartbeats WHERE agent = 'communication_flow'").get() as any;
    expect(hb.last_status).toBe('OK');

    const ev = sqlite.prepare("SELECT checks_performed FROM agent_evidence WHERE agent = 'communication_flow'").get() as any;
    expect(ev.checks_performed).toBeGreaterThanOrEqual(2);
  });

  it('auto-disables permanently failed AI models (HTTP 402/403) and reports finding', async () => {
    sqlite.exec(`
      INSERT INTO ai_providers (id, name, model, provider_type, enabled, last_test_status, last_test_at, last_test_detail, exhausted_detail)
      VALUES ('ai_jev', 'JEV', 'typesafe/jev-1.13', 'openai_compatible', 1, 'FAIL', '2026-11-05T00:00:00Z', 'HTTP 402: Insufficient credits. This account never purchased credits.', 'Insufficient credits');
    `);

    await runAgent(env, 'communication_flow', 5, communicationFlow);

    // Verify status was kept set accordingly in database
    const row = sqlite.prepare("SELECT enabled, last_test_status FROM ai_providers WHERE id = 'ai_jev'").get() as any;
    expect(row.enabled).toBe(0);
    expect(row.last_test_status).toBe('FAIL');

    // Verify finding was surfaced
    const finding = sqlite.prepare("SELECT title, detail FROM agent_findings WHERE agent = 'communication_flow' AND title LIKE '%disabled%'").get() as any;
    expect(finding).toBeTruthy();
    expect(finding.title).toContain('JEV disabled');
    expect(finding.detail).toContain('Insufficient credits');
  });

  it('raises CRITICAL when AI is active but all enabled models are failing or exhausted', async () => {
    sqlite.exec(`
      INSERT INTO ai_providers (id, name, model, provider_type, enabled, last_test_status, exhausted_kind, exhausted_detail)
      VALUES ('ai_gemma', 'OpenRouter Gemma', 'gemma:free', 'openai_compatible', 1, 'FAIL', 'QUOTA', 'Rate limit exceeded: free-models-per-day');
    `);

    await runAgent(env, 'communication_flow', 5, communicationFlow);

    const critical = sqlite.prepare("SELECT severity, title FROM agent_findings WHERE agent = 'communication_flow' AND severity = 'CRITICAL' AND title LIKE '%No healthy AI models%'").get() as any;
    expect(critical).toBeTruthy();
    expect(critical.title).toContain('No healthy AI models available');
  });

  it('catches synthetic ai_model_failure canary', async () => {
    sqlite.exec(`
      INSERT INTO canary_sandbox (id, target_agent, kind, payload)
      VALUES ('canary_ai_1', 'communication_flow', 'ai_model_failure', '{"name":"Mock AI","model":"mock/model","detail":"Simulated gateway 504"}');
    `);

    await runAgent(env, 'communication_flow', 5, communicationFlow);

    const canaryFinding = sqlite.prepare("SELECT title, detail, is_canary FROM agent_findings WHERE scope = 'canary:canary_ai_1'").get() as any;
    expect(canaryFinding).toBeTruthy();
    expect(canaryFinding.is_canary).toBe(1);
    expect(canaryFinding.title).toContain('[CANARY]');
  });
});
