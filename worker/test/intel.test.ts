import { describe, expect, it } from 'vitest';
import { breadth, divergenceBlock, oiVelocity, strategyFor } from '../src/engine/intel';
import type { ChainRow } from '../src/engine/indicators';

const moves = (hdfc: number, ril: number, icici: number, infy: number, tcs: number) =>
  ({ HDFCBANK: hdfc, RELIANCE: ril, ICICIBANK: icici, INFY: infy, TCS: tcs });
const row = (strike: number, option_type: 'CE' | 'PE', oi: number | null): ChainRow => ({ strike, option_type, ltp: 10, volume: 0, oi });

describe('heavyweight breadth', () => {
  it('is +1 when every covered heavyweight is up and −1 when all are down', () => {
    expect(breadth(moves(1, 1, 1, 1, 1)).score).toBe(1);
    expect(breadth(moves(-1, -1, -1, -1, -1)).score).toBe(-1);
  });

  it('weights the big names: HDFC Bank and Reliance down outweighs three small gains', () => {
    const b = breadth(moves(-1, -1, 0.5, 0.5, 0.5));
    expect(b.score).toBeLessThan(0);
    expect(b.divergence).toBe('BEARISH');
  });

  it('flags a bullish divergence when the leaders are both up even if the score is modest', () => {
    const b = breadth(moves(0.4, 0.4, -1, -1, -1));   // score ≈ −0.14: not one-sided on its own, but both leaders are up
    expect(b.score).toBeGreaterThan(-0.25);
    expect(b.divergence).toBe('BULLISH');
  });

  it('is silent with fewer than three heavyweights priced', () => {
    const b = breadth({ HDFCBANK: -2, RELIANCE: -2, ICICIBANK: null, INFY: null, TCS: null });
    expect(b.coverage).toBe(2);
    expect(b.divergence).toBeNull();
  });

  it('gates a directional debit buy against the heavyweights, never a credit trade', () => {
    const down = breadth(moves(-1, -1, -1, -1, -1));
    expect(divergenceBlock(1, down)).toMatch(/Constituent divergence/);      // BUY_CE into a falling heavyweight tape
    expect(divergenceBlock(-1, down)).toBeNull();                            // BUY_PE with them falling is fine
    expect(divergenceBlock(0, down)).toBeNull();
  });
});

describe('OI velocity', () => {
  const atm = 24500, step = 50;
  it('reads call unwinding with put writing as a bullish short squeeze', () => {
    const then = [row(24500, 'CE', 1000), row(24500, 'PE', 1000)];
    const now = [row(24500, 'CE', 900), row(24500, 'PE', 1100)];   // calls −10 %, puts +10 %
    const v = oiVelocity(now, then, atm, step, 5)!;
    expect(v.pattern).toBe('BULLISH_SHORT_SQUEEZE');
    expect(v.ceChgPct).toBe(-10);
    expect(v.peChgPct).toBe(10);
  });

  it('reads call writing with put unwinding as the bearish mirror', () => {
    const then = [row(24500, 'CE', 1000), row(24500, 'PE', 1000)];
    const now = [row(24500, 'CE', 1100), row(24500, 'PE', 900)];
    expect(oiVelocity(now, then, atm, step, 5)!.pattern).toBe('BEARISH_CALL_WRITING');
  });

  it('ignores strikes outside the band and missing OI', () => {
    const then = [row(24500, 'CE', 1000), row(24500, 'PE', 1000), row(25200, 'CE', 1000)];
    const now = [row(24500, 'CE', 1000), row(24500, 'PE', 1000), row(25200, 'CE', 5000), row(24450, 'PE', null)];
    const v = oiVelocity(now, then, atm, step, 5)!;
    expect(v.strikes).toBe(1);                 // only 24500 is in the band and priced in both snapshots
    expect(v.ceChg).toBe(0);
  });

  it('returns null when the two snapshots share no strikes', () => {
    expect(oiVelocity([row(24500, 'CE', 1000), row(24500, 'PE', 1000)], [row(24000, 'CE', 1000)], atm, step, 5)).toBeNull();
  });
});

describe('IV strategy selector', () => {
  it('selects credit spreads only above 70', () => {
    expect(strategyFor(85).allowed).toBe('CREDIT_SPREADS');
    expect(strategyFor(70).allowed).toBe('DEBIT_BUYS');
  });

  it('selects debit buys below 35 and in the middle band', () => {
    expect(strategyFor(20).regime).toBe('LOW');
    expect(strategyFor(50).regime).toBe('MID');
    expect(strategyFor(50).allowed).toBe('DEBIT_BUYS');
  });

  it('selects nothing when the percentile is unknown', () => {
    expect(strategyFor(null).allowed).toBeNull();
  });
});

describe('live ticks for the heavyweights', () => {
  it('accepts heavyweight ticks alongside the index ticks', async () => {
    const { cleanTicks } = await import('../src/lib/live-tick');
    const tick = (symbol: string) => ({ symbol, ltp: 100, receivedAt: '2026-10-27T04:00:00Z', minute: null, day: { open: 99, high: 101, low: 98, prevClose: 98.5 }, volume: 1 });
    const out = cleanTicks([tick('NIFTY'), tick('HDFCBANK'), tick('RELIANCE'), tick('ICICIBANK'), tick('INFY'), tick('TCS'), tick('SOMETHING')]);
    expect(out.map(t => t.symbol)).toEqual(['NIFTY', 'HDFCBANK', 'RELIANCE', 'ICICIBANK', 'INFY', 'TCS']);
  });
});
