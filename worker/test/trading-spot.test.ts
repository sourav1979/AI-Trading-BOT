import { describe, expect, it, vi } from 'vitest';
import { tradingSpot } from '../src/lib/trading-spot';
import type { Env } from '../src/env';
import type { LiveTick } from '../src/lib/live-tick';

const now = Date.parse('2026-10-30T17:00:00Z');
const tick = (ltp: number, receivedAt: string) => ({ ltp, receivedAt }) as LiveTick;
function database(candle: unknown = null, daily: unknown = null) {
  const prepare = vi.fn((sql: string) => ({ first: async () => sql.includes('hist_candles_1m') ? candle : daily }));
  return { env: { DB: { prepare } } as unknown as Env, prepare };
}
describe('Trading page NIFTY spot', () => {
  it('uses a recent tick without reading historical prices', async () => {
    const { env, prepare } = database();
    expect(await tradingSpot(env, tick(22901, '2026-10-30T16:59:55Z'), now)).toMatchObject({ ltp: 22901, source: 'Broker spot tick' });
    expect(prepare).not.toHaveBeenCalled();
  });
  it('recovers spot after live memory is cleared and preserves the candle timestamp', async () => {
    const { env } = database({ close: 22890, ts: '2026-10-30T15:29:00+05:30' });
    expect(await tradingSpot(env, undefined, now)).toEqual({ ltp: 22890, at: '2026-10-30T15:29:00+05:30', source: 'Latest 1-minute spot candle' });
  });
  it('chooses the newer recorded candle instead of an older tick', async () => {
    const { env } = database({ close: 22890, ts: '2026-10-30T10:00:00Z' });
    expect((await tradingSpot(env, tick(22800, '2026-10-30T09:00:00Z'), now))?.ltp).toBe(22890);
  });
  it('uses daily spot close when neither ticks nor minute candles exist', async () => {
    const { env } = database(null, { close: 22880, date: '2026-10-30' });
    expect(await tradingSpot(env, undefined, now)).toEqual({ ltp: 22880, at: '2026-10-30T15:30:00+05:30', source: 'Recorded daily spot close' });
  });
  it('does not fabricate a spot price or accept invalid or future records', async () => {
    const { env } = database({ close: -1, ts: 'bad' }, { close: 22880, date: '2026-11-03' });
    expect(await tradingSpot(env, tick(NaN, '2026-10-30T16:59:55Z'), now)).toBeNull();
  });
});
