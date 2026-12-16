// Parity of the Worker's daily feature port (src/engine/daily-features.ts) with the Python reference (ai_agent/features.py).
// The fixture is written by `python -m ai_agent.feature_fixture` from recorded NIFTY, INDIAVIX and option-chain data.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildDailyFeatures } from '../src/engine/daily-features';

const fx = JSON.parse(readFileSync(resolve(globalThis.process.cwd(), 'test', 'fixtures', 'daily-features-parity.json'), 'utf8'));
const TOL = 1e-6;

describe('daily feature parity with the Python reference (tolerance 1e-6)', () => {
  const out = buildDailyFeatures({ dates: fx.dates, nifty: fx.nifty, vix: fx.vix, chain: fx.chain });

  it('produces every feature the Python version produces, for every session', () => {
    expect(Object.keys(out.features).sort()).toEqual([...fx.features].sort());
    for (const name of fx.features) expect(out.features[name]).toHaveLength(fx.dates.length);
  });

  for (const name of fx.features) {
    it(`${name} matches Python on every session`, () => {
      const want = fx.expected[name];
      const got = out.features[name];
      const bad = [];
      let worst = 0;
      for (let i = 0; i < want.length; i++) {
        const w = want[i], g = got[i];
        if (w === null) { if (!Number.isNaN(g)) bad.push(`${fx.dates[i]}: expected NaN, got ${g}`); continue; }
        if (!Number.isFinite(g)) { bad.push(`${fx.dates[i]}: expected ${w}, got ${g}`); continue; }
        const diff = Math.abs(g - w);
        worst = Math.max(worst, diff);
        if (diff > TOL) bad.push(`${fx.dates[i]}: ${w} vs ${g}`);
      }
      expect(bad.slice(0, 5)).toEqual([]);
      expect(worst).toBeLessThanOrEqual(TOL);
    });
  }
});
