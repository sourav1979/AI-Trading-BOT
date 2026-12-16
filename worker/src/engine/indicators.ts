// Phase 3 indicator maths. Pure functions over plain arrays (no I/O) so they can be unit-tested against
// reference values. Bars are oldest-first.

export interface Bar { ts: string; open: number; high: number; low: number; close: number; volume?: number | null }

export interface ChainRow { strike: number; option_type: 'CE' | 'PE'; ltp: number | null; volume: number | null; oi: number | null }

const round = (v: number, dp = 2) => Math.round(v * 10 ** dp) / 10 ** dp;
export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// Groups 1-minute bars into N-minute bars (bucketed on the candle-start minute).
export function aggregate(bars: Bar[], minutes: number): Bar[] {
  const out: Bar[] = [];
  let cur: Bar | null = null;
  let curKey = '';
  for (const b of bars) {
    const hhmm = b.ts.slice(11, 16);
    const mins = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
    const start = mins - (mins % minutes);
    const key = `${b.ts.slice(0, 10)} ${start}`;
    if (!cur || key !== curKey) {
      if (cur) out.push(cur);
      cur = { ...b, volume: b.volume ?? null };
      curKey = key;
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume = cur.volume == null && b.volume == null ? null : (cur.volume ?? 0) + (b.volume ?? 0);
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  values.forEach((v, i) => out.push(i === 0 ? v : v * k + out[i - 1] * (1 - k)));
  return out;
}

// Wilder's smoothing (RMA), seeded with the simple average of the first `period` values.
function rma(values: number[], period: number): number[] {
  const out: number[] = new Array(values.length).fill(NaN);
  if (values.length < period) return out;
  let s = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = s;
  for (let i = period; i < values.length; i++) { s = (s * (period - 1) + values[i]) / period; out[i] = s; }
  return out;
}

export function trueRanges(bars: Bar[]): number[] {
  return bars.map((b, i) => (i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close))));
}

export function atr(bars: Bar[], period = 14): number[] { return rma(trueRanges(bars), period); }

// SuperTrend (period, multiplier) on HL2 ± multiplier × ATR. direction 1 = up-trend, −1 = down-trend.
export function superTrend(bars: Bar[], period = 10, mult = 3): { value: number; direction: 1 | -1 }[] {
  const a = atr(bars, period);
  const out: { value: number; direction: 1 | -1 }[] = [];
  let upper = NaN, lower = NaN, dir: 1 | -1 = 1;
  bars.forEach((b, i) => {
    if (!Number.isFinite(a[i])) { out.push({ value: NaN, direction: dir }); return; }
    const hl2 = (b.high + b.low) / 2;
    const bu = hl2 + mult * a[i];
    const bl = hl2 - mult * a[i];
    const prevClose = i > 0 ? bars[i - 1].close : b.close;
    upper = !Number.isFinite(upper) || bu < upper || prevClose > upper ? bu : upper;
    lower = !Number.isFinite(lower) || bl > lower || prevClose < lower ? bl : lower;
    if (dir === 1 && b.close < lower) dir = -1;
    else if (dir === -1 && b.close > upper) dir = 1;
    out.push({ value: dir === 1 ? lower : upper, direction: dir });
  });
  return out;
}

export function macd(closes: number[], fast = 12, slow = 26, signal = 9) {
  const f = ema(closes, fast), s = ema(closes, slow);
  const line = closes.map((_, i) => f[i] - s[i]);
  const sig = ema(line, signal);
  const hist = line.map((v, i) => v - sig[i]);
  // Bars since the last sign change of the histogram (= MACD/signal crossover).
  let barsAgo: number | null = null;
  let cross: 'BULLISH' | 'BEARISH' | null = null;
  for (let i = hist.length - 1; i > 0; i--) {
    if (Math.sign(hist[i]) !== Math.sign(hist[i - 1]) && hist[i] !== 0) { barsAgo = hist.length - 1 - i; cross = hist[i] > 0 ? 'BULLISH' : 'BEARISH'; break; }
  }
  return { line, signal: sig, hist, lastCross: cross, crossBarsAgo: barsAgo };
}

export function adx(bars: Bar[], period = 14): { adx: number; plusDi: number; minusDi: number } {
  if (bars.length < period * 2 + 1) return { adx: NaN, plusDi: NaN, minusDi: NaN };
  const plusDm: number[] = [0], minusDm: number[] = [0];
  for (let i = 1; i < bars.length; i++) {
    const up = bars[i].high - bars[i - 1].high, down = bars[i - 1].low - bars[i].low;
    plusDm.push(up > down && up > 0 ? up : 0);
    minusDm.push(down > up && down > 0 ? down : 0);
  }
  const tr = rma(trueRanges(bars), period), p = rma(plusDm, period), m = rma(minusDm, period);
  const dx: number[] = [];
  const pdi: number[] = [], mdi: number[] = [];
  for (let i = 0; i < bars.length; i++) {
    if (!Number.isFinite(tr[i]) || tr[i] === 0) { dx.push(NaN); pdi.push(NaN); mdi.push(NaN); continue; }
    const pd = (100 * p[i]) / tr[i], md = (100 * m[i]) / tr[i];
    pdi.push(pd); mdi.push(md);
    dx.push(pd + md === 0 ? 0 : (100 * Math.abs(pd - md)) / (pd + md));
  }
  const valid = dx.filter(Number.isFinite);
  const a = rma(valid, period);
  return { adx: a[a.length - 1], plusDi: pdi[pdi.length - 1], minusDi: mdi[mdi.length - 1] };
}

// Volume-weighted average price on typical price. Returns null when no bar carries volume.
export function vwap(bars: Bar[]): number | null {
  let pv = 0, v = 0;
  for (const b of bars) { const vol = b.volume ?? 0; pv += ((b.high + b.low + b.close) / 3) * vol; v += vol; }
  return v > 0 ? pv / v : null;
}

// Volume Profile point of control: the price bucket with the most traded volume.
export function pointOfControl(bars: Bar[], bucket = 10): number | null {
  const prof = new Map<number, number>();
  for (const b of bars) {
    const vol = b.volume ?? 0;
    if (!vol) continue;
    const k = Math.round(((b.high + b.low + b.close) / 3) / bucket) * bucket;
    prof.set(k, (prof.get(k) ?? 0) + vol);
  }
  let best: number | null = null, bestV = -1;
  for (const [k, v] of prof) if (v > bestV) { best = k; bestV = v; }
  return best;
}

// Central Pivot Range from the previous session's high, low, close.
export function cpr(prev: { high: number; low: number; close: number }) {
  const pivot = (prev.high + prev.low + prev.close) / 3;
  const bc = (prev.high + prev.low) / 2;
  const tc = 2 * pivot - bc;
  return {
    pivot: round(pivot), tc: round(Math.max(tc, bc)), bc: round(Math.min(tc, bc)),
    r1: round(2 * pivot - prev.low), s1: round(2 * pivot - prev.high),
    widthPct: round((Math.abs(tc - bc) / pivot) * 100, 3),
  };
}

export function pcr(chain: ChainRow[]) {
  const sum = (t: 'CE' | 'PE', f: 'oi' | 'volume') => chain.filter(r => r.option_type === t).reduce((a, r) => a + (r[f] ?? 0), 0);
  const ceOi = sum('CE', 'oi'), peOi = sum('PE', 'oi'), ceVol = sum('CE', 'volume'), peVol = sum('PE', 'volume');
  return { oi: ceOi ? round(peOi / ceOi, 3) : null, volume: ceVol ? round(peVol / ceVol, 3) : null };
}

// OI walls: call wall above spot (resistance), put wall below (support). Each strike's OI is weighted by proximity
// to spot and by fresh writing (OI growth since the session's first snapshot).
export function oiWalls(chain: ChainRow[], spot: number, step: number, opening?: ChainRow[]) {
  const openOi = new Map((opening ?? []).map(r => [`${r.option_type}${r.strike}`, r.oi ?? 0]));
  const pick = (t: 'CE' | 'PE') => {
    let best: { strike: number; oi: number; freshPct: number | null; score: number } | null = null;
    for (const r of chain) {
      if (r.option_type !== t || !r.oi) continue;
      if (t === 'CE' ? r.strike < spot : r.strike > spot) continue;
      const o = openOi.get(`${t}${r.strike}`);
      const freshPct = o ? ((r.oi - o) / o) * 100 : null;
      const proximity = 1 / (1 + Math.abs(r.strike - spot) / (5 * step));
      const score = r.oi * proximity * (1 + clamp((freshPct ?? 0) / 100, -0.5, 1));
      if (!best || score > best.score) best = { strike: r.strike, oi: r.oi, freshPct: freshPct === null ? null : round(freshPct, 1), score };
    }
    return best ? { strike: best.strike, oi: best.oi, freshPct: best.freshPct, distance: round(Math.abs(best.strike - spot), 1) } : null;
  };
  return { resistance: pick('CE'), support: pick('PE') };
}

// Standard normal CDF (Abramowitz–Stegun 7.1.26).
function normCdf(x: number) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

export function blackScholes(type: 'CE' | 'PE', s: number, k: number, tYears: number, r: number, sigma: number) {
  if (tYears <= 0 || sigma <= 0) return Math.max(0, type === 'CE' ? s - k : k - s);
  const d1 = (Math.log(s / k) + (r + (sigma * sigma) / 2) * tYears) / (sigma * Math.sqrt(tYears));
  const d2 = d1 - sigma * Math.sqrt(tYears);
  return type === 'CE' ? s * normCdf(d1) - k * Math.exp(-r * tYears) * normCdf(d2) : k * Math.exp(-r * tYears) * normCdf(-d2) - s * normCdf(-d1);
}

// Implied volatility by bisection; null when the price is below intrinsic or the solve doesn't converge.
export function impliedVol(type: 'CE' | 'PE', price: number, s: number, k: number, tYears: number, r = 0.065): number | null {
  if (!(price > 0) || tYears <= 0) return null;
  let lo = 0.01, hi = 3;
  if (blackScholes(type, s, k, tYears, r, lo) > price || blackScholes(type, s, k, tYears, r, hi) < price) return null;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (blackScholes(type, s, k, tYears, r, mid) > price) hi = mid; else lo = mid;
  }
  return (lo + hi) / 2;
}

// Percentile rank of `value` within `history` (0–100).
export function percentileRank(history: number[], value: number): number | null {
  if (!history.length) return null;
  return round((history.filter(v => v < value).length / history.length) * 100, 1);
}

// Blended expected daily move in points: VIX-implied one-day move averaged with the 15-day mean |open − close|.
export function expectedMove(spot: number, vix: number | null, daily: Bar[]) {
  const vixMove = vix ? (spot * vix) / 100 / Math.sqrt(252) : null;
  const last15 = daily.slice(-15);
  const ocMove = last15.length ? last15.reduce((a, b) => a + Math.abs(b.close - b.open), 0) / last15.length : null;
  const parts = [vixMove, ocMove].filter((x): x is number => x !== null);
  return { vixMove: vixMove && round(vixMove), ocMove: ocMove && round(ocMove), blended: parts.length ? round(parts.reduce((a, b) => a + b, 0) / parts.length) : null };
}

// Global macro regime from overnight/current changes (%): equities up and the dollar / crude down = risk-on for India.
export function macroRegime(chg: Record<string, number | null | undefined>) {
  const eq = ['DJI', 'SPX', 'IXIC', 'DAX', 'N225', 'HSI', 'SSEC'].map(k => chg[k]).filter((v): v is number => typeof v === 'number');
  const avgEq = eq.length ? eq.reduce((a, b) => a + b, 0) / eq.length : 0;
  const dxy = chg.DXY ?? 0, crude = chg.BRENT ?? chg.WTI ?? 0;
  const factor = round(Math.tanh(avgEq / 1.0) * 0.6 - Math.tanh(dxy / 0.5) * 0.2 - Math.tanh(crude / 3) * 0.2, 3);
  return { factor, avgEquityChangePct: round(avgEq, 3), dxyChangePct: dxy, crudeChangePct: crude, label: factor > 0.15 ? 'RISK_ON' : factor < -0.15 ? 'RISK_OFF' : 'NEUTRAL', instruments: eq.length };
}

// Wilder RSI per bar (NaN until `period` changes are available).
export function rsi(closes: number[], period = 14): number[] {
  const out: number[] = new Array(closes.length).fill(NaN);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) gain += d; else loss -= d; }
  gain /= period; loss /= period;
  out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

// Bollinger Bands (SMA ± mult × population standard deviation) per bar; NaN until `period` closes are available.
export function bollinger(closes: number[], period = 20, mult = 2): { mid: number; upper: number; lower: number }[] {
  return closes.map((_, i) => {
    if (i < period - 1) return { mid: NaN, upper: NaN, lower: NaN };
    const w = closes.slice(i - period + 1, i + 1);
    const mid = w.reduce((a, b) => a + b, 0) / period;
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - mid) ** 2, 0) / period);
    return { mid, upper: mid + mult * sd, lower: mid - mult * sd };
  });
}
