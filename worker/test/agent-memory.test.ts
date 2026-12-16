import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { dayRecordDocument, indexAgentDays, lessonDocument, memoryLines, recallForAgent, rememberLesson } from '../src/ai/agent-memory';

// Vectorize returns the given matches; D1 answers lookups by id from `rows`, and records every write.
function fakeEnv(matches: { id: string; score: number }[], rows: Record<string, Record<string, unknown>> = {}, tables: Record<string, unknown[]> = {}) {
  const upsert = vi.fn(async (_batch: { id: string }[]) => undefined);
  const writes: string[] = [];
  const allFor = (sql: string) => ({ results: sql.includes('agent_scorecards') ? tables.cards ?? [] : sql.includes('agent_lifecycle') ? tables.events ?? [] : [] });
  const prepare = vi.fn((sql: string) => ({
    bind: (...args: unknown[]) => ({
      first: async () => (sql.includes('rag_documents') ? rows[String(args[0])] ?? null : null),
      all: async () => allFor(sql),
      run: async () => { writes.push(sql); return { meta: { changes: 1 } }; },
    }),
    all: async () => allFor(sql),
    first: async () => null,
    run: async () => { writes.push(sql); return { meta: { changes: 1 } }; },
  }));
  const env = {
    AI: { run: vi.fn(async () => ({ data: [Array(768).fill(0.01)] })) },
    VECTORS: { upsert, query: vi.fn(async () => ({ matches })) },
    DB: { prepare },
  } as unknown as Env;
  return { env, upsert, prepare, writes };
}

const trade = { id: 'trade:tr_1', doc_type: 'CLOSED_TRADE', doc_date: '2026-10-30', symbol: 'NIFTY', text: 'PAPER INTRADAY SELL 22900PE (WIN)', outcome: 'WIN' };
const ownLesson = { id: 'lesson:trader_neo:2026-10-29:roi', doc_type: 'AGENT_MEMORY', doc_date: '2026-10-29', symbol: 'trader_neo', text: 'Chase less.', outcome: null };
const otherLesson = { id: 'lesson:execution_guardian:2026-10-29:roi', doc_type: 'AGENT_MEMORY', doc_date: '2026-10-29', symbol: 'execution_guardian', text: 'Check margin.', outcome: null };

describe('recallForAgent', () => {
  it('returns shared market memory and the agent\'s own lessons, never another agent\'s', async () => {
    const { env } = fakeEnv(
      [{ id: 'trade:tr_1', score: 0.9 }, { id: 'lesson:trader_neo:2026-10-29:roi', score: 0.8 }, { id: 'lesson:execution_guardian:2026-10-29:roi', score: 0.85 }],
      { 'trade:tr_1': trade, 'lesson:trader_neo:2026-10-29:roi': ownLesson, 'lesson:execution_guardian:2026-10-29:roi': otherLesson },
    );
    const recalled = await recallForAgent(env, 'trader_neo', 'NIFTY BULLISH');
    expect(recalled.map(m => m.kind)).toEqual(['CLOSED_TRADE', 'AGENT_MEMORY']);
    expect(recalled.map(m => m.agent)).toEqual([null, 'trader_neo']);
    expect(recalled.find(m => m.kind === 'CLOSED_TRADE')?.outcome).toBe('WIN');
  });

  it('keeps at most topK items', async () => {
    const { env } = fakeEnv([{ id: 'trade:tr_1', score: 0.9 }, { id: 'lesson:trader_neo:2026-10-29:roi', score: 0.8 }], { 'trade:tr_1': trade, 'lesson:trader_neo:2026-10-29:roi': ownLesson });
    expect(await recallForAgent(env, 'trader_neo', 'x', 1)).toHaveLength(1);
  });
});

describe('memory lines', () => {
  it('shows the kind, date and outcome before the text', () => {
    expect(memoryLines([{ kind: 'CLOSED_TRADE', date: '2026-10-30T00:00:00Z', text: 'SELL 22900PE', score: 1, outcome: 'LOSS' }])).toEqual(['[CLOSED_TRADE 2026-10-30 LOSS] SELL 22900PE']);
  });
});

describe('writing memory', () => {
  it('stores a lesson under its agent, day and source', () => {
    expect(lessonDocument('trader_neo', '2026-10-30', 'roi', 'Chase less.')).toEqual({ id: 'lesson:trader_neo:2026-10-30:roi', docType: 'AGENT_MEMORY', date: '2026-10-30', symbol: 'trader_neo', text: 'Chase less.', outcome: null });
  });

  it('rememberLesson writes the text to D1 and embeds it', async () => {
    const { env, upsert, writes } = fakeEnv([]);
    await rememberLesson(env, 'trader_neo', '2026-10-30', 'roi', 'Chase less.');
    expect(writes.some(sql => sql.includes('INSERT INTO rag_documents'))).toBe(true);
    expect(upsert).toHaveBeenCalledWith([expect.objectContaining({ id: 'lesson:trader_neo:2026-10-30:roi' })]);
  });

  it('indexAgentDays writes one record per agent, with that day\'s lifecycle events', async () => {
    const { env, upsert } = fakeEnv([], {}, {
      cards: [{ agent: 'trader_neo', trust_score: 85, generation: 4, state: 'TRUSTED', rewards: 0, punishments: 3 }, { agent: 'data_pipeline', trust_score: 80, generation: 3, state: 'TRUSTED', rewards: 2, punishments: 1 }],
      events: [{ agent: 'trader_neo', event: 'KILLED', trust_before: 25, trust_after: 25 }],
    });
    await indexAgentDays(env, '2026-10-30');
    const ids = upsert.mock.calls.flatMap(([batch]) => batch.map(v => v.id));
    expect(ids).toEqual(['agent-day:trader_neo:2026-10-30', 'agent-day:data_pipeline:2026-10-30']);
    expect(dayRecordDocument('trader_neo', '2026-10-30', 'x').docType).toBe('AGENT_MEMORY');
  });
});
