// Parity of the Worker's combiner (src/engine/combine.ts) with the Python reference (ai_agent/prediction_combiner.py).
// Fixture: `python -m ai_agent.combiner_fixture` (one real cycle, plus a labelled synthetic case where the models beat the baseline).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { combine } from '../src/engine/combine';

const fx = JSON.parse(readFileSync(resolve(globalThis.process.cwd(), 'test', 'fixtures', 'combiner-parity.json'), 'utf8'));
const TOL = 1e-4;

// Leaf-by-leaf comparison: numbers within TOL, null equals null/undefined, everything else exact.
function diffs(want, got, path = '', out = []) {
  if (want === null || want === undefined) {
    if (got !== null && got !== undefined) out.push(`${path}: expected null, got ${JSON.stringify(got)}`);
    return out;
  }
  if (typeof want === 'number') {
    if (typeof got !== 'number' || !Number.isFinite(got) || Math.abs(got - want) > TOL) out.push(`${path}: ${want} vs ${got}`);
    return out;
  }
  if (typeof want !== 'object') {
    if (want !== got) out.push(`${path}: ${JSON.stringify(want)} vs ${JSON.stringify(got)}`);
    return out;
  }
  if (Array.isArray(want)) {
    if (!Array.isArray(got) || got.length !== want.length) { out.push(`${path}: array length ${want.length} vs ${Array.isArray(got) ? got.length : 'not array'}`); return out; }
    want.forEach((w, i) => diffs(w, got[i], `${path}[${i}]`, out));
    return out;
  }
  const keys = new Set([...Object.keys(want), ...Object.keys(got ?? {})].filter(k => want[k] !== undefined || (got ?? {})[k] !== undefined));
  for (const k of keys) {
    if (want[k] === undefined && (got ?? {})[k] !== undefined && (got ?? {})[k] !== null) { out.push(`${path}.${k}: unexpected ${JSON.stringify(got[k])}`); continue; }
    diffs(want[k], (got ?? {})[k], `${path}.${k}`, out);
  }
  return out;
}

for (const c of fx.cases) {
  describe(`combiner parity, case "${c.name}"`, () => {
    const got = combine(c.outputs, { missing: fx.freshness.missing, market_open: fx.freshness.market_open }, fx.spot);
    it('outlook, status and primary horizon match Python', () => {
      expect({ outlook: got.outlook, status: got.status, primary_horizon: got.primary_horizon })
        .toEqual({ outlook: c.expected.outlook, status: c.expected.status, primary_horizon: c.expected.primary_horizon });
    });
    it('every horizon, volatility range, regime and factor matches Python within 1e-4', () => {
      const bad = diffs(c.expected, got);
      expect(bad.slice(0, 8)).toEqual([]);
    });
  });
}
