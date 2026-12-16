import { describe, expect, it } from 'vitest';
import {
  adx, aggregate, atr, blackScholes, bollinger, cpr, ema, expectedMove, impliedVol, macd, macroRegime, oiWalls, pcr, percentileRank, pointOfControl, rsi, superTrend, vwap, type Bar,
} from '../src/engine/indicators';
import { validateTicket, type Ticket } from '../src/ai/pipeline';
import type { Limits, Snapshot } from '../src/engine/signals';

const bar = (i: number, close: number, range = 10, volume = 100): Bar => ({
  ts: `2026-10-12T${String(9 + Math.floor((15 + i) / 60)).padStart(2, '0')}:${String((15 + i) % 60).padStart(2, '0')}:00+05:30`,
  open: close - range / 4, high: close + range / 2, low: close - range / 2, close, volume,
});
const trend = (n: number, start: number, step: number) => Array.from({ length: n }, (_, i) => bar(i, start + i * step));

describe('indicators', () => {
  it('EMA converges to a constant series', () => {
    expect(ema([5, 5, 5, 5], 3).at(-1)).toBe(5);
    expect(ema([1, 2, 3], 2)).toEqual([1, 1.6666666666666665, 2.5555555555555554]);
  });

  it('RSI is 100 in a pure up-trend, 0 in a pure down-trend and NaN during warm-up', () => {
    const up = Array.from({ length: 30 }, (_, i) => 100 + i);
    expect(rsi(up, 14)[13]).toBeNaN();
    expect(rsi(up, 14).at(-1)).toBe(100);
    expect(rsi(up.map(v => -v), 14).at(-1)).toBe(0);
    const zigzag = Array.from({ length: 40 }, (_, i) => 100 + (i % 2 ? 1 : -1));
    const last = rsi(zigzag, 14).at(-1)!;
    expect(last).toBeGreaterThan(45);
    expect(last).toBeLessThan(55);
  });

  it('Bollinger Bands collapse on a flat series and are symmetric around the SMA', () => {
    expect(bollinger([5, 5, 5], 3).at(-1)).toEqual({ mid: 5, upper: 5, lower: 5 });
    const b = bollinger([1, 2, 3, 4], 4, 2).at(-1)!;
    expect(b.mid).toBe(2.5);
    expect(b.upper - b.mid).toBeCloseTo(2 * Math.sqrt(1.25), 9);
    expect(b.mid - b.lower).toBeCloseTo(b.upper - b.mid, 9);
    expect(bollinger([1, 2], 3)[1].mid).toBeNaN();
  });

  it('ATR equals the bar range when there are no gaps', () => {
    const bars = Array.from({ length: 30 }, (_, i) => ({ ts: String(i), open: 100, high: 105, low: 95, close: 100 }));
    expect(atr(bars, 14).at(-1)).toBeCloseTo(10, 6);
  });

  it('CPR from the previous session', () => {
    expect(cpr({ high: 110, low: 90, close: 105 })).toMatchObject({ pivot: 101.67, bc: 100, tc: 103.33, r1: 113.33, s1: 93.33 });
  });

  it('Black-Scholes reference prices and implied-vol round trip', () => {
    expect(blackScholes('CE', 100, 100, 1, 0.05, 0.2)).toBeCloseTo(10.4506, 3);
    expect(blackScholes('PE', 100, 100, 1, 0.05, 0.2)).toBeCloseTo(5.5735, 3);
    const p = blackScholes('CE', 24500, 24500, 5 / 365, 0.065, 0.14);
    expect(impliedVol('CE', p, 24500, 24500, 5 / 365)).toBeCloseTo(0.14, 4);
    expect(impliedVol('CE', 0.01, 24500, 20000, 5 / 365)).toBeNull(); // below intrinsic
  });

  it('SuperTrend follows the trend', () => {
    expect(superTrend(trend(60, 24000, 5)).at(-1)!.direction).toBe(1);
    expect(superTrend(trend(60, 24000, -5)).at(-1)!.direction).toBe(-1);
  });

  it('MACD histogram sign and crossover', () => {
    const closes = [...Array(40).fill(0).map((_, i) => 100 - i), ...Array(20).fill(0).map((_, i) => 61 + i * 3)];
    const m = macd(closes);
    expect(m.hist.at(-1)!).toBeGreaterThan(0);
    expect(m.lastCross).toBe('BULLISH');
  });

  it('ADX is strong and +DI leads in a steady up-trend', () => {
    const a = adx(trend(80, 24000, 8), 14);
    expect(a.adx).toBeGreaterThan(25);
    expect(a.plusDi).toBeGreaterThan(a.minusDi);
  });

  it('VWAP, POC and 5-minute aggregation', () => {
    const bars = [bar(0, 100, 0, 100), bar(1, 110, 0, 300)];
    expect(vwap(bars)).toBeCloseTo(107.5, 6);
    expect(vwap([{ ...bars[0], volume: null }])).toBeNull();
    expect(pointOfControl(bars, 10)).toBe(110);
    const five = aggregate(trend(10, 100, 1), 5);
    expect(five).toHaveLength(2);
    expect(five[0]).toMatchObject({ open: trend(1, 100, 1)[0].open, close: 104, volume: 500 });
  });

  it('PCR and OI walls', () => {
    const chain = [
      { strike: 24400, option_type: 'PE' as const, ltp: 50, volume: 200, oi: 9000 },
      { strike: 24500, option_type: 'PE' as const, ltp: 90, volume: 100, oi: 3000 },
      { strike: 24600, option_type: 'CE' as const, ltp: 60, volume: 150, oi: 8000 },
      { strike: 24500, option_type: 'CE' as const, ltp: 100, volume: 50, oi: 2000 },
    ];
    expect(pcr(chain)).toEqual({ oi: 1.2, volume: 1.5 });
    const w = oiWalls(chain, 24520, 50, chain.map(r => ({ ...r, oi: (r.oi ?? 0) / 2 })));
    expect(w.support).toMatchObject({ strike: 24400, freshPct: 100 });
    expect(w.resistance).toMatchObject({ strike: 24600 });
  });

  it('expected move, percentile rank, macro regime', () => {
    const daily = Array.from({ length: 15 }, (_, i) => ({ ts: String(i), open: 100, high: 130, low: 90, close: 120 }));
    expect(expectedMove(24000, 15.87, daily)).toMatchObject({ vixMove: 239.93, ocMove: 20 });
    expect(percentileRank([1, 2, 3, 4], 3.5)).toBe(75);
    expect(macroRegime({ DJI: 1, SPX: 1.2, IXIC: 1.5, DXY: -0.4 }).label).toBe('RISK_ON');
    expect(macroRegime({ DJI: -1.5, SPX: -1.2, DXY: 0.6, BRENT: 3 }).label).toBe('RISK_OFF');
  });
});

describe('prediction validator (agent 5)', () => {
  const limits = { max_lots: 50, muzzle_lots: 5, muzzle_multiplier_threshold: 0.6, square_off_time_ist: '15:15' } as Limits;
  const snap = {
    direction: 'BULLISH', strikeStep: 50, lotSize: 65, blocks: [], score: { baseline: 40 },
    options: { atmStrike: 24500, expiry: '2026-10-13', quotes: { CE24500: 120, PE24500: 95, PE24400: 80, PE24300: 40 } },
    indicators: { vwap: 24480.5 },
  } as unknown as Snapshot;
  const ctx = { cap: 10, limits, ready: true, draft: null, refined: false, tier: 0, dailyLossLeft: null };
  const good: Ticket = {
    direction: 'BULLISH', action: 'BUY_CE', expiry: '2026-10-13', legs: [{ side: 'BUY', option_type: 'CE', strike: 24500 }],
    entry: 120, stop_loss: 84, target: 180, lots: 5, confidence: 70, rationale: 'test', citations: [{ field: 'indicators.vwap', value: 24480.5 }],
  };

  it('passes a well-formed ticket', () => {
    const checks = validateTicket(good, snap, ctx);
    expect(checks.filter(c => !c.ok)).toEqual([]);
  });

  it('uses the weighted majority direction without disabling hard risk gates', () => {
    const bearishEngine = { ...snap, direction: 'BEARISH' as const };
    const consensus = { ...ctx, consensusDirection: 'BULLISH' as const };
    expect(validateTicket(good, bearishEngine, consensus).filter(check => !check.ok)).toEqual([]);
    expect(validateTicket(good, bearishEngine, { ...consensus, consensusDirection: 'BEARISH' }).find(check => check.check === 'Agrees with weighted majority')?.ok).toBe(false);
    expect(validateTicket(good, { ...bearishEngine, blocks: ['stale data'] }, consensus).find(check => check.check === 'Hard gates pass')?.ok).toBe(false);
    expect(validateTicket({ ...good, stop_loss: 130 }, bearishEngine, consensus).some(check => !check.ok)).toBe(true);
  });

  it('rejects invented figures, missing strikes, loose stops and engine disagreement', () => {
    const fail = (t: Partial<Ticket>, s: Partial<Snapshot> = {}) => validateTicket({ ...good, ...t }, { ...snap, ...s } as Snapshot, ctx).filter(c => !c.ok).map(c => c.check);
    expect(fail({ citations: [{ field: 'indicators.vwap', value: 25000 }] })).toContain('Quoted figures exist in the data');
    expect(fail({ legs: [{ side: 'BUY', option_type: 'CE', strike: 24550 }] })).toContain('Strikes exist in the option chain');
    expect(fail({ stop_loss: 30 })).toContain('Stop-loss and target are sane');
    expect(fail({ lots: 11 })).toContain('Lots within caps');
    expect(fail({}, { direction: 'BEARISH' })).toContain('Agrees with the engine');
    expect(fail({}, { blocks: ['Market is closed'] })).toContain('Hard gates pass');
  });

  it('verifies text and true/false citations and context fields, not only numbers', () => {
    const quoted = (citations: Ticket['citations'], c: Record<string, unknown> = ctx) =>
      validateTicket({ ...good, citations }, { ...snap, intradayEntryOpen: true } as Snapshot, c as typeof ctx).find(x => x.check === 'Quoted figures exist in the data')!.ok;
    const withContext = { ...ctx, context: { marketSession: { state: 'OPEN' } } };
    // The 2026-10-13 10:28 ticket was rejected for exactly these three correct citations.
    expect(quoted([{ field: 'direction', value: snap.direction }, { field: 'intradayEntryOpen', value: true }, { field: 'marketSession.state', value: 'OPEN' }], withContext)).toBe(true);
    expect(quoted([{ field: 'context.marketSession.state', value: 'open' }], withContext)).toBe(true);
    expect(quoted([{ field: 'direction', value: snap.direction === 'BEARISH' ? 'BULLISH' : 'BEARISH' }])).toBe(false);
    expect(quoted([{ field: 'intradayEntryOpen', value: false }])).toBe(false);
    expect(quoted([{ field: 'marketSession.state', value: 'OPEN' }])).toBe(false);   // not given any context
    expect(quoted([{ field: 'indicators.vwap', value: '24480.5' }])).toBe(true);
  });

  it('rejects strikes that are not multiples of 100', () => {
    const off = validateTicket({ ...good, legs: [{ side: 'SELL', option_type: 'PE', strike: 24450 }, { side: 'BUY', option_type: 'PE', strike: 24300 }] }, snap, ctx);
    expect(off.find(c => c.check === 'Strikes are multiples of 100')?.ok).toBe(false);
    const on = validateTicket({ ...good, legs: [{ side: 'SELL', option_type: 'PE', strike: 24400 }, { side: 'BUY', option_type: 'PE', strike: 24300 }] }, snap, ctx);
    expect(on.find(c => c.check === 'Strikes are multiples of 100')?.ok).toBe(true);
  });

  it('checks the debit spreads (bull call, bear put) and the daily mandatory trade', () => {
    const quoted = { ...snap, options: { ...snap.options, quotes: { ...snap.options.quotes, CE24600: 60 } } } as unknown as Snapshot;
    const bullCall: Ticket = { ...good, action: 'BULL_CALL_SPREAD', legs: [{ side: 'BUY', option_type: 'CE', strike: 24500 }, { side: 'SELL', option_type: 'CE', strike: 24600 }], entry: 60, stop_loss: 30, target: 120, citations: [] };
    expect(validateTicket(bullCall, quoted, ctx).filter(c => !c.ok)).toEqual([]);
    const bearPut: Ticket = { ...good, direction: 'BEARISH', action: 'BEAR_PUT_SPREAD', legs: [{ side: 'BUY', option_type: 'PE', strike: 24500 }, { side: 'SELL', option_type: 'PE', strike: 24400 }], entry: 15, stop_loss: 8.5, target: 25, citations: [] };
    expect(validateTicket(bearPut, { ...snap, direction: 'BEARISH' } as Snapshot, ctx).filter(c => !c.ok)).toEqual([]);
    const mandatory = { ...ctx, mustTrade: true };
    const noTrade = { ...good, action: 'NO_TRADE', legs: [], entry: 0, stop_loss: 0, target: 0, lots: 0 } as Ticket;
    expect(validateTicket(noTrade, snap, mandatory).find(c => c.check === 'No trade')?.ok).toBe(false);
    expect(validateTicket(noTrade, snap, ctx).find(c => c.check === 'No trade')?.ok).toBe(true);
    const neutral = { ...snap, direction: 'NEUTRAL' } as Snapshot;
    expect(validateTicket(good, neutral, mandatory).find(c => c.check === 'Agrees with the engine')?.ok).toBe(true);
    expect(validateTicket(good, neutral, ctx).find(c => c.check === 'Agrees with the engine')?.ok).toBe(false);
    const condor: Ticket = { ...good, direction: 'NEUTRAL', action: 'IRON_CONDOR' };
    // 2026-11-02: iron condor / iron fly / short strangle / short straddle now count as the mandatory daily trade.
    expect(validateTicket(condor, neutral, mandatory).find(c => c.check === 'Daily trade is an allowed strategy')?.ok).toBe(true);
    const longStrangle: Ticket = { ...condor, action: 'LONG_STRANGLE' };
    expect(validateTicket(longStrangle, neutral, mandatory).find(c => c.check === 'Daily trade is an allowed strategy')?.ok).toBe(false);
  });

  it('checks credit spreads and refiner loosening', () => {
    const spread: Ticket = { ...good, action: 'BULL_PUT_SPREAD', legs: [{ side: 'SELL', option_type: 'PE', strike: 24400 }, { side: 'BUY', option_type: 'PE', strike: 24300 }], entry: -40, stop_loss: -80, target: -16, citations: [] };
    expect(validateTicket(spread, snap, ctx).filter(c => !c.ok)).toEqual([]);
    const loosened = validateTicket({ ...good, stop_loss: 70 }, snap, { ...ctx, draft: good, refined: true }).find(c => c.check === 'Refiner did not loosen risk');
    expect(loosened?.ok).toBe(false);
  });
});

describe('validator: neutral strategies', () => {
  const limits = { max_lots: 50, muzzle_lots: 5, muzzle_multiplier_threshold: 0.6, square_off_time_ist: '15:15' } as Limits;
  const quotes = { CE24500: 120, PE24500: 110, CE24700: 40, PE24300: 35, CE24900: 12, PE24100: 10, CE24800: 22, PE24200: 20 };
  const snap = { direction: 'NEUTRAL', strikeStep: 50, lotSize: 65, blocks: [], score: { baseline: 5 }, options: { atmStrike: 24500, expiry: '2026-10-20', quotes }, indicators: {} } as unknown as Snapshot;
  const ctx = { cap: 10, limits, ready: true, draft: null, refined: false, tier: 0, dailyLossLeft: null };
  const leg = (side: 'BUY' | 'SELL', option_type: 'CE' | 'PE', strike: number) => ({ side, option_type, strike });
  const base = { direction: 'NEUTRAL' as const, expiry: '2026-10-20', lots: 5, confidence: 60, rationale: '', citations: [] };
  const failed = (t: Ticket) => validateTicket(t, snap, ctx).filter(c => !c.ok).map(c => c.check);

  it('accepts sound short straddle, iron condor, iron fly and long strangle tickets', () => {
    // Naked: credit 230, stop at 1.5x (risk 115 = 50% of credit), target keeps 60% of it.
    expect(failed({ ...base, action: 'SHORT_STRADDLE', legs: [leg('SELL', 'CE', 24500), leg('SELL', 'PE', 24500)], entry: -230, stop_loss: -345, target: -150 })).toEqual([]);
    // Iron condor: credit 75 − 22 = 53 (CE24700+PE24300 sold, CE24900+PE24100 bought), wings 200.
    expect(failed({ ...base, action: 'IRON_CONDOR', legs: [leg('SELL', 'CE', 24700), leg('SELL', 'PE', 24300), leg('BUY', 'CE', 24900), leg('BUY', 'PE', 24100)], entry: -53, stop_loss: -106, target: -20 })).toEqual([]);
    expect(failed({ ...base, action: 'IRON_FLY', legs: [leg('SELL', 'CE', 24500), leg('SELL', 'PE', 24500), leg('BUY', 'CE', 24800), leg('BUY', 'PE', 24200)], entry: -188, stop_loss: -290, target: -120 })).toEqual([]);
    expect(failed({ ...base, action: 'LONG_STRANGLE', legs: [leg('BUY', 'CE', 24700), leg('BUY', 'PE', 24300)], entry: 75, stop_loss: 45, target: 120 })).toEqual([]);
  });

  it('rejects a loose naked stop, a wrong shape, a directional engine and a naked positional', () => {
    const straddle: Ticket = { ...base, action: 'SHORT_STRADDLE', legs: [leg('SELL', 'CE', 24500), leg('SELL', 'PE', 24500)], entry: -230, stop_loss: -460, target: -150 };
    expect(failed(straddle)).toContain('Stop-loss and target are sane');   // 2x credit is too loose for naked selling
    expect(failed({ ...straddle, stop_loss: -345, legs: [leg('SELL', 'CE', 24700), leg('SELL', 'PE', 24300)] })).toContain('Legs match the strategy');
    expect(validateTicket({ ...straddle, stop_loss: -345 }, { ...snap, direction: 'BULLISH' } as Snapshot, ctx).find(c => c.check === 'Agrees with the engine')?.ok).toBe(false);
    expect(failed({ ...straddle, stop_loss: -345, trade_type: 'POSITIONAL' })).toContain('Positional rules');
    expect(failed({ ...straddle, stop_loss: -345, direction: 'BULLISH' })).toContain('Action matches direction');
  });

  it('paper margin covers iron condors and naked selling', () => {
    expect(marginEstimate([leg('SELL', 'CE', 24700), leg('SELL', 'PE', 24300), leg('BUY', 'CE', 24900), leg('BUY', 'PE', 24100)], -53, 65)).toBe(10855);    // (200−53)×65×1.1 + 53×65×0.1
    expect(marginEstimate([leg('SELL', 'CE', 24500), leg('SELL', 'PE', 24500)], -230, 65)).toBe(221975);                                         // 24500×65×0.13 + 230×65
  });
});

describe('validator: theta (momentum gates, trend-side selling, expiry day)', () => {
  const limits = { max_lots: 50, muzzle_lots: 5, muzzle_multiplier_threshold: 0.6, square_off_time_ist: '15:15' } as Limits;
  const quotes = { CE24500: 120, PE24500: 110, CE24800: 30, CE25000: 12, PE24200: 28, PE24000: 10, CE24900: 18, PE24100: 16 };
  // Bearish trend day: spot 24480 after a fall from 24700, expected move 200 → half = 100.
  const base = {
    direction: 'BEARISH', strikeStep: 50, lotSize: 65, blocks: [], debitBlocks: ['Exhaustion 126.8% of the expected move is above the 65% cutoff'],
    score: { baseline: -40 }, spot: 24480, dayHigh: 24700, dayLow: 24450, istTime: '13:30', sessionDate: '2026-10-12',
    risk: { expectedMove: { blended: 200 } }, options: { atmStrike: 24500, expiry: '2026-10-13', quotes }, indicators: {},
  } as unknown as Snapshot;
  const ctx = { cap: 10, limits, ready: true, draft: null, refined: false, tier: 0, dailyLossLeft: null };
  const leg = (side: 'BUY' | 'SELL', option_type: 'CE' | 'PE', strike: number) => ({ side, option_type, strike });
  const t = { expiry: '2026-10-13', lots: 5, confidence: 60, rationale: '', citations: [] };
  const failed = (x: Ticket, s: Snapshot = base) => validateTicket(x, s, ctx).filter(c => !c.ok).map(c => c.check);
  const sellCe: Ticket = { ...t, direction: 'BEARISH', action: 'SELL_CE', legs: [leg('SELL', 'CE', 24800)], entry: -30, stop_loss: -45, target: -18 };

  it('momentum gates block option buying but allow a credit trade beyond the move', () => {
    expect(failed(sellCe)).toEqual([]);
    const buyPe: Ticket = { ...t, direction: 'BEARISH', action: 'BUY_PE', legs: [leg('BUY', 'PE', 24500)], entry: 110, stop_loss: 77, target: 170 };
    expect(failed(buyPe)).toContain('Momentum gates (option buying)');
  });

  it('a credit trade too close to the move is rejected while the gates are active', () => {
    const near: Ticket = { ...sellCe, legs: [leg('SELL', 'CE', 24500)], entry: -120, stop_loss: -180, target: -70 };
    expect(failed(near)).toContain('Short strikes beyond the move (momentum gates active)');
  });

  it('SELL_CE needs a bearish engine, an OTM call and intraday', () => {
    expect(failed({ ...sellCe, direction: 'BULLISH' })).toContain('Action matches direction');
    expect(failed({ ...sellCe, legs: [leg('SELL', 'CE', 24450)] })).toContain('Legs match the strategy');
    expect(failed({ ...sellCe, trade_type: 'POSITIONAL' })).toContain('Positional rules');
  });

  it('expiry day: credit only 09:45–14:15 and condor shorts outside the remaining expected move', () => {
    const expiry = { ...base, direction: 'NEUTRAL', debitBlocks: [], sessionDate: '2026-10-13', istTime: '11:00' } as unknown as Snapshot;
    // 270 min left → remaining move 200·√(270/375) ≈ 169.7: shorts must be ≥ 24649.7 (CE) and ≤ 24310.3 (PE).
    const condor: Ticket = { ...t, direction: 'NEUTRAL', action: 'IRON_CONDOR', legs: [leg('SELL', 'CE', 24800), leg('SELL', 'PE', 24200), leg('BUY', 'CE', 25000), leg('BUY', 'PE', 24000)], entry: -36, stop_loss: -72, target: -14 };
    expect(failed(condor, expiry)).toEqual([]);
    expect(failed(condor, { ...expiry, istTime: '14:30' } as Snapshot)).toContain('Expiry-day theta window');
    const tight: Ticket = { ...condor, legs: [leg('SELL', 'CE', 24500), leg('SELL', 'PE', 24450 - 250), leg('BUY', 'CE', 24800), leg('BUY', 'PE', 24000)] };
    expect(failed(tight, expiry)).toContain('Short strikes outside the expected move (expiry day)');
  });
});

describe('validator: intraday credit target must be reachable by the square-off', () => {
  // 12 Oct 2026 14:09: SELL 22700CE @ 10.75 with NIFTY 22376 (ATM IV ≈ 20.3% prices it at 10.75), expiry 13 Oct.
  const limits = { max_lots: 50, muzzle_lots: 5, muzzle_multiplier_threshold: 0.6, square_off_time_ist: '15:15' } as Limits;
  const snap = {
    direction: 'BEARISH', strikeStep: 50, lotSize: 65, blocks: [], debitBlocks: [], score: { baseline: -40 }, spot: 22376, dayHigh: 22651, dayLow: 22300,
    istTime: '14:09', sessionDate: '2026-10-12', vix: 14, risk: { expectedMove: { blended: 200 } },
    options: { atmStrike: 22400, atmIvPct: 20.27, expiry: '2026-10-13', quotes: { CE22700: 10.75 } }, indicators: {},
  } as unknown as Snapshot;
  const ctx = { cap: 10, limits, ready: true, draft: null, refined: false, tier: 0, dailyLossLeft: null };
  const t: Ticket = { direction: 'BEARISH', action: 'SELL_CE', expiry: '2026-10-13', legs: [{ side: 'SELL', option_type: 'CE', strike: 22700 }], entry: -10.75, stop_loss: -16.1, target: -3, lots: 5, confidence: 65, rationale: '', citations: [] };
  const check = (x: Ticket) => validateTicket(x, snap, ctx).find(c => c.check === 'Target reachable before square-off (intraday credit)');

  it('rejects a target that needs overnight decay, accepts a reachable one, skips positional', () => {
    expect(check(t)?.ok).toBe(false);                                   // premium 3 by 15:15: not plausible (best ≈ 4.1)
    expect(check({ ...t, target: -5, stop_loss: -13.5 })?.ok).toBe(true);
    expect(check({ ...t, trade_type: 'POSITIONAL' })).toBeUndefined();
  });
});

import { marginEstimate, trail } from '../src/trading/trades';
import { defaultTrailing } from '../src/trading/trades';

describe('intraday entry cutoff (14:30 IST)', () => {
  const limits = { max_lots: 50, muzzle_lots: 5, muzzle_multiplier_threshold: 0.6, square_off_time_ist: '15:15' } as Limits;
  const snap = { direction: 'BULLISH', strikeStep: 50, lotSize: 65, blocks: [], score: { baseline: 40 }, intradayEntryOpen: false, intradayCutoff: '14:30', istTime: '14:40',
    options: { atmStrike: 24500, expiry: '2026-10-20', quotes: { CE24500: 120, PE24450: 80, PE24300: 40 } }, indicators: {} } as unknown as Snapshot;
  const ctx = { cap: 10, limits, ready: true, draft: null, refined: false, tier: 0, dailyLossLeft: null };
  const spread: Ticket = { direction: 'BULLISH', action: 'BULL_PUT_SPREAD', expiry: '2026-10-20', legs: [{ side: 'SELL', option_type: 'PE', strike: 24450 }, { side: 'BUY', option_type: 'PE', strike: 24300 }], entry: -40, stop_loss: -80, target: -16, lots: 5, confidence: 60, rationale: '', citations: [] };
  const cut = (t: Ticket) => validateTicket(t, snap, ctx).find(c => c.check === 'Intraday entry window');
  it('rejects intraday after the cutoff but allows positional', () => {
    expect(cut(spread)?.ok).toBe(false);
    expect(cut({ ...spread, trade_type: 'POSITIONAL' })).toBeUndefined();
  });
});

describe('default trailing stop (profit protection)', () => {
  it('activates 40% of the way to target and locks in at least 10% of it', () => {
    expect(defaultTrailing(-10.75, -3)).toEqual({ activate_at: -7.65, trail_by: 2.32 });   // credit: SELL 22700CE
    expect(defaultTrailing(120, 180)).toEqual({ activate_at: 144, trail_by: 18 });          // debit: locks 126 once active
    expect(trail({ stop_loss: 84, trail_activate: 144, trail_by: 18, peak_net: 150 }, 150)).toEqual({ peak: 150, stop: 132 });
    expect(defaultTrailing(100, 90)).toBeNull();
  });
});

describe('Phase 5 trade rules', () => {
  it('trailing stop follows the peak once activated and never loosens', () => {
    const t = { stop_loss: 84, trail_activate: 150, trail_by: 20, peak_net: 120 };
    expect(trail(t, 140)).toEqual({ peak: 140, stop: 84 });           // not yet activated
    expect(trail({ ...t, peak_net: 140 }, 165)).toEqual({ peak: 165, stop: 145 });
    expect(trail({ ...t, stop_loss: 145, peak_net: 165 }, 150)).toEqual({ peak: 165, stop: 145 }); // falls back: stop holds
    expect(trail({ ...t, trail_activate: null, trail_by: null }, 300).stop).toBe(84);
  });

  it('paper margin: debit = premium, credit spread ≈ max loss', () => {
    expect(marginEstimate([{ side: 'BUY', strike: 24500 }], 120, 65)).toBe(7800);
    expect(marginEstimate([{ side: 'SELL', strike: 24450 }, { side: 'BUY', strike: 24300 }], -40, 65)).toBe(8125); // (150−40)×65×1.1 + 40×65×0.1
  });
});

describe('validator: trailing stop', () => {
  const limits = { max_lots: 50, muzzle_lots: 5, muzzle_multiplier_threshold: 0.6, square_off_time_ist: '15:15' } as Limits;
  const snap = { direction: 'BULLISH', strikeStep: 50, lotSize: 65, blocks: [], score: { baseline: 40 }, options: { atmStrike: 24500, expiry: '2026-10-13', quotes: { CE24500: 120 } }, indicators: {} } as unknown as Snapshot;
  const base: Ticket = { direction: 'BULLISH', action: 'BUY_CE', expiry: '2026-10-13', legs: [{ side: 'BUY', option_type: 'CE', strike: 24500 }], entry: 120, stop_loss: 84, target: 180, lots: 5, confidence: 60, rationale: '', citations: [] };
  const ctx = { cap: 10, limits, ready: true, draft: null, refined: false, tier: 0, dailyLossLeft: null };
  const check = (trailing: Ticket['trailing']) => validateTicket({ ...base, trailing }, snap, ctx).find(c => c.check === 'Trailing stop is sane');
  it('accepts a sane trailing rule and rejects bad ones', () => {
    expect(check({ activate_at: 150, trail_by: 20 })?.ok).toBe(true);
    expect(check({ activate_at: 110, trail_by: 20 })?.ok).toBe(false);   // activates below entry
    expect(check({ activate_at: 150, trail_by: 90 })?.ok).toBe(false);   // trails wider than the reward
    expect(check(null)).toBeUndefined();
  });
});
