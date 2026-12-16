import { describe, expect, it } from 'vitest';
import { cleanTicks } from '../src/lib/live-tick';

const good = {
  symbol: 'NIFTY', ltp: 25012.5, receivedAt: '2026-10-13T05:01:03.120Z',
  minute: { ts: '2026-10-13T10:31:00+05:30', open: 25010, high: 25015, low: 25008, close: 25012.5 },
  day: { open: 24950, high: 25040, low: 24930, prevClose: 24980 }, volume: 123456,
};

describe('live ticks', () => {
  it('keeps a valid tick and normalises its time', () => {
    const [t] = cleanTicks([good]);
    expect(t.ltp).toBe(25012.5);
    expect(t.minute?.ts).toBe('2026-10-13T10:31:00+05:30');
    expect(t.receivedAt).toBe('2026-10-13T05:01:03.120Z');
  });

  it('drops unknown symbols, bad prices and bad timestamps', () => {
    expect(cleanTicks([{ ...good, symbol: 'SENSEX' }, { ...good, ltp: 0 }, { ...good, receivedAt: 'yesterday' }])).toEqual([]);
    expect(cleanTicks('nope')).toEqual([]);
  });

  it('keeps the price but drops a malformed forming candle or day stats', () => {
    const [t] = cleanTicks([{ ...good, minute: { ...good.minute, ts: '2026-10-13 10:31' }, day: { open: -1, high: 'x' } }]);
    expect(t.minute).toBeNull();
    expect(t.day).toEqual({ open: null, high: null, low: null, prevClose: null });
  });
});
