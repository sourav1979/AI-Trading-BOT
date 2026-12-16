import { describe, expect, it } from 'vitest';
import { HARD_MAX_LOTS, MIN_LOTS, orderLots } from '../src/trading/rewards';

describe('lot size (AI_TRADING_AGENTS.md §3: minimum 5, maximum from the Limits Panel, ceiling 50)', () => {
  it('keeps the requested lots when they sit between the minimum and the cap', () => {
    expect(orderLots(7, 20)).toBe(7);
  });

  it('never goes above the cap', () => {
    expect(orderLots(30, 12)).toBe(12);
  });

  it('refuses a ticket below the minimum rather than resizing it up', () => {
    expect(() => orderLots(3, 20)).toThrow(/below the minimum of 5/);
  });

  it('refuses when the cap itself is below the minimum', () => {
    expect(() => orderLots(5, 2)).toThrow(/cap 2 is below the minimum/);
  });

  it('has the constants the doc sets', () => {
    expect(MIN_LOTS).toBe(5);
    expect(HARD_MAX_LOTS).toBe(50);
  });
});
