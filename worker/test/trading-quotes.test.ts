import { describe, expect, it, vi } from 'vitest';
import trading from '../src/routes/trading';
import type { Env } from '../src/env';

describe('display option quotes', () => {
  const contract = { expiry: '2026-11-03', strike: 22700, option_type: 'CE' };
  function setup(quote: unknown, marks: unknown[] = []) {
    const first = vi.fn().mockResolvedValue(quote);
    const bind = vi.fn().mockReturnValue({ first });
    // Unbound statements (the NIFTY spot candle lookups) find nothing recorded.
    const prepare = vi.fn().mockReturnValue({ bind, all: vi.fn().mockResolvedValue({ results: marks }), first: vi.fn().mockResolvedValue(null) });
    return { env: { DB: { prepare } } as unknown as Env, prepare, bind };
  }
  it('returns timestamped per-contract quotes without caching or writes', async () => {
    const { env, prepare, bind } = setup({ ltp: 122.05, ts: '2026-10-28T05:10:00Z' });
    const response = await trading.request(`/quotes?contracts=${encodeURIComponent(JSON.stringify([contract]))}`, {}, env);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await response.json() as { quotes: unknown[] }).quotes).toEqual([{ ...contract, ltp: 122.05, at: '2026-10-28T05:10:00Z', source: 'option-chain snapshot' }]);
    // Marks, the contract's chain quote, and the NIFTY spot candle and daily lookups.
    expect(prepare).toHaveBeenCalledTimes(4);
    expect(bind).toHaveBeenCalledWith('2026-11-03', 22700, 'CE');
  });
  it.each([null, { ltp: -1, ts: '2026-10-28T05:10:00Z' }, { ltp: 1, ts: 'invalid' }])('does not fabricate missing or invalid prices', async quote => {
    const { env } = setup(quote);
    const response = await trading.request(`/quotes?contracts=${encodeURIComponent(JSON.stringify([contract]))}`, {}, env);
    expect((await response.json() as { quotes: unknown[] }).quotes).toEqual([{ ...contract, ltp: null, at: null, source: 'option-chain snapshot' }]);
  });
  it('keeps zero premiums and stale source timestamps visible', async () => {
    const { env } = setup({ ltp: 0, ts: '2020-01-01T00:00:00Z' });
    const response = await trading.request(`/quotes?contracts=${encodeURIComponent(JSON.stringify([contract]))}`, {}, env);
    expect((await response.json() as { quotes: { ltp: number; at: string }[] }).quotes[0]).toMatchObject({ ltp: 0, at: '2020-01-01T00:00:00Z' });
  });
  it('prefers newer broker-monitor marks over older chain snapshots', async () => {
    const at = new Date(Date.now() - 5000).toISOString();
    const { env } = setup({ ltp: 120, ts: '2020-01-01T00:00:00Z' }, [{ legs_json: JSON.stringify([contract]), value_json: '[125.5]', last_mark_at: at }]);
    const response = await trading.request(`/quotes?contracts=${encodeURIComponent(JSON.stringify([contract]))}`, {}, env);
    expect((await response.json() as { quotes: unknown[] }).quotes[0]).toMatchObject({ ltp: 125.5, at, source: 'broker monitor' });
  });
  it('keeps a newer chain quote ahead of an older broker mark', async () => {
    const at = new Date(Date.now() - 1000).toISOString();
    const { env } = setup({ ltp: 123, ts: at }, [{ legs_json: JSON.stringify([contract]), value_json: '[125.5]', last_mark_at: '2020-01-01T00:00:00Z' }]);
    const response = await trading.request(`/quotes?contracts=${encodeURIComponent(JSON.stringify([contract]))}`, {}, env);
    expect((await response.json() as { quotes: unknown[] }).quotes[0]).toMatchObject({ ltp: 123, at, source: 'option-chain snapshot' });
  });
  it('returns the timestamped NIFTY tick without fabricating a new source time', async () => {
    const { env } = setup(null);
    const at = '2020-01-01T00:00:00Z';
    Object.assign(env, { LIVE: { idFromName: () => 'live', get: () => ({ all: async () => ({ NIFTY: { ltp: 22584.35, receivedAt: at } }) }) } });
    const response = await trading.request(`/quotes?contracts=${encodeURIComponent(JSON.stringify([contract]))}`, {}, env);
    expect((await response.json() as { spot: unknown }).spot).toEqual({ ltp: 22584.35, at, source: 'Broker spot tick' });
  });
  it('does not let malformed broker marks hide a valid chain quote', async () => {
    const { env } = setup({ ltp: 120, ts: '2020-01-01T00:00:00Z' }, [{ legs_json: 'invalid', value_json: '[125.5]', last_mark_at: new Date().toISOString() }]);
    const response = await trading.request(`/quotes?contracts=${encodeURIComponent(JSON.stringify([contract]))}`, {}, env);
    expect((await response.json() as { quotes: unknown[] }).quotes[0]).toMatchObject({ ltp: 120, source: 'option-chain snapshot' });
  });
  it.each(['bad json', '{}', '[null]', JSON.stringify([{ ...contract, strike: -1 }]), JSON.stringify([{ ...contract, option_type: 'invalid' }]), JSON.stringify(Array(49).fill(contract))])('rejects malformed or excessive requests before querying', async input => {
    const { env, prepare } = setup(null);
    expect((await trading.request(`/quotes?contracts=${encodeURIComponent(input)}`, {}, env)).status).toBe(400);
    expect(prepare).not.toHaveBeenCalled();
  });
});
