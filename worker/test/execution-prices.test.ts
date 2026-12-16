import { describe, expect, it } from 'vitest';
import { netOf } from '../src/trading/trades';

describe('execution price validation', () => {
  const legs = [{ side: 'BUY' as const }, { side: 'SELL' as const }];

  it('retains signed spread pricing and zero-valued options', () => {
    expect(netOf(legs, [20, 50])).toBe(-30);
    expect(netOf(legs, [0, 0])).toBe(0);
  });

  it('rejects missing, extra, negative and nonfinite leg prices', () => {
    for (const prices of [[20], [20, 30, 40], [20, -1], [20, NaN], [20, Infinity]]) {
      expect(() => netOf(legs, prices)).toThrow('Every trade leg');
    }
    expect(() => netOf([], [])).toThrow('Every trade leg');
  });
});
