import { describe, expect, it } from 'vitest';
import { recentFactor } from '../src/ai/consensus';

describe('recent form (Daily Learning feedback)', () => {
  it('leaves the 30-day weight alone with fewer than 5 judged calls in the last 7 days', () => {
    expect(recentFactor(4, 0)).toBe(1);
    expect(recentFactor(0, 0)).toBe(1);
  });

  it('halves the weight of a model below 45% over the last 7 days', () => {
    expect(recentFactor(10, 4)).toBe(0.5);
  });

  it('boosts a model at 65% or more over the last 7 days', () => {
    expect(recentFactor(10, 7)).toBe(1.2);
  });

  it('keeps the weight in between', () => {
    expect(recentFactor(10, 5)).toBe(1);
  });
});
