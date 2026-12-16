import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { backfillRagDocuments } from '../src/ai/rag-documents';

const closedTrade = {
  id: 'tr_1', venue: 'PAPER', trade_type: 'INTRADAY', action: 'BULL_PUT_SPREAD', legs_json: JSON.stringify([{ side: 'SELL', option_type: 'PE', strike: 22900, entry: 40, exit: 12 }]),
  lots: 5, lot_size: 65, entry_net: 28, exit_net: 8, pnl: 4550, charges: 180, margin_used: 60000, result: 'WIN', exit_reason: 'TARGET_HIT',
  opened_at: '2026-10-30T04:30:00.000Z', closed_at: '2026-10-30T06:00:00.000Z',
};

// D1 returns the closed trade for the backfill query and nothing for other lookups; Vectorize and the embedder record calls.
function fakeEnv(trades: unknown[]) {
  const upsert = vi.fn(async (_batch: { id: string }[]) => undefined);
  const prepare = vi.fn((sql: string) => ({
    bind: () => ({ first: async () => null, all: async () => ({ results: [] }), run: async () => ({ meta: { changes: 1 } }) }),
    all: async () => ({ results: sql.includes('FROM paper_trades') ? trades : [] }),
    first: async () => null,
    run: async () => ({ meta: { changes: 1 } }),
  }));
  const env = {
    AI: { run: vi.fn(async () => ({ data: [Array(768).fill(0.01)] })) },
    VECTORS: { upsert, query: vi.fn(async () => ({ matches: [] })) },
    DB: { prepare },
  } as unknown as Env;
  return { env, upsert };
}

describe('backfillRagDocuments', () => {
  it('indexes every closed trade under its trade id', async () => {
    const { env, upsert } = fakeEnv([closedTrade]);
    const result = await backfillRagDocuments(env, 1);
    expect(result).toEqual({ closedTrades: 1, failedTrades: 0, days: 1 });
    const ids = upsert.mock.calls.flatMap(([batch]) => batch.map(v => v.id));
    expect(ids).toContain('trade:tr_1');
  });

  it('counts a trade that cannot be indexed as failed and keeps going', async () => {
    const { env } = fakeEnv([{ ...closedTrade, legs_json: 'not json' }, { ...closedTrade, id: 'tr_2' }]);
    const result = await backfillRagDocuments(env, 0);
    expect(result).toEqual({ closedTrades: 1, failedTrades: 1, days: 0 });
  });
});
