import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';

vi.mock('../src/jobs/news', () => ({
  ingestNews: vi.fn(async () => ({ fetched: 3, inserted: 2, embedded: 2, errors: [] })),
  embedNewsBacklog: vi.fn(async () => 1),
}));
vi.mock('../src/jobs/global-quotes', () => ({ ingestGlobalQuotes: vi.fn(async () => ({ written: 7, missing: ['WTI'], reasons: { WTI: 'alphavantage: symbol not covered' } })) }));
vi.mock('../src/jobs/mcp-snapshots', () => ({ runMcpSnapshots: vi.fn(async () => ({ ran: 5, stored: 2, results: {} })) }));
vi.mock('../src/ai/rag-documents', () => ({ backfillRagDocuments: vi.fn(async () => ({ closedTrades: 17, failedTrades: 0, days: 7 })) }));
vi.mock('../src/ai/agent-memory', () => ({ indexAgentDays: vi.fn(async () => undefined) }));
vi.mock('../src/lib/db', () => ({ nowIso: () => '2026-10-31T11:32:00.000Z', logOp: vi.fn(async () => undefined) }));

import { syncAllData, runDailySyncIfDue, getSyncStatus, STEP_TIMEOUT_MS } from '../src/jobs/data-sync';
import { ingestGlobalQuotes } from '../src/jobs/global-quotes';
import { backfillRagDocuments } from '../src/ai/rag-documents';
import { ingestNews } from '../src/jobs/news';
import { runMcpSnapshots } from '../src/jobs/mcp-snapshots';

// agent_state as a small in-memory table: the sync saves its progress there and the daily marker is an insert-or-ignore.
function fakeEnv() {
  const rows = new Map<string, string>();
  const DB = {
    prepare: (sql: string) => ({
      all: async () => ({ results: ['DJI','SPX','IXIC','DAX','N225','SSEC','HSI','WTI','BRENT','GOLD','DXY','US10Y'].map(instrument => ({ instrument, latest: '2026-10-31T11:30:00Z' })) }),
      bind: (...args: unknown[]) => ({
        first: async () => (sql.startsWith('SELECT value_json') && rows.has(String(args[0])) ? { value_json: rows.get(String(args[0])) } : null),
        run: async () => {
          const key = String(args[0]);
          if (sql.includes('INSERT OR IGNORE')) {
            if (rows.has(key)) return { meta: { changes: 0 } };
            rows.set(key, String(args[1]));
            return { meta: { changes: 1 } };
          }
          rows.set(key, String(args[1]));
          return { meta: { changes: 1 } };
        },
      }),
    }),
  };
  return { env: { DB } as unknown as Env, rows };
}

const at = (ist: string) => Date.parse(`${ist}+05:30`);

beforeEach(() => { vi.clearAllMocks(); });

describe('syncAllData', () => {
  it('runs every source and the RAG and agent memory steps, and records the run as done', async () => {
    // The fake coverage rows are dated 2026-10-31 11:30 UTC. Pin the clock just after them so the 48 h freshness check
    // does not depend on when the test runs.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-31T12:00:00Z'));
    const { env } = fakeEnv();
    let run;
    try {
      run = await syncAllData(env, 'MANUAL');
    } finally {
      vi.useRealTimers();
    }
    expect(run.status).toBe('DONE');
    expect(run.steps.map(s => s.step)).toEqual(['News feeds', 'Global markets', 'MCP reads', 'RAG memory', 'Agent memory']);
    expect(run.steps.every(s => s.ok)).toBe(true);
    expect(run.steps[1]).toMatchObject({ state: 'FALLBACK', ok: true });
    expect(run.steps[1].detail).toContain('12/12 instruments in database');
    expect(run.steps[1].detail).toContain('symbol not covered');
    expect(await getSyncStatus(env)).toMatchObject({ status: 'DONE', trigger: 'MANUAL' });
  });

  it('fails a step that hangs after the time limit and carries on to the next', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(backfillRagDocuments).mockImplementationOnce(() => new Promise(() => {}));
      const { env } = fakeEnv();
      const pending = syncAllData(env, 'MANUAL');
      await vi.advanceTimersByTimeAsync(STEP_TIMEOUT_MS + 1000);
      const run = await pending;
      expect(run.steps.find(s => s.step === 'RAG memory')).toEqual({ step: 'RAG memory', ok: false, detail: 'timed out after 120 s' });
      expect(run.steps.at(-1)?.step).toBe('Agent memory');
      expect(run.status).toBe('DONE');
    } finally {
      vi.useRealTimers();
    }
  });

  it('records a failing source and still runs the others', async () => {
    vi.mocked(ingestGlobalQuotes).mockRejectedValueOnce(new Error('quote source down'));
    const { env } = fakeEnv();
    const run = await syncAllData(env, 'MANUAL');
    const global = run.steps.find(s => s.step === 'Global markets');
    expect(global).toEqual({ step: 'Global markets', ok: false, detail: 'quote source down' });
    expect(run.steps.filter(s => s.ok).map(s => s.step)).toEqual(['News feeds', 'MCP reads', 'RAG memory', 'Agent memory']);
    expect(run.status).toBe('DONE');
  });

  it('explains duplicate news and surfaces actual MCP no-data reasons instead of OK', async () => {
    vi.mocked(ingestNews).mockResolvedValueOnce({ fetched: 30, inserted: 0, embedded: 0, errors: [] });
    vi.mocked(runMcpSnapshots).mockResolvedValueOnce({ ran: 1, stored: 0, results: { pcr: 'NO_DATA: no open interest' } });
    const { env } = fakeEnv();
    const run = await syncAllData(env, 'MANUAL');
    expect(run.steps[0]).toMatchObject({ state: 'UPDATED' }); // one embedding was drained from the mocked backlog
    expect(run.steps[0].detail).toContain('30 already stored');
    expect(run.steps[2]).toMatchObject({ ok: false, state: 'NO_DATA' });
    expect(run.steps[2].detail).toContain('no open interest');
  });

  it('resumes after completed steps without re-fetching or repeating them', async () => {
    const { env } = fakeEnv();
    const run = await syncAllData(env, 'MANUAL', { trigger: 'MANUAL', startedAt: '2026-10-31T11:30:00Z', updatedAt: '2026-10-31T11:31:00Z', finishedAt: null, status: 'RUNNING', steps: [
      { step: 'News feeds', ok: true, detail: 'done' }, { step: 'Global markets', ok: true, detail: 'done' }, { step: 'MCP reads', ok: false, detail: 'no data' },
    ] });
    expect(ingestNews).not.toHaveBeenCalled();
    expect(ingestGlobalQuotes).not.toHaveBeenCalled();
    expect(runMcpSnapshots).not.toHaveBeenCalled();
    expect(run.steps).toHaveLength(5);
    expect(run.status).toBe('DONE');
  });
});

describe('runDailySyncIfDue', () => {
  it('runs once at 17:00 IST and not again that day', async () => {
    const { env } = fakeEnv();
    const first = await runDailySyncIfDue(env, at('2026-10-31T17:02:00'));
    expect(first?.trigger).toBe('DAILY_5PM');
    expect(await runDailySyncIfDue(env, at('2026-10-31T17:03:00'))).toBeNull();
  });

  it('does nothing outside 17:00 to 17:04 IST', async () => {
    const { env } = fakeEnv();
    expect(await runDailySyncIfDue(env, at('2026-10-31T16:59:00'))).toBeNull();
    expect(await runDailySyncIfDue(env, at('2026-10-31T17:05:00'))).toBeNull();
  });
});
