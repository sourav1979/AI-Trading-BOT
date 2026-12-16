import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { advanceRoundtable, canResumeRoundtable, reviewFailureReason, parseDiscussion, queueRoundtable, reviewWindow, validReviewDate, MAX_REVIEW_REQUESTS, type RoundtableRow } from '../src/ai/roundtable';
import roundtableRoutes from '../src/routes/roundtable';
import { candidates, route, withinBudget } from '../src/ai/router';

vi.mock('../src/ai/router', () => ({ candidates: vi.fn(), withinBudget: vi.fn(), route: vi.fn(), extractJson: (raw: string) => JSON.parse(raw) }));
vi.mock('../src/lib/db', () => ({ nowIso: () => new Date().toISOString(), logSystemError: vi.fn(), write: async (_env: unknown, _meta: unknown, statement: { run: () => unknown }) => [await statement.run()] }));

const NOW = '2026-10-26T11:20:00.000Z';
afterEach(() => vi.useRealTimers());
const DATE = '2026-10-26';
const evidence = [{ id: 'E1', title: 'Recorded report', detail: 'No closed trades.' }];
const discussion = { message: 'There are too few trades to measure an edge.', findings: [{ kind: 'hypothesis', statement: 'Data coverage needs checking.', evidenceIds: ['E1'], test: 'Measure coverage in paper mode for 30 sessions.', acceptance: 'All expected sessions are present; report missing intervals.' }] };
const message = { ...discussion, role: 'Data Auditor', provider: 'Test provider', model: 'test-model', at: NOW, inputTokens: 100, outputTokens: 200 };
const stored = (over: Partial<RoundtableRow> = {}): RoundtableRow => ({ date: DATE, created_at: NOW, updated_at: NOW, status: 'QUEUED', trigger_source: 'MANUAL', evidence_json: JSON.stringify(evidence), messages_json: '[]', attempts: 0, lease_until: null, notice: null, failed_providers_json: '[]', role_failures: 0, request_budget: 8, deadline_at: null, ...over });

function fixture(initial: RoundtableRow | null = null) {
  const state = { row: initial, failMessageWrite: false, engine: 1, active: 1, learning: null as { at: string; snapshot_json: string } | null, sql: [] as string[] };
  const DB = { prepare(sql: string) {
    state.sql.push(sql);
    let args: unknown[] = [];
    const statement = {
      bind(...values: unknown[]) { args = values; return statement; },
      async first() {
        if (sql.includes('ai_system_settings')) return { engine_running: state.engine, ai_active: state.active };
        if (sql.includes('eod_reflections')) return { at: NOW, summary: 'No closed trades were recorded.' };
        if (sql.includes('daily_learning')) return state.learning;
        if (sql.includes('learning_roundtables')) {
          if (sql.includes("status IN ('QUEUED', 'RUNNING')") && !['QUEUED', 'RUNNING'].includes(state.row?.status ?? '')) return null;
          return state.row ? { ...state.row } : null;
        }
        throw new Error('Unexpected read: ' + sql);
      },
      async all() { return { results: [] }; },
      async run() {
        if (!sql.includes('learning_roundtables')) throw new Error('Non-roundtable mutation: ' + sql);
        if (sql.startsWith('INSERT')) {
          if (state.row) return { meta: { changes: 0 } };
          state.row = stored({ date: args[0] as string, created_at: args[1] as string, status: args[3] as string, evidence_json: args[5] as string, notice: args[6] as string | null, request_budget: args[7] as number, deadline_at: args[8] as string });
        } else if (sql.includes("trigger_source = 'MANUAL'")) {
          if (state.row?.status !== 'FAILED' || state.row.attempts !== args[5]) return { meta: { changes: 0 } };
          state.row = { ...state.row, status: 'QUEUED', trigger_source: 'MANUAL', updated_at: args[0] as string, deadline_at: args[1] as string, request_budget: args[2] as number, notice: args[3] as string, lease_until: null };
        } else if (sql.includes('created_at = ?')) {
          if (state.row?.status !== 'SKIPPED') return { meta: { changes: 0 } };
          state.row = { ...state.row, status: args[0] as string, request_budget: args[6] as number, deadline_at: args[7] as string };
        } else if (sql.includes('attempts = attempts + 1')) {
          if (state.row?.status !== 'QUEUED' || state.row.attempts !== args[3]) return { meta: { changes: 0 } };
          state.row = { ...state.row, status: 'RUNNING', attempts: state.row.attempts + 1, lease_until: args[0] as string };
        } else if (sql.includes('SET messages_json')) {
          if (state.failMessageWrite) throw new Error('D1 write unavailable');
          if (state.row?.status !== 'RUNNING' || state.row.lease_until !== args[5]) return { meta: { changes: 0 } };
          state.row = { ...state.row, messages_json: args[0] as string, status: args[1] as string, role_failures: 0, notice: args[3] as string | null, lease_until: null };
        } else if (sql.includes('SET failed_providers_json')) {
          if (state.row?.status !== 'RUNNING' || state.row.lease_until !== args[6]) return { meta: { changes: 0 } };
          state.row = { ...state.row, failed_providers_json: args[0] as string, role_failures: args[1] as number, status: args[2] as string, notice: args[3] as string, lease_until: null };
        } else if (sql.includes('SET status = ?, notice')) {
          if (!state.row || !['QUEUED', 'RUNNING'].includes(state.row.status)) return { meta: { changes: 0 } };
          state.row = { ...state.row, status: args[0] as string, notice: args[1] as string, lease_until: null };
        } else throw new Error('Unexpected mutation: ' + sql);
        return { meta: { changes: 1 } };
      },
    };
    return statement;
  } };
  return { state, env: { DB } as unknown as Env };
}

beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers(); vi.setSystemTime(new Date(NOW));
  vi.mocked(candidates).mockResolvedValue([{ id: 'p1', name: 'Test provider', exhausted_kind: null, next_check_at: null }] as Awaited<ReturnType<typeof candidates>>);
  vi.mocked(withinBudget).mockResolvedValue(true);
  vi.mocked(route).mockResolvedValue({ text: JSON.stringify(discussion), model: 'test-model', providerId: 'p1', providerName: 'Test provider', latencyMs: 10, inputTokens: 100, outputTokens: 200 });
});

describe('roundtable input and English output contracts', () => {
  it('rejects malformed, impossible and future dates', () => {
    expect(validReviewDate(DATE)).toBe(true);
    for (const date of ['2026-10-27', '2026-02-30', '2026-2-03', 'junk', null]) expect(validReviewDate(date)).toBe(false);
  });
  it('uses IST boundaries and excludes trading hours', () => {
    expect(reviewWindow(new Date('2026-10-26T03:29:59Z'))).toBe(true);
    expect(reviewWindow(new Date('2026-10-26T03:30:00Z'))).toBe(false);
    expect(reviewWindow(new Date('2026-10-26T11:14:59Z'))).toBe(false);
    expect(reviewWindow(new Date('2026-10-26T11:15:00Z'))).toBe(true);
  });
  it('preserves readable English with explicit hypotheses and evidence', () => {
    expect(parseDiscussion(JSON.stringify(discussion), evidence).message).toContain('too few trades');
  });
  it('rejects invented evidence, missing tests and oversized replies', () => {
    expect(() => parseDiscussion(JSON.stringify({ ...discussion, findings: [{ ...discussion.findings[0], evidenceIds: ['E99'] }] }), evidence)).toThrow('Unknown evidence');
    expect(() => parseDiscussion(JSON.stringify({ ...discussion, findings: [{ ...discussion.findings[0], acceptance: '' }] }), evidence)).toThrow();
    expect(() => parseDiscussion(JSON.stringify({ ...discussion, message: 'x'.repeat(1801) }), evidence)).toThrow();
  });
});

describe('advisory-only queue', () => {
  it('allows an explicitly approved manual review while both engine switches stay off', async () => {
    const { env, state } = fixture(); state.engine = 0; state.active = 0;
    await queueRoundtable(env, DATE, 'MANUAL', true);
    expect(state.row?.status).toBe('QUEUED');
    await advanceRoundtable(env);
    expect(route).toHaveBeenCalledTimes(1);
    expect(state.engine).toBe(0); expect(state.active).toBe(0);
    expect(state.sql.some(sql => /UPDATE ai_system_settings|INSERT INTO paper_trades/i.test(sql))).toBe(false);
  });
  it('still refuses manual reviews during trading hours', async () => {
    const { env } = fixture(); vi.setSystemTime(new Date('2026-10-26T06:00:00Z'));
    await expect(queueRoundtable(env, DATE, 'MANUAL', true)).rejects.toThrow('outside trading hours');
    expect(route).not.toHaveBeenCalled();
  });
  it('copies only allowlisted local-model and agent metrics into evidence', async () => {
    const { env, state } = fixture();
    state.learning = { at: NOW, snapshot_json: JSON.stringify({ apiKey: 'never-copy-this', agents: [{ agent: 'security', trust_score: 98, apiKey: 'private-agent-field' }], localModels: [{ model: 'xgboost', horizon: 1, n: 20, accuracy: 0.55, brier: 0.2, beats_baseline: false, secret: 'private-model-field' }] }) };
    await queueRoundtable(env, DATE, 'MANUAL', true);
    expect(state.row?.evidence_json).toContain('xgboost');
    expect(state.row?.evidence_json).toContain('rolling live30d');
    expect(state.row?.evidence_json).not.toMatch(/never-copy|private-agent|private-model/);
  });
  it('requires explicit consent even when the engine is stopped', async () => {
    const { env, state } = fixture(); state.engine = 0;
    await expect(queueRoundtable(env, DATE, 'MANUAL')).rejects.toThrow('Confirm');
    expect(route).not.toHaveBeenCalled(); expect(candidates).not.toHaveBeenCalled();
  });
  it('records an automatic skip without tokens', async () => {
    const { env, state } = fixture(); state.active = 0;
    await queueRoundtable(env, DATE, 'EOD');
    expect(state.row?.status).toBe('SKIPPED'); expect(route).not.toHaveBeenCalled();
  });
  it('captures date-bounded evidence, separating live and paper outcomes', async () => {
    const { env, state } = fixture(); await queueRoundtable(env, DATE, 'MANUAL', true);
    expect(state.row?.status).toBe('QUEUED');
    expect(state.sql.find(sql => sql.includes('AS closed_trades'))).toContain('GROUP BY venue');
    expect(state.sql.find(sql => sql.includes('AS closed_trades'))).toContain('closed_at < ?');
    expect(route).not.toHaveBeenCalled();
  });
  it('does not rerun a completed date', async () => {
    const { env, state } = fixture(stored({ status: 'COMPLETE', attempts: 4 }));
    await queueRoundtable(env, DATE, 'MANUAL', true); expect(state.row?.attempts).toBe(4); expect(route).not.toHaveBeenCalled();
  });
});

describe('bounded cron reviewer', () => {
  it('checks the engine again after claiming a step and before model dispatch', async () => {
    const { env, state } = fixture(stored({ trigger_source: 'EOD' }));
    vi.mocked(withinBudget).mockImplementationOnce(async () => { state.engine = 0; return true; });
    await advanceRoundtable(env);
    expect(route).not.toHaveBeenCalled(); expect(state.row?.status).toBe('CANCELLED');
  });
  it('makes no call after a stop', async () => {
    const { env, state } = fixture(stored({ trigger_source: 'EOD' })); state.active = 0;
    await advanceRoundtable(env); expect(state.row?.status).toBe('CANCELLED'); expect(route).not.toHaveBeenCalled();
  });
  it('waits for an active lease and never retries an expired paid attempt', async () => {
    const { env, state } = fixture(stored({ status: 'RUNNING', lease_until: '2026-10-26T11:24:00.000Z', attempts: 1 }));
    await advanceRoundtable(env); expect(route).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-10-26T11:25:00Z')); await advanceRoundtable(env);
    expect(state.row?.status).toBe('FAILED'); expect(route).not.toHaveBeenCalled();
  });
  it('expires old queues without a call', async () => {
    const { env, state } = fixture(stored({ created_at: '2026-10-26T10:00:00.000Z' }));
    await advanceRoundtable(env); expect(state.row?.status).toBe('CANCELLED'); expect(route).not.toHaveBeenCalled();
  });
  it('caps calls, suppresses retries and does not share early reviewer answers', async () => {
    const { env, state } = fixture(stored()); await advanceRoundtable(env);
    expect(route).toHaveBeenCalledTimes(1);
    const args = vi.mocked(route).mock.calls[0];
    expect(args[3]).toMatchObject({ singleAttempt: true, json: true, maxTokens: 1800 });
    expect(args[4]).toMatchObject({ only: 'p1', tag: { runId: 'roundtable_' + DATE } });
    expect(JSON.parse(args[3].messages[0].content).independentReviews).toEqual([]);
    expect(state.row?.attempts).toBe(1); expect(JSON.parse(state.row!.messages_json)[0].message).toBe(discussion.message);
  });
  it('synthesizes the saved reviews and ends after exactly four roles', async () => {
    const { env, state } = fixture(stored());
    for (let step = 0; step < 5; step++) await advanceRoundtable(env);
    expect(route).toHaveBeenCalledTimes(4); expect(state.row?.status).toBe('COMPLETE');
    expect(JSON.parse(vi.mocked(route).mock.calls[3][3].messages[0].content).independentReviews).toHaveLength(3);
    expect(JSON.parse(state.row!.messages_json)).toHaveLength(4);
  });
  it('uses an atomic claim to prevent concurrent duplicate calls', async () => {
    const { env } = fixture(stored()); await Promise.all([advanceRoundtable(env), advanceRoundtable(env)]);
    expect(route).toHaveBeenCalledTimes(1);
  });
  it('preserves earlier messages and does not retry invalid output', async () => {
    const { env, state } = fixture(stored({ attempts: 1, messages_json: JSON.stringify([message]) }));
    vi.mocked(route).mockResolvedValueOnce({ text: 'not JSON' } as Awaited<ReturnType<typeof route>>);
    await advanceRoundtable(env); await advanceRoundtable(env);
    expect(state.row?.status).toBe('FAILED'); expect(route).toHaveBeenCalledTimes(1);
    expect(JSON.parse(state.row!.messages_json)).toHaveLength(1);
  });
  it('honors budget exhaustion without dispatching a model', async () => {
    const { env, state } = fixture(stored()); vi.mocked(withinBudget).mockResolvedValue(false);
    await advanceRoundtable(env); expect(route).not.toHaveBeenCalled(); expect(state.row?.status).toBe('FAILED');
  });
  it('cannot overwrite a cancellation when an in-flight reply returns', async () => {
    const { env, state } = fixture(stored());
    vi.mocked(route).mockImplementationOnce(async () => { state.row!.status = 'CANCELLED'; return { text: JSON.stringify(discussion), model: 'test', providerName: 'Test', providerId: 'p1', latencyMs: 1 }; });
    await advanceRoundtable(env); expect(state.row?.status).toBe('CANCELLED'); expect(state.row?.messages_json).toBe('[]');
  });
});


function useProviders(...ids: string[]) {
  vi.mocked(candidates).mockResolvedValue(ids.map(id => ({ id, name: id === 'p1' ? 'Gemini' : 'Backup ' + id, exhausted_kind: null, next_check_at: null })) as Awaited<ReturnType<typeof candidates>>);
}

function successfulReply(providerId = 'p2') {
  return { text: JSON.stringify(discussion), providerId, providerName: 'Backup ' + providerId, model: 'backup-text', latencyMs: 1, inputTokens: 100, outputTokens: 200 };
}

describe('bounded review failover', () => {
  it('switches from a busy model to another tested model for the SAME reviewer role', async () => {
    const { env, state } = fixture(stored()); useProviders('p1', 'p2');
    vi.mocked(route).mockRejectedValueOnce(new Error('Gemini: HTTP 503: high demand (UNAVAILABLE)')).mockResolvedValue(successfulReply());
    await advanceRoundtable(env);
    expect(state.row?.status).toBe('QUEUED'); expect(state.row?.notice).toContain('temporarily unavailable');
    expect(state.row?.notice).toContain('different tested model'); expect(state.row?.attempts).toBe(1);
    expect(state.row?.failed_providers_json).toBe('["p1"]');
    await advanceRoundtable(env);
    expect(vi.mocked(route).mock.calls[1][4]?.only).toBe('p2');
    expect(JSON.parse(vi.mocked(route).mock.calls[1][3].messages[0].content).role).toBe('Data Auditor');
    expect(JSON.parse(state.row!.messages_json)[0].role).toBe('Data Auditor');
    expect(JSON.parse(state.row!.messages_json)[0].provider).toBe('Backup p2');
    expect(state.row?.attempts).toBe(2); expect(state.row?.role_failures).toBe(0);
  });
  it('finishes all four roles after one failure without revisiting the failed model', async () => {
    const { env, state } = fixture(stored()); useProviders('p1', 'p2');
    vi.mocked(route).mockRejectedValueOnce(new Error('HTTP 503')).mockResolvedValue(successfulReply());
    for (let step = 0; step < 7; step++) await advanceRoundtable(env);
    expect(state.row?.status).toBe('COMPLETE'); expect(state.row?.attempts).toBe(5);
    expect(route).toHaveBeenCalledTimes(5);
    expect(vi.mocked(route).mock.calls.slice(1).every(call => call[4]?.only === 'p2')).toBe(true);
    expect(JSON.parse(state.row!.messages_json).map((item: { role: string }) => item.role)).toEqual(['Data Auditor', 'Execution Reviewer', 'Quant Reviewer', 'Final Synthesizer']);
    expect(JSON.parse(vi.mocked(route).mock.calls[4][3].messages[0].content).independentReviews).toHaveLength(3);
  });
  it('never calls more than three models for one role even if more exist', async () => {
    const { env, state } = fixture(stored()); useProviders('p1', 'p2', 'p3', 'p4');
    vi.mocked(route).mockRejectedValue(new Error('HTTP 503'));
    for (let step = 0; step < 5; step++) await advanceRoundtable(env);
    expect(route).toHaveBeenCalledTimes(3); expect(state.row?.status).toBe('FAILED');
    expect(state.row?.role_failures).toBe(3); expect(canResumeRoundtable(state.row!)).toBe(false);
  });
  it('does not exceed the existing four-request consent on a migrated review', async () => {
    const { env, state } = fixture(stored({ request_budget: 4, attempts: 3, messages_json: JSON.stringify([message, { ...message, role: 'Execution Reviewer' }]) }));
    useProviders('p1', 'p2'); vi.mocked(route).mockRejectedValue(new Error('HTTP 503'));
    await advanceRoundtable(env); await advanceRoundtable(env);
    expect(route).toHaveBeenCalledTimes(1); expect(state.row?.attempts).toBe(4); expect(state.row?.status).toBe('FAILED');
  });
  it('skips fallback connections whose budgets are exhausted', async () => {
    const { env, state } = fixture(stored()); useProviders('p1', 'p2');
    vi.mocked(withinBudget).mockImplementation(async (_env, provider) => provider.id === 'p1');
    vi.mocked(route).mockRejectedValue(new Error('HTTP 503'));
    await advanceRoundtable(env); expect(route).toHaveBeenCalledTimes(1); expect(state.row?.status).toBe('FAILED');
  });
  it('can use a backup after an invalid reply without accepting invented evidence', async () => {
    const { env, state } = fixture(stored()); useProviders('p1', 'p2');
    vi.mocked(route).mockResolvedValueOnce({ ...successfulReply('p1'), text: JSON.stringify({ ...discussion, findings: [{ ...discussion.findings[0], evidenceIds: ['E999'] }] }) }).mockResolvedValue(successfulReply());
    await advanceRoundtable(env); expect(state.row?.status).toBe('QUEUED'); expect(state.row?.messages_json).toBe('[]');
    await advanceRoundtable(env); expect(JSON.parse(state.row!.messages_json)).toHaveLength(1);
  });
  it('does not overwrite a cancellation while recording provider failure', async () => {
    const { env, state } = fixture(stored()); useProviders('p1', 'p2');
    vi.mocked(route).mockImplementationOnce(async () => { state.row!.status = 'CANCELLED'; throw new Error('HTTP 503'); });
    await advanceRoundtable(env); expect(state.row?.status).toBe('CANCELLED'); expect(route).toHaveBeenCalledTimes(1);
  });
  it('does not treat a database write failure as a provider failure or trigger extra calls', async () => {
    const { env, state } = fixture(stored()); useProviders('p1', 'p2'); state.failMessageWrite = true;
    await expect(advanceRoundtable(env)).rejects.toThrow('D1 write unavailable');
    await advanceRoundtable(env); expect(route).toHaveBeenCalledTimes(1); expect(state.row?.status).toBe('RUNNING');
    expect(state.row?.failed_providers_json).toBe('[]');
  });
  it('does not expose upstream secrets in user-facing failure explanations', () => {
    expect(reviewFailureReason(new Error('HTTP 503: secret-provider-value'))).toBe('The AI provider is temporarily unavailable or busy.');
    expect(reviewFailureReason(new Error('reply JSON is incomplete'))).toContain('invalid discussion');
  });
});

describe('consented failed-review recovery', () => {
  it('resumes with a different model and preserves the original creation time and failed attempt', async () => {
    const original = stored({ status: 'FAILED', attempts: 1, request_budget: 4, role_failures: 1, failed_providers_json: '["p1"]', created_at: '2026-10-26T09:00:00.000Z' });
    const { env, state } = fixture(original); state.engine = 0; state.active = 0; useProviders('p1', 'p2');
    await queueRoundtable(env, DATE, 'MANUAL', true);
    expect(state.row?.attempts).toBe(1); expect(state.row?.request_budget).toBe(MAX_REVIEW_REQUESTS);
    expect(state.row?.created_at).toBe(original.created_at); expect(state.row?.failed_providers_json).toBe('["p1"]');
    expect(route).not.toHaveBeenCalled();
    await advanceRoundtable(env); expect(vi.mocked(route).mock.calls[0][4]?.only).toBe('p2');
    expect(state.row?.attempts).toBe(2); expect(state.engine).toBe(0); expect(state.active).toBe(0);
  });
  it('never resumes a failed review without fresh manual consent', async () => {
    const { env, state } = fixture(stored({ status: 'FAILED', attempts: 1, role_failures: 1 }));
    await expect(queueRoundtable(env, DATE, 'MANUAL')).rejects.toThrow('Confirm');
    expect(state.row?.status).toBe('FAILED'); expect(route).not.toHaveBeenCalled();
  });
  it('refuses to resume at the request limit or per-role limit', async () => {
    for (const over of [{ attempts: MAX_REVIEW_REQUESTS }, { role_failures: 3 }]) {
      const { env } = fixture(stored({ status: 'FAILED', ...over }));
      await expect(queueRoundtable(env, DATE, 'MANUAL', true)).rejects.toThrow('limit');
    }
    expect(route).not.toHaveBeenCalled();
  });
  it('rejects old dashboard writes to the historical archive', async () => {
    const { env, state } = fixture();
    const response = await roundtableRoutes.request('/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: DATE, consent: true }) }, env);
    expect(response.status).toBe(410); expect(state.row).toBeNull(); expect(route).not.toHaveBeenCalled();
  });
  it('keeps archived reviews read-only even with old explicit consent', async () => {
    const { env, state } = fixture(); state.engine = 0; state.active = 0;
    const response = await roundtableRoutes.request('/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: DATE, consent: true, maxRequests: 8 }) }, env);
    expect(response.status).toBe(410); expect(state.row).toBeNull(); expect(state.engine).toBe(0);
    expect(route).not.toHaveBeenCalled();
  });
});
