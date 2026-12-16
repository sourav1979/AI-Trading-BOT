import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { indexDocument, indexDocuments, ragStatus, retrieve } from '../src/ai/rag';
import { macroDocument, mcpDocument, tradeDocument, type ClosedTradeFacts } from '../src/ai/rag-documents';

const trade: ClosedTradeFacts = {
  id: 'tr_1', venue: 'PAPER', trade_type: 'INTRADAY', action: 'BULL_PUT_SPREAD',
  legs: [{ side: 'SELL', option_type: 'PE', strike: 22900, entry: 40, exit: 12 }, { side: 'BUY', option_type: 'PE', strike: 22800, entry: 12, exit: 4 }],
  lots: 5, lot_size: 65, entry_net: 28, exit_net: 8, pnl: 4550.4, charges: 180.6, margin_used: 60000, result: 'WIN', exit_reason: 'TARGET_HIT',
  opened_at: '2026-10-30T04:30:00.000Z', closed_at: '2026-10-30T06:00:00.000Z',
};

// Minimal env: an embedder that returns a 768-length vector, a Vectorize index that records calls, and a D1 that
// answers the lookup by id from a table of known documents.
function fakeEnv(matches: { id: string; score: number }[] = [], rows: Record<string, Record<string, unknown>> = {}) {
  const upsert = vi.fn(async (_vectors: { id: string; values: number[]; metadata: Record<string, string> }[]) => undefined);
  const query = vi.fn(async () => ({ matches }));
  const run = vi.fn(async () => ({ meta: { changes: 1 } }));
  const prepare = vi.fn((sql: string) => ({
    bind: (...args: unknown[]) => ({
      first: async () => (sql.includes('rag_documents') ? rows[String(args[0])] ?? null : null),
      run,
    }),
  }));
  const env = {
    AI: { run: vi.fn(async () => ({ data: [Array(768).fill(0.01)] })) },
    VECTORS: { upsert, query },
    DB: { prepare },
  } as unknown as Env;
  return { env, upsert, query, prepare, run };
}

describe('tradeDocument', () => {
  it('states the legs, the P&L, the return on margin and the exit, and carries the outcome', () => {
    const doc = tradeDocument(trade);
    expect(doc).toMatchObject({ id: 'trade:tr_1', docType: 'CLOSED_TRADE', date: '2026-10-30', outcome: 'WIN' });
    expect(doc.text).toContain('SELL 22900PE entry 40 exit 12');
    expect(doc.text).toContain('P&L ₹4550 after ₹181 charges (WIN)');
    expect(doc.text).toContain('return 7.6% on ₹60000 margin');
    expect(doc.text).toContain('Exit: TARGET HIT');
    expect(doc.text).toContain('Held 90 min');
  });

  it('gives the IST day the trade closed on, not the UTC day', () => {
    // 00:30 IST on 31 Oct is 19:00 UTC on 30 Oct.
    expect(tradeDocument({ ...trade, closed_at: '2026-10-30T19:00:00.000Z' }).date).toBe('2026-10-31');
  });

  it('leaves out the return when the margin is unknown', () => {
    expect(tradeDocument({ ...trade, margin_used: null }).text).not.toContain('return');
  });
});

describe('macroDocument and mcpDocument', () => {
  it('lists each instrument with its change, and is absent when there are no quotes', () => {
    const doc = macroDocument('2026-10-30', [{ instrument: 'DJI', price: 42000.5, change_pct: 0.44 }, { instrument: 'WTI', price: 80, change_pct: null }]);
    expect(doc).toMatchObject({ id: 'macro:2026-10-30', docType: 'GLOBAL_MARKETS', outcome: null });
    expect(doc?.text).toBe('Global markets on 2026-10-30: DJI 42000.5 (+0.4%), WTI 80.');
    expect(macroDocument('2026-10-30', [])).toBeNull();
  });

  it('cuts each MCP read to a short excerpt', () => {
    const doc = mcpDocument('2026-10-30', [{ job_id: 'vix', payload_json: `{"value":${'9'.repeat(500)}}` }]);
    expect(doc?.id).toBe('mcp:2026-10-30');
    expect(doc!.text.length).toBeLessThan(300);
    expect(mcpDocument('2026-10-30', [])).toBeNull();
  });
});

describe('indexDocument and retrieve', () => {
  it('retrieves Varsity knowledge text with its source link', async () => {
    const text = 'Call basics. Source: https://zerodha.com/varsity/chapter/call-option-basics/';
    const { env } = fakeEnv([{ id: 'knowledge:v-call-basics', score: 0.9 }], {
      'knowledge:v-call-basics': { doc_type: 'KNOWLEDGE', doc_date: '2026-10-31', text, outcome: null },
    });
    expect(await retrieve(env, 'call option')).toEqual([{ kind: 'KNOWLEDGE', date: '2026-10-31', text, score: 0.9, outcome: null, agent: null }]);
  });

  it('rejects incomplete embedding batches before writing documents', async () => {
    const { env, upsert, run } = fakeEnv();
    await expect(indexDocuments(env, [tradeDocument(trade), tradeDocument({ ...trade, id: 'tr_2' })])).rejects.toThrow('Invalid knowledge embedding batch');
    expect(upsert).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('refreshes all 120 notes in bounded batches and propagates vector failures', async () => {
    const { env, upsert } = fakeEnv();
    const batch = vi.fn(async () => []);
    Object.assign(env.DB, { batch });
    const embedding = vi.fn(async (_model: string, input: { text: string[] }) => ({ data: input.text.map(() => Array(768).fill(0.01)) }));
    Object.assign(env.AI, { run: embedding });
    const docs = Array.from({ length: 120 }, (_, i) => ({ ...tradeDocument(trade), id: `knowledge:v-${i}`, docType: 'KNOWLEDGE' as const }));
    await indexDocuments(env, docs);
    expect(embedding).toHaveBeenCalledTimes(6);
    expect(batch).toHaveBeenCalledTimes(6);
    expect(upsert).toHaveBeenCalledTimes(6);
    expect(upsert.mock.calls.flatMap(call => call[0]).length).toBe(120);
    upsert.mockRejectedValueOnce(new Error('vector unavailable'));
    await expect(indexDocuments(env, docs)).rejects.toThrow('vector unavailable');
  });
  it('stores the text in D1 and the vector in Vectorize under the same id', async () => {
    const { env, upsert, prepare } = fakeEnv();
    await indexDocument(env, tradeDocument(trade));
    expect(prepare.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO rag_documents'))).toBe(true);
    expect(upsert).toHaveBeenCalledWith([expect.objectContaining({ id: 'trade:tr_1', metadata: { doc_type: 'CLOSED_TRADE', date: '2026-10-30', symbol: 'NIFTY' } })]);
  });

  it('returns a recalled closed trade with its kind, date and outcome', async () => {
    const row = { doc_type: 'CLOSED_TRADE', doc_date: '2026-10-30', text: 'PAPER INTRADAY SELL 22900PE ...', outcome: 'LOSS' };
    const { env } = fakeEnv([{ id: 'trade:tr_9', score: 0.82 }], { 'trade:tr_9': row });
    const memories = await retrieve(env, 'NIFTY outlook BULLISH', 6);
    expect(memories).toEqual([{ kind: 'CLOSED_TRADE', date: '2026-10-30', text: row.text, score: 0.82, outcome: 'LOSS', agent: null }]);
  });

  it('skips a match whose text is no longer stored', async () => {
    const { env } = fakeEnv([{ id: 'macro:2026-10-29', score: 0.7 }], {});
    expect(await retrieve(env, 'anything')).toEqual([]);
  });

  it('returns nothing rather than failing when retrieval breaks', async () => {
    const { env } = fakeEnv();
    (env.VECTORS as unknown as { query: () => Promise<never> }).query = async () => { throw new Error('index unavailable'); };
    expect(await retrieve(env, 'anything')).toEqual([]);
    await expect(retrieve(env, 'anything', 8, true)).rejects.toThrow('index unavailable');
  });
});

describe('ragStatus', () => {
  it('reports indexed documents by type, source sizes and the vector index, and survives a failing index', async () => {
    const env = {
      DB: {
        prepare: (sql: string) => ({
          all: async () => ({ results: sql.includes('rag_documents') ? [{ doc_type: 'CLOSED_TRADE', documents: 3, last_indexed_at: '2026-10-30T06:00:00Z' }] : [] }),
          first: async () => (sql.includes('macro_news_feed') ? { news_items: 40, reflections: 5, mcp_snapshots: 12, global_quotes: 300 } : null),
        }),
      },
      VECTORS: { describe: async () => ({ dimensions: 768, vectorCount: 48 }) },
    } as unknown as Env;
    const status = await ragStatus(env);
    expect(status.indexedDocuments).toEqual([{ doc_type: 'CLOSED_TRADE', documents: 3, last_indexed_at: '2026-10-30T06:00:00Z' }]);
    expect(status.sourceTables).toMatchObject({ news_items: 40, reflections: 5 });
    expect(status.vectorIndex).toEqual({ dimensions: 768, vectorCount: 48 });

    const broken = { ...env, VECTORS: { describe: async () => { throw new Error('down'); } } } as unknown as Env;
    expect((await ragStatus(broken)).vectorIndex).toBeNull();
  });
});
