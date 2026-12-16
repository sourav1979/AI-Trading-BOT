import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { expiryPeriod, nextTradeNo, tradeName } from '../src/trading/trade-number';
import { activeStopOf, formatRatio, riskReward } from '../../web/src/riskReward';

describe('trade name', () => {
  it('reads as <PERIOD>_<STRATEGY>_<day><MON><yy>-<seq>', () => {
    expect(tradeName('2026-12-29', 'BULL_CALL_SPREAD', 10)).toBe('MONTHLY_BULL_CALL_SPREAD_29DEC26-0010');
    expect(tradeName('2026-11-10', 'SELL_PE', 1)).toBe('WEEKLY_SELL_PE_10NOV26-0001');
  });

  it('is WEEKLY unless the expiry is the last one of its month', () => {
    expect(expiryPeriod('2026-11-10')).toBe('WEEKLY');   // a Tuesday; the next weekly expiry (17 Nov) is still November
    expect(expiryPeriod('2026-11-24')).toBe('MONTHLY');  // the last Tuesday of November: the next expiry is in December
    expect(expiryPeriod('2026-12-29')).toBe('MONTHLY');
  });

  it('continues from the highest running number already issued for that expiry date', async () => {
    const env = (last: number | null) => ({ DB: { prepare: () => ({ bind: () => ({ first: async () => ({ last }) }) }) } }) as unknown as Env;
    expect(await nextTradeNo(env(7), '2026-11-10', 'SELL_PE')).toBe('WEEKLY_SELL_PE_10NOV26-0008');
    expect(await nextTradeNo(env(null), '2026-11-10', 'SELL_PE')).toBe('WEEKLY_SELL_PE_10NOV26-0001');
  });
});

describe('risk to reward', () => {
  // Net premium: a trade profits when the mark rises. Entry −19.65 (credit), stop −39.3, target −5 (the Neo ticket shape).
  const base = { entry: -19.65, initialStop: -39.3, stop: -39.3, target: -5 };

  it('at the entry mark, the ratio is target distance over stop distance', () => {
    const r = riskReward({ ...base, mark: -19.65 });
    expect(r.state).toBe('OPEN');
    expect(r.ratio).toBeCloseTo(14.65 / 19.65, 3);
    expect(r.atEntry).toBeCloseTo(14.65 / 19.65, 3);
  });

  it('moves as the mark moves: the ratio left falls as the mark nears the target', () => {
    // It measures what remains from the current mark: closer to the target means less reward left for the same stop.
    expect(riskReward({ ...base, mark: -12 }).ratio!).toBeLessThan(riskReward({ ...base, mark: -19.65 }).ratio!);
  });

  it('a trailing stop that has moved up shrinks the risk and changes the ratio', () => {
    const trailing = { activate_at: -10, trail_by: 5 };
    // Peak −8 reached the activation level, so the trailing stop is max(−39.3, −8 − 5) = −13.
    expect(activeStopOf(-39.3, -8, trailing)).toBe(-13);
    const r = riskReward({ ...base, mark: -8, peak: -8, trailing });
    expect(r.activeStop).toBe(-13);
    expect(r.ratio).toBeCloseTo(3 / 5, 3);
  });

  it('before the trail activates, the fixed stop is used', () => {
    expect(activeStopOf(-39.3, -15, { activate_at: -10, trail_by: 5 })).toBe(-39.3);
  });

  it('reports a reached stop or target instead of a ratio', () => {
    expect(riskReward({ ...base, mark: -40 }).state).toBe('STOP_HIT');
    expect(riskReward({ ...base, mark: -4 }).state).toBe('TARGET_HIT');
    expect(riskReward({ ...base, mark: null }).state).toBe('NO_MARK');
  });

  it('formats the ratio for display', () => {
    expect(formatRatio(2.4)).toBe('1 : 2.40');
    expect(formatRatio(null)).toBe('—');
  });
});
