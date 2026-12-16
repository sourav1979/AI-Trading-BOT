// The option-chain features, ported from ai_agent/data_store.py (the sync that builds chain_daily) for the online cycle
// (orchestration step 3). Black-Scholes price with risk-free rate 6.5%, implied volatility by root finding on [0.001, 3], and
// the at-the-money IV taken as the mean of the call and put IV at the strike nearest spot. The normal CDF is computed to
// double precision (series near zero, continued fraction in the tails) so the feature matches scipy's to about 1e-12.
import { roundPy } from './combine';

export const RISK_FREE = 0.065;

// erf(x) by its Maclaurin series, for |x| < 2 (the alternating terms stay below ~55, so no cancellation problem).
function erfSeries(x: number): number {
  let sum = 0, term = x, n = 0;
  while (Math.abs(term) > 1e-17 * Math.max(1, Math.abs(sum)) && n < 200) {
    sum += term / (2 * n + 1);
    n++;
    term = (-term * x * x) / n;
  }
  return (2 / Math.sqrt(Math.PI)) * sum;
}

// erfc(z) for z >= 2 by the continued fraction, evaluated backwards with a fixed depth.
function erfcTail(z: number): number {
  let f = z;
  for (let k = 200; k >= 1; k--) f = z + (k / 2) / f;
  return Math.exp(-z * z) / Math.sqrt(Math.PI) / f;
}

// Standard normal CDF, Φ(x).
export function normCdf(x: number): number {
  if (Number.isNaN(x)) return NaN;
  if (x === Infinity) return 1;
  if (x === -Infinity) return 0;
  const z = x / Math.SQRT2;
  if (Math.abs(x) < 2 * Math.SQRT2) return 0.5 * (1 + erfSeries(z));
  return z > 0 ? 1 - 0.5 * erfcTail(z) : 0.5 * erfcTail(-z);
}

// Black-Scholes price of a call or put (the same formula as data_store._bs_price).
export function bsPrice(s: number, k: number, t: number, vol: number, call: boolean): number {
  const sq = vol * Math.sqrt(t);
  const d1 = (Math.log(s / k) + (RISK_FREE + 0.5 * vol * vol) * t) / sq;
  const d2 = d1 - sq;
  if (call) return s * normCdf(d1) - k * Math.exp(-RISK_FREE * t) * normCdf(d2);
  return k * Math.exp(-RISK_FREE * t) * normCdf(-d2) - s * normCdf(-d1);
}

// Implied volatility by bisection to full precision on [0.001, 3] (the root brentq finds in data_store.implied_vol).
export function impliedVol(price: number, s: number, k: number, t: number, call: boolean): number | null {
  if (!(price > 0 && s > 0 && t > 0)) return null;
  const intrinsic = call ? Math.max(0, s - k * Math.exp(-RISK_FREE * t)) : Math.max(0, k * Math.exp(-RISK_FREE * t) - s);
  if (price <= intrinsic + 1e-6) return null;
  let lo = 0.001, hi = 3.0;
  let flo = bsPrice(s, k, t, lo, call) - price;
  const fhi = bsPrice(s, k, t, hi, call) - price;
  if (flo * fhi > 0) return null;
  for (let i = 0; i < 200; i++) {
    const mid = 0.5 * (lo + hi);
    const fm = bsPrice(s, k, t, mid, call) - price;
    if (fm === 0 || hi - lo < 1e-15) return mid;
    if (flo * fm < 0) hi = mid;
    else { lo = mid; flo = fm; }
  }
  return 0.5 * (lo + hi);
}

export interface ChainLeg { strike: number; option_type: string; settle: number | null; close: number | null }
export interface NearRow { trade_date: string; expiry: string; underlying_price: number | null; ce_oi: number | null; pe_oi: number | null;
  ce_chg_oi: number | null; pe_chg_oi: number | null; ce_vol: number | null; pe_vol: number | null }
export interface AllRow { trade_date: string; ce_oi_all: number | null; pe_oi_all: number | null }

// At-the-money IV in percent (3 dp), or null when the inputs are incomplete or the expiry is today (data_store.atm_iv).
export function atmIv(rows: ChainLeg[], spot: number | null, tradeDate: string, expiry: string | null): number | null {
  if (!rows.length || !spot || !expiry) return null;
  const t = (Date.parse(`${expiry}T00:00:00Z`) - Date.parse(`${tradeDate}T00:00:00Z`)) / 86_400_000 / 365;
  if (t < 1 / 365) return null;
  const strikes = [...new Set(rows.map(r => r.strike))];
  const strike = strikes.reduce((best, k) => (Math.abs(k - spot) < Math.abs(best - spot) ? k : best), strikes[0]);
  const ivs: number[] = [];
  for (const r of rows) {
    if (r.strike !== strike) continue;
    const price = r.settle || r.close;
    const iv = price ? impliedVol(Number(price), spot, strike, t, r.option_type === 'CE') : null;
    if (iv) ivs.push(iv);
  }
  if (!ivs.length) return null;
  return roundPy((ivs.reduce((a, b) => a + b, 0) / ivs.length) * 100, 3);
}

// The chain rows per session, as the laptop's chain_daily table holds them (near-expiry aggregates plus the ATM IV).
// `near` rows without both open-interest totals are skipped, as the sync does. spot = underlying price, else the daily close.
export function chainRows(near: NearRow[], all: AllRow[], atm: (ChainLeg & { trade_date: string })[], dailyClose: Record<string, number>) {
  const allBy = new Map(all.map(a => [a.trade_date, a] as const));
  const atmBy = new Map<string, ChainLeg[]>();
  for (const r of atm) { const l = atmBy.get(r.trade_date) ?? []; l.push(r); atmBy.set(r.trade_date, l); }
  const rows: Record<string, any>[] = [];
  for (const r of near) {
    const ce = r.ce_oi, pe = r.pe_oi;
    if (!ce || !pe || ce <= 0 || pe <= 0) continue;
    const spot = r.underlying_price || dailyClose[r.trade_date] || null;
    const a = allBy.get(r.trade_date);
    rows.push({ trade_date: r.trade_date, expiry: r.expiry, underlying_price: spot, ce_oi: ce, pe_oi: pe, ce_chg_oi: r.ce_chg_oi, pe_chg_oi: r.pe_chg_oi,
      ce_vol: r.ce_vol, pe_vol: r.pe_vol, ce_oi_all: a?.ce_oi_all ?? null, pe_oi_all: a?.pe_oi_all ?? null,
      atm_iv: atmIv(atmBy.get(r.trade_date) ?? [], spot, r.trade_date, r.expiry) });
  }
  return rows;
}
