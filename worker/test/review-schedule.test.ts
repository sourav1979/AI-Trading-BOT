import { describe, expect, it } from 'vitest';
import { reviewReason } from '../src/trading/review-schedule';
const now = Date.parse('2026-10-13T05:00:00Z');
const previous = (minutes: number) => ({ attempted_at: new Date(now - minutes * 60_000).toISOString(), spot: 25000, vix: 15 });
describe('position review schedule', () => {
  it('reviews intraday every five minutes and positional every fifteen', () => {
    expect(reviewReason('INTRADAY', previous(4), now, 25000, 15)).toBeNull();
    expect(reviewReason('INTRADAY', previous(5), now, 25000, 15)).toBe('SCHEDULED');
    expect(reviewReason('POSITIONAL', previous(10), now, 25000, 15)).toBeNull();
    expect(reviewReason('POSITIONAL', previous(15), now, 25000, 15)).toBe('SCHEDULED');
  });
  it('triggers early reviews for moves in either direction', () => {
    expect(reviewReason('POSITIONAL', previous(3), now, 25100, 15)).toBe('PRICE_EVENT');
    expect(reviewReason('POSITIONAL', previous(3), now, 24900, 15)).toBe('PRICE_EVENT');
    expect(reviewReason('POSITIONAL', previous(3), now, 25000, 16)).toBe('VOLATILITY_EVENT');
  });
  it('limits repeated events and handles missing values', () => {
    expect(reviewReason('INTRADAY', previous(2), now, 26000, 20)).toBeNull();
    expect(reviewReason('POSITIONAL', previous(3), now, null, null)).toBeNull();
    expect(reviewReason('INTRADAY', null, now, 25000, 15)).toBe('SCHEDULED');
  });
});
