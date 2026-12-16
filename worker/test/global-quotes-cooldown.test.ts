import { describe, it, expect, vi } from 'vitest';
vi.mock('../src/lib/crypto', async () => ({ ...(await vi.importActual('../src/lib/crypto')), decryptString: async () => 'test-key' }));
vi.mock('../src/lib/db', () => ({ logOp: vi.fn(), logSystemError: vi.fn() }));
vi.mock('../src/routes/datasources', () => {
  class Unavailable extends Error {}
  return { Unavailable, INSTRUMENTS: ['DJI'], UNSUPPORTED: { alphavantage: [] }, enabledSources: vi.fn(), fetchQuote: vi.fn() };
});
import { enabledSources, fetchQuote, Unavailable } from '../src/routes/datasources';
import { ingestGlobalQuotes } from '../src/jobs/global-quotes';
import type { Env } from '../src/env';

describe('permanent quote failures', () => {
  it('does not retry an unsupported symbol until cooldown expires; a changed mapping retries immediately', async () => {
    const cache = new Map<string, string>();
    const DB = { prepare: (sql: string) => ({
      first: async () => ({ global_quotes_enabled: 1 }),
      bind: (...args: unknown[]) => ({ first: async () => cache.has(String(args[0])) ? { value_json: cache.get(String(args[0])) } : null,
        run: async () => { cache.set(String(args[0]), String(args[1])); return { meta: { changes: 1 } }; } }),
    }) };
    const src = { id: 'test', provider: 'alphavantage', api_key_enc: 'encrypted', symbol_map_json: '{"DJI":"DJI"}' };
    vi.mocked(enabledSources).mockResolvedValue([src as any]);
    vi.mocked(fetchQuote).mockRejectedValue(new Unavailable('404: plan restriction'));
    const env = { DB } as unknown as Env;
    await ingestGlobalQuotes(env);
    const second = await ingestGlobalQuotes(env);
    expect(fetchQuote).toHaveBeenCalledTimes(1);
    expect(second.reasons.DJI).toContain('API retry after');
    src.symbol_map_json = '{"DJI":"new-symbol"}';
    await ingestGlobalQuotes(env);
    expect(fetchQuote).toHaveBeenCalledTimes(2);
  });
});
