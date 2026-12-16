// Market intelligence beyond the index: NIFTY heavyweight breadth, option-OI velocity and the IV strategy selector.
// Pure functions — the loaders live in signals.ts. Everything here is part of the engine snapshot, so every AI model,
// agent and the local engine read the same numbers. Only the constituent divergence gate can block a trade (debit only).
import type { ChainRow } from './indicators';

// Approximate NIFTY 50 weights (% of the index). Refresh from NSE's index factsheet when they drift.
export const HEAVYWEIGHTS = [
  { symbol: 'HDFCBANK', name: 'HDFC Bank', weight: 12 },
  { symbol: 'RELIANCE', name: 'Reliance Industries', weight: 9.5 },
  { symbol: 'ICICIBANK', name: 'ICICI Bank', weight: 7.5 },
  { symbol: 'INFY', name: 'Infosys', weight: 5.5 },
  { symbol: 'TCS', name: 'TCS', weight: 4 },
] as const;
export const LEADERS = ['HDFCBANK', 'RELIANCE'] as const;
export const BREADTH_MIN_COVERAGE = 3;     // heavyweights with a price today before breadth is trusted
export const BREADTH_THRESHOLD = 0.25;     // |weighted score| at which the heavyweights count as one-sided
export const OI_BAND_STRIKES = 5;          // strikes each side of ATM used for OI velocity
export const OI_MOVE_PCT = 0.5;            // a side must change by at least this % of its open interest to count

export type Divergence = 'BULLISH' | 'BEARISH' | null;

export interface Breadth {
  coverage: number;                         // heavyweights priced
  score: number | null;                     // −1 … +1: weight-averaged direction (+1 = every covered weight is up)
  moves: Record<string, number | null>;     // % change per heavyweight (vs previous close, or the session open)
  divergence: Divergence;                   // the heavyweights point against a directional read
  reason: string;
}

// Weighted direction of the heavyweights. A flat stock (|move| < 0.05 %) counts as neither up nor down.
export function breadth(moves: Record<string, number | null>): Breadth {
  const covered = HEAVYWEIGHTS.filter(h => typeof moves[h.symbol] === 'number');
  const totalW = covered.reduce((a, h) => a + h.weight, 0);
  const score = covered.length && totalW > 0
    ? Math.round((covered.reduce((a, h) => a + h.weight * Math.sign(Math.abs(moves[h.symbol]!) < 0.05 ? 0 : moves[h.symbol]!), 0) / totalW) * 100) / 100
    : null;
  const leadersUp = LEADERS.every(s => (moves[s] ?? 0) > 0.05), leadersDown = LEADERS.every(s => (moves[s] ?? 0) < -0.05);
  const bullish = score !== null && score >= BREADTH_THRESHOLD || leadersUp;
  const bearish = score !== null && score <= -BREADTH_THRESHOLD || leadersDown;
  const divergence: Divergence = covered.length < BREADTH_MIN_COVERAGE || bullish === bearish ? null : bullish ? 'BULLISH' : 'BEARISH';
  const reason = covered.length < BREADTH_MIN_COVERAGE ? `only ${covered.length} heavyweights priced`
    : `weighted score ${score}; HDFC Bank and Reliance ${leadersUp ? 'both up' : leadersDown ? 'both down' : 'mixed'}`;
  return { coverage: covered.length, score, moves, divergence, reason };
}

// Direction gate for a trade: a directional BUY_CE needs the heavyweights not to point down, and BUY_PE the reverse.
export function divergenceBlock(sign: number, b: Breadth): string | null {
  if (sign > 0 && b.divergence === 'BEARISH') return `Constituent divergence: heavyweights are pointing down (${b.reason}) against a bullish call buy`;
  if (sign < 0 && b.divergence === 'BULLISH') return `Constituent divergence: heavyweights are pointing up (${b.reason}) against a bearish put buy`;
  return null;
}

export interface OiVelocity {
  lookbackMin: number;
  strikes: number;                          // strikes present in both snapshots
  ceChg: number; peChg: number;             // open-interest change over the band (contracts)
  ceChgPct: number | null; peChgPct: number | null;
  pattern: 'BULLISH_SHORT_SQUEEZE' | 'BEARISH_CALL_WRITING' | 'MIXED' | null;
}

// Rate of change of OI around the money between two chain snapshots. Calls unwinding while puts are written is the
// short-squeeze setup; calls being written while puts unwind is the mirror-image bearish setup.
export function oiVelocity(now: ChainRow[], then: ChainRow[], atm: number, step: number, lookbackMin: number): OiVelocity | null {
  const key = (r: ChainRow) => `${r.option_type}${r.strike}`;
  const prev = new Map(then.map(r => [key(r), r.oi]));
  let ceChg = 0, peChg = 0, cePrev = 0, pePrev = 0;
  const strikes = new Set<number>();
  for (const r of now) {
    if (Math.abs(r.strike - atm) > OI_BAND_STRIKES * step || typeof r.oi !== 'number') continue;
    const p = prev.get(key(r));
    if (typeof p !== 'number') continue;
    strikes.add(r.strike);
    if (r.option_type === 'CE') { ceChg += r.oi - p; cePrev += p; } else { peChg += r.oi - p; pePrev += p; }
  }
  if (!strikes.size || cePrev <= 0 || pePrev <= 0) return null;
  // Percent of each side's open interest at the earlier snapshot.
  const ceChgPct = Math.round((ceChg / cePrev) * 10000) / 100;
  const peChgPct = Math.round((peChg / pePrev) * 10000) / 100;
  const ceDown = ceChgPct <= -OI_MOVE_PCT, ceUp = ceChgPct >= OI_MOVE_PCT, peDown = peChgPct <= -OI_MOVE_PCT, peUp = peChgPct >= OI_MOVE_PCT;
  const pattern = ceDown && peUp ? 'BULLISH_SHORT_SQUEEZE' : ceUp && peDown ? 'BEARISH_CALL_WRITING' : (ceDown || ceUp || peDown || peUp) ? 'MIXED' : null;
  return { lookbackMin, strikes: strikes.size, ceChg, peChg, ceChgPct, peChgPct, pattern };
}

export type IvRegime = 'HIGH' | 'MID' | 'LOW';
export interface Strategy { regime: IvRegime | null; allowed: 'CREDIT_SPREADS' | 'DEBIT_BUYS' | null; rule: string }

// Strategy selector on the India VIX percentile (252 sessions). Above 70 the premium is rich: credit spreads only.
// Below 35 the premium is cheap: debit buys. In between the existing debit-buy rules apply unchanged.
export function strategyFor(ivPercentile: number | null): Strategy {
  if (ivPercentile === null) return { regime: null, allowed: null, rule: 'IV percentile unavailable — strategy not selected' };
  if (ivPercentile > 70) return { regime: 'HIGH', allowed: 'CREDIT_SPREADS', rule: `IV percentile ${Math.round(ivPercentile)} > 70: credit spreads only` };
  if (ivPercentile < 35) return { regime: 'LOW', allowed: 'DEBIT_BUYS', rule: `IV percentile ${Math.round(ivPercentile)} < 35: debit buys (cheap premium)` };
  return { regime: 'MID', allowed: 'DEBIT_BUYS', rule: `IV percentile ${Math.round(ivPercentile)} in 35–70: debit buys under the existing gates` };
}

export interface MarketIntel {
  breadth: Breadth;
  oiVelocity: { fiveMin: OiVelocity | null; fifteenMin: OiVelocity | null };
  strategy: Strategy;
}
