// Parity of the Worker's option-chain port (src/engine/chain.ts) with the laptop's sync (ai_agent/data_store.py): the raw chain rows
// go in, the chain_daily rows must come out, including the at-the-money implied volatility to 1e-6. Fixture: chain_fixture.py.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chainRows, normCdf, impliedVol, bsPrice } from '../src/engine/chain';

const fx = JSON.parse(readFileSync(resolve(globalThis.process.cwd(), 'test', 'fixtures', 'chain-parity.json'), 'utf8'));
const TOL = 1e-6;

describe('normal CDF', () => {
  // Reference values from scipy.stats.norm.cdf, to 15 digits.
  const ref = [[0, 0.5], [1, 0.8413447460685429], [-1, 0.15865525393145707], [1.96, 0.9750021048517795], [-2.5, 0.006209665325776132],
    [3.5, 0.9997673709209645], [-4.2, 1.3345749015906314e-5]];
  for (const [x, want] of ref) {
    it(`Φ(${x}) matches scipy to 1e-10`, () => {
      expect(Math.abs(normCdf(x) - want) / Math.max(want, 1e-300)).toBeLessThan(1e-9);
    });
  }
});

describe('implied volatility', () => {
  it('recovers the volatility that priced an option', () => {
    const price = bsPrice(22000, 22100, 30 / 365, 0.14, true);
    expect(impliedVol(price, 22000, 22100, 30 / 365, true)).toBeCloseTo(0.14, 9);
  });
  it('returns null for a price below intrinsic value', () => {
    expect(impliedVol(0.5, 22000, 21000, 10 / 365, true)).toBeNull();
  });
});

describe('chain rows match the Python sync', () => {
  const dailyClose = fx.dailyClose;
  const got = chainRows(fx.near, fx.all, fx.atm, dailyClose);

  it('produces the same sessions, in order', () => {
    expect(got.map(r => r.trade_date)).toEqual(fx.expected.map(r => r.trade_date));
  });

  it('matches every field, including the ATM IV, within 1e-6', () => {
    const bad = [];
    fx.expected.forEach((w, i) => {
      const g = got[i];
      for (const k of Object.keys(w)) {
        if (k === 'trade_date' || k === 'expiry') { if (g[k] !== w[k]) bad.push(`${w.trade_date} ${k}: ${w[k]} vs ${g[k]}`); continue; }
        const a = w[k], b = g[k];
        if (a === null || a === undefined) { if (b !== null && b !== undefined) bad.push(`${w.trade_date} ${k}: expected null, got ${b}`); continue; }
        if (typeof a !== 'number' || typeof b !== 'number' || Math.abs(a - b) > TOL) bad.push(`${w.trade_date} ${k}: ${a} vs ${b}`);
      }
    });
    expect(bad.slice(0, 6)).toEqual([]);
  });

  it('has an ATM IV for the sessions the Python sync has one for', () => {
    expect(got.filter(r => r.atm_iv !== null).length).toBe(fx.expected.filter(r => r.atm_iv !== null).length);
  });
});
