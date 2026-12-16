import { describe, expect, it } from 'vitest';
import { sizeLots, sizingSummary, type SizingInput } from '../src/trading/sizing';
// @ts-expect-error plain .mjs from the VPS gateway, no types
import { sliceQuantities } from '../../vps/gateway/orders.mjs';

// A bear call spread on NIFTY (lot 65): credit 40, stop at net −60 (risk 20/unit), 100-pt wings, ₹20L capital, 1% daily loss.
const base = (over: Partial<SizingInput> = {}): SizingInput => ({
  requested: 10, confidence: 70, multiplier: 1, cap: { cap: 26, reasons: ['Limits Panel max 26'] }, lotSize: 65,
  riskPerUnit: 20, legPremiums: [60, 20], dailyLossLeft: 20_000, marginPerLot: 4_000, availableMargin: null,
  capital: 2_000_000, openMargin: 0, ...over,
});

describe('sizeLots — approved lots = min(AI, strategy cap, risk budget, margin, exposure)', () => {
  it.each([
    [1, false, 0, 'ai'],     // below the 5-lot minimum: refused, never resized up
    [5, true, 5, 'ai'],
    [10, true, 10, 'ai'],
    // loss at stop per lot = 20 × 65 + (60+20) × 65 × 0.0022 = 1311.44; (20,000 − 80 brokerage) ÷ 1311.44 = 15.19 → 15
    [20, true, 15, 'risk'],
    [30, true, 15, 'risk'],
  ])('requested %i lots → ok=%s, lots=%i, binding=%s', (requested, ok, lots, binding) => {
    const s = sizeLots(base({ requested }));
    expect(s.ok).toBe(ok);
    expect(s.binding).toBe(binding);
    if (ok) expect(s.lots).toBe(lots);
  });

  it('records every reduction with the component and rule responsible', () => {
    const s = sizeLots(base({ requested: 30, cap: { cap: 26, reasons: ['Limits Panel max 26'] }, availableMargin: 50_000 }));
    expect(s.reductions.map(r => r.component)).toEqual(['strategy', 'risk', 'margin']);
    expect(s.reductions[0]).toMatchObject({ from: 30, to: 26 });
    expect(s.reductions[1]).toMatchObject({ from: 26, to: 15 });
    expect(s.reductions[2]).toMatchObject({ from: 15, to: 11 });          // 50,000 ÷ 4,200 = 11.9
    expect(s.lots).toBe(11);
    expect(sizingSummary(s)).toContain('binding margin');
  });

  it('the improvement / muzzle cap of 5 pins every trade at exactly 5 lots (the observed bug)', () => {
    for (const requested of [5, 10, 20, 30]) {
      const s = sizeLots(base({ requested, cap: { cap: 5, reasons: ['no measured improvement yesterday: cap 5'] } }));
      expect(s.lots).toBe(5);
    }
  });

  it('insufficient margin below the minimum refuses the trade', () => {
    const s = sizeLots(base({ requested: 10, availableMargin: 12_000 }));   // 12,000 ÷ 4,200 = 2 lots
    expect(s.ok).toBe(false);
    expect(s.binding).toBe('margin');
    expect(s.refusal).toMatch(/margin allows only 2 lot\(s\), below the minimum of 5/);
  });

  it('portfolio exposure: margin already open on the venue lowers the lots', () => {
    // naked SELL_CE: ~₹2.1L margin per lot; ₹20L capital with ₹10.5L already open → (20L − 10.5L) ÷ 2.205L = 4 → refused
    const s = sizeLots(base({ requested: 10, marginPerLot: 210_000, openMargin: 1_050_000, riskPerUnit: 10, dailyLossLeft: 200_000 }));
    expect(s.caps.exposure).toBe(4);
    expect(s.ok).toBe(false);
    const fresh = sizeLots(base({ requested: 26, marginPerLot: 210_000, riskPerUnit: 10, dailyLossLeft: 200_000 }));
    expect(fresh.lots).toBe(9);                                          // 20L ÷ 2.205L
    expect(fresh.binding).toBe('exposure');
  });

  it('daily loss already used up shrinks the risk budget', () => {
    const s = sizeLots(base({ requested: 10, dailyLossLeft: 5_000 }));     // (5000 − 80) ÷ 1311.44 = 3
    expect(s.ok).toBe(false);
    expect(s.binding).toBe('risk');
  });

  it('never sizes a trade without a stop-loss distance or a margin figure', () => {
    expect(sizeLots(base({ riskPerUnit: 0 })).refusal).toMatch(/stop-loss/);
    expect(sizeLots(base({ riskPerUnit: -5 })).ok).toBe(false);
    expect(sizeLots(base({ marginPerLot: 0 })).refusal).toMatch(/margin/);
  });

  it('confidence and multiplier never raise the lot count', () => {
    const low = sizeLots(base({ requested: 8, confidence: 40, multiplier: 0.5 }));
    const high = sizeLots(base({ requested: 8, confidence: 99, multiplier: 1 }));
    expect(low.lots).toBe(8);
    expect(high.lots).toBe(8);
  });

  it('logs the inputs needed for the trade record', () => {
    const s = sizeLots(base({ requested: 12 }));
    expect(s.inputs).toMatchObject({ requested: 12, confidence: 70, capital: 2_000_000, lossAtStopPerLot: 1311.44, costPerLot: 11.44, fixedCosts: 80 });
    expect(s.caps).toEqual({ ai: 12, strategy: 26, risk: 15, margin: null, exposure: 476 });
  });
});

describe('sliceQuantities — freeze-quantity slicing keeps the full approved quantity', () => {
  it.each([1, 5, 10, 20, 26, 27, 28, 30, 50])('%i lots of 65 with freeze 1800', lots => {
    const qty = lots * 65;
    const slices: number[] = sliceQuantities(qty, 65, 1800);
    expect(slices.reduce((a, b) => a + b, 0)).toBe(qty);
    for (const q of slices) { expect(q % 65).toBe(0); expect(q).toBeLessThanOrEqual(1800); }
  });

  it('30 lots → one 27-lot slice + one 3-lot slice', () => {
    expect(sliceQuantities(30 * 65, 65, 1800)).toEqual([1755, 195]);
  });
});
