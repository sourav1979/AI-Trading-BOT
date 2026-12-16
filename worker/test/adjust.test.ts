import { describe, expect, it } from 'vitest';
import { planRestructure, remainingMaxLoss } from '../src/trading/adjust';
import type { TradeLeg } from '../src/trading/trades';

const L = (side: 'BUY' | 'SELL', option_type: 'CE' | 'PE', strike: number, entry = 0): TradeLeg => ({ side, option_type, strike, expiry: '2026-10-20', entry });
const ref = (side: 'BUY' | 'SELL', option_type: 'CE' | 'PE', strike: number) => ({ side, option_type, strike });

describe('remaining max loss', () => {
  it('is unlimited for a naked short call and bounded once hedged', () => {
    expect(remainingMaxLoss([ref('SELL', 'CE', 24800)], [40])).toBe(Infinity);
    // Bear call spread 24800/25000: value −40 + 12 = −28; worst payoff −200 → 172 per unit.
    expect(remainingMaxLoss([ref('SELL', 'CE', 24800), ref('BUY', 'CE', 25000)], [40, 12])).toBe(172);
  });
  it('a naked short put is bounded by its strike', () => {
    expect(remainingMaxLoss([ref('SELL', 'PE', 24200)], [30])).toBe(24170);   // −30 − (−24200)
  });
});

describe('AI restructure rules', () => {
  const strangle = [L('SELL', 'CE', 24800, 40), L('SELL', 'PE', 24200, 35)];
  const ltps = [90, 10];                       // NIFTY rallied: the call side is threatened
  const intraday = { trade_type: 'INTRADAY' as const, stop_loss: -150 };   // current net −100 → stop risks 50/unit

  it('accepts hedging a strangle into an iron condor', () => {
    const p = planRestructure(intraday, strangle, ltps, { close_legs: [], add_legs: [ref('BUY', 'CE', 25000), ref('BUY', 'PE', 24000)], stop_loss: -110, target: -40 }, [30, 3]);
    expect(p.problems).toEqual([]);
    expect(p.lossBefore).toBe(Infinity);
    expect(p.lossAfter).toBeLessThan(Infinity);
  });

  it('accepts rolling the threatened short call further out', () => {
    const p = planRestructure(intraday, strangle, ltps, { close_legs: [ref('SELL', 'CE', 24800)], add_legs: [ref('SELL', 'CE', 25000)], stop_loss: -80, target: -15 }, [30]);
    expect(p.problems).toEqual([]);
  });

  it('refuses new shorts, rolls inward, removing a hedge and a looser stop', () => {
    const add = planRestructure(intraday, strangle, ltps, { close_legs: [], add_legs: [ref('SELL', 'CE', 25000)], stop_loss: -180, target: -60 }, [30]);
    expect(add.problems.join()).toMatch(/only allowed as a roll/);
    const inward = planRestructure(intraday, strangle, ltps, { close_legs: [ref('SELL', 'CE', 24800)], add_legs: [ref('SELL', 'CE', 24700)], stop_loss: -200, target: -100 }, [150]);
    expect(inward.problems.join()).toMatch(/further OTM/);
    const spread = [L('SELL', 'CE', 24800, 40), L('BUY', 'CE', 25000, 12)];
    const unhedge = planRestructure(intraday, spread, [60, 20], { close_legs: [ref('BUY', 'CE', 25000)], add_legs: [], stop_loss: -90, target: -10 }, []);
    expect(unhedge.problems.join()).toMatch(/without its hedge|worst-case loss/);
    const loose = planRestructure(intraday, strangle, ltps, { close_legs: [], add_legs: [ref('BUY', 'CE', 25000)], stop_loss: -200, target: -40 }, [30]);
    expect(loose.problems.join()).toMatch(/risks .* more than the current/);
  });

  it('positional trades must stay fully hedged', () => {
    const condor = [L('SELL', 'CE', 24800, 40), L('BUY', 'CE', 25000, 12), L('SELL', 'PE', 24200, 35), L('BUY', 'PE', 24000, 10)];
    const p = planRestructure({ trade_type: 'POSITIONAL', stop_loss: -120 }, condor, [90, 30, 10, 3], { close_legs: [ref('BUY', 'PE', 24000)], add_legs: [], stop_loss: -100, target: -20 }, []);
    expect(p.ok).toBe(false);
  });
});
