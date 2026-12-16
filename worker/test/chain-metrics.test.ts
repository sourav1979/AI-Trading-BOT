import { describe, expect, it, vi } from 'vitest';
vi.mock('../src/lib/market', () => ({ isMarketOpen: vi.fn(async () => false) }));
import { isMarketOpen } from '../src/lib/market';
import { chainMetrics, brokerChainMetric } from '../src/jobs/chain-metrics';
import type { Env } from '../src/env';

const rows = [
  { strike: 100, option_type: 'CE', oi: 10 }, { strike: 100, option_type: 'PE', oi: 40 },
  { strike: 110, option_type: 'CE', oi: 30 }, { strike: 110, option_type: 'PE', oi: 20 },
];
function env(ts: string) {
  const DB = { prepare: () => ({ bind: () => ({ first: async () => ({ ts, expiry: '2026-11-03' }), all: async () => ({ results: rows }) }) }) };
  return { DB } as unknown as Env;
}
describe('broker option-chain fallback', () => {
  it('calculates PCR and minimizes writer payout across settlement strikes', () => {
    expect(chainMetrics(rows)).toEqual({ total_ce_oi: 40, total_pe_oi: 60, pcr: 1.5, max_pain: 110 });
    expect(chainMetrics([{ strike: 100, option_type: 'CE', oi: 0 }])).toBeNull();
  });
  it('retains the actual previous-session timestamp and identifies its source', async () => {
    vi.mocked(isMarketOpen).mockResolvedValue(false);
    expect(await brokerChainMetric(env('2026-10-30T15:40:00+05:30'), 'get_pcr', 'NIFTY', new Date('2026-10-31T08:00:00Z')))
      .toMatchObject({ source: 'broker_option_chain', historical: true, as_of: '2026-10-30T15:40:00+05:30', pcr: 1.5 });
  });
  it('rejects old chains while the market is open and beyond the weekend limit', async () => {
    vi.mocked(isMarketOpen).mockResolvedValue(true);
    expect(await brokerChainMetric(env('2026-10-30T15:00:00+05:30'), 'get_max_pain', 'NIFTY', new Date('2026-10-30T10:10:00Z'))).toBeNull();
    vi.mocked(isMarketOpen).mockResolvedValue(false);
    expect(await brokerChainMetric(env('2026-10-23T15:40:00+05:30'), 'get_pcr', 'NIFTY', new Date('2026-10-31T08:00:00Z'))).toBeNull();
  });
  it('does not invent FII/DII flow from option OI', async () => {
    expect(await brokerChainMetric(env('2026-10-30T15:40:00+05:30'), 'get_fii_dii_data', undefined)).toBeNull();
  });
});
