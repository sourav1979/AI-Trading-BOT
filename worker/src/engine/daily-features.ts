// Daily technical and option-chain features, ported from ai_agent/features.py build_features (online prediction cycle,
// step 2 — docs/ONLINE_PREDICTION_MIGRATION.md). Same definitions and pandas semantics: NaN for missing values, rolling
// windows need min_periods valid values, ewm(adjust=False) starts at the first valid value, sample std (ddof 1), and
// rolling rank(pct=True) with average ties. Infinite values become NaN, as in the Python version.
// Not ported yet: regime features (a laptop model), news sentiment, and the intraday rows.

export type Series = number[]; // NaN = missing
export interface DailyInput {
  dates: string[];                                   // ISO 'YYYY-MM-DD', ascending, the NIFTY sessions
  nifty: { open: (number | null)[]; high: (number | null)[]; low: (number | null)[]; close: (number | null)[] };
  vix: (number | null)[];                            // INDIAVIX close, aligned to `dates`
  chain?: { dates: string[]; ce_oi: (number | null)[]; pe_oi: (number | null)[]; ce_chg_oi: (number | null)[]; pe_chg_oi: (number | null)[];
    ce_vol: (number | null)[]; pe_vol: (number | null)[]; ce_oi_all: (number | null)[]; pe_oi_all: (number | null)[]; atm_iv: (number | null)[] };
}
export interface DailyFeatures { dates: string[]; features: Record<string, Series> }

const NAN = Number.NaN;
export const num = (v: number | null | undefined): number => (v === null || v === undefined || !Number.isFinite(v) ? NAN : v);
export const fin = (v: number) => Number.isFinite(v);

export function shift(x: Series, k: number): Series {
  return x.map((_, i) => (i - k >= 0 ? x[i - k] : NAN));
}

export function zip(a: Series, b: Series, f: (p: number, q: number) => number): Series {
  return a.map((v, i) => (fin(v) && fin(b[i]) ? f(v, b[i]) : NAN));
}

export const div = (a: Series, b: Series) => zip(a, b, (p, q) => (q === 0 ? NAN : p / q));   // pandas: x / 0 → inf, then replaced by NaN

// Rolling window of n with at least `minPeriods` valid values (pandas default min_periods = n).
export function rollingStats(x: Series, n: number, minPeriods = n): { mean: Series; std: Series } {
  const mean: Series = new Array(x.length).fill(NAN);
  const std: Series = new Array(x.length).fill(NAN);
  for (let i = 0; i < x.length; i++) {
    const w = x.slice(Math.max(0, i - n + 1), i + 1).filter(fin);
    if (w.length < minPeriods || w.length === 0) continue;
    const m = w.reduce((a, b) => a + b, 0) / w.length;
    mean[i] = m;
    if (w.length > 1) std[i] = Math.sqrt(w.reduce((a, b) => a + (b - m) * (b - m), 0) / (w.length - 1));
  }
  return { mean, std };
}

// pandas ewm(alpha, adjust=False): starts at the first valid value; a missing value keeps the last average.
export function ewm(x: Series, alpha: number): Series {
  const out: Series = new Array(x.length).fill(NAN);
  let y = NAN;
  for (let i = 0; i < x.length; i++) {
    if (!fin(x[i])) { out[i] = y; continue; }
    y = fin(y) ? (1 - alpha) * y + alpha * x[i] : x[i];
    out[i] = y;
  }
  return out;
}
export const spanAlpha = (span: number) => 2 / (span + 1);

// pandas rolling(n, min_periods).rank(pct=True): average-tie rank of the last value within the window, as a fraction.
export function rollingRankPct(x: Series, n: number, minPeriods: number): Series {
  return x.map((last, i) => {
    if (!fin(last)) return NAN;
    const w = x.slice(Math.max(0, i - n + 1), i + 1).filter(fin);
    if (w.length < minPeriods) return NAN;
    const less = w.filter(v => v < last).length;
    const equal = w.filter(v => v === last).length;
    return (less + (equal + 1) / 2) / w.length;
  });
}

export const log = (x: Series) => x.map(v => (fin(v) && v > 0 ? Math.log(v) : NAN));
export const diff = (x: Series) => zip(x, shift(x, 1), (p, q) => p - q);

export function rsi(close: Series, n = 14): Series {
  const d = diff(close);
  const up = ewm(d.map(v => (fin(v) ? Math.max(0, v) : NAN)), 1 / n);
  const dn = ewm(d.map(v => (fin(v) ? -Math.min(0, v) : NAN)), 1 / n);
  const ratio = div(up, dn);
  return ratio.map(r => (fin(r) ? 100 - 100 / (1 + r) : NAN));
}

// Day of week as pandas dayofweek: Monday = 0 … Sunday = 6.
const dow = (iso: string) => (new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7;

export function buildDailyFeatures(inp: DailyInput): DailyFeatures {
  const n = inp.dates.length;
  const o = inp.nifty.open.map(num), h = inp.nifty.high.map(num), l = inp.nifty.low.map(num), c = inp.nifty.close.map(num);
  const f: Record<string, Series> = {};
  const r1 = diff(log(c));

  for (const k of [1, 2, 3, 5, 10, 20]) f[`ret_${k}`] = zip(log(c), log(shift(c, k)), (p, q) => p - q);
  const rv = { 5: rollingStats(r1, 5).std, 10: rollingStats(r1, 10).std, 20: rollingStats(r1, 20).std };
  f.rv_5 = rv[5]; f.rv_10 = rv[10]; f.rv_20 = rv[20];
  f.rv_ratio = div(rv[5], rv[20]);

  // True range: the largest of the three ranges, ignoring missing ones (pandas max skipna).
  const pc = shift(c, 1);
  const tr: Series = Array.from({ length: n }, (_, i) => {
    const vals = [h[i] - l[i], Math.abs(h[i] - pc[i]), Math.abs(l[i] - pc[i])].filter(fin);
    return vals.length ? Math.max(...vals) : NAN;
  });
  const atr = rollingStats(tr, 14).mean;
  f.atr14_pct = div(atr, c);
  f.rsi14 = rsi(c);

  const ema12 = ewm(c, spanAlpha(12)), ema26 = ewm(c, spanAlpha(26));
  const macd = zip(ema12, ema26, (p, q) => p - q);
  const signal = ewm(macd, spanAlpha(9));
  f.macd_hist_pct = div(zip(macd, signal, (p, q) => p - q), c);

  for (const k of [20, 50, 200]) f[`dist_sma${k}`] = zip(div(c, rollingStats(c, k).mean), c.map(() => 1), (p, q) => p - q);
  f.range_pct = div(zip(h, l, (p, q) => p - q), c);
  f.gap_pct = zip(div(o, pc), c.map(() => 1), (p, q) => p - q);
  f.close_loc = div(zip(c, l, (p, q) => p - q), zip(h, l, (p, q) => p - q));
  f.dow = inp.dates.map(dow);

  const v = inp.vix.map(num);
  f.vix = v;
  f.vix_chg1 = log(div(v, shift(v, 1)));
  f.vix_chg5 = log(div(v, shift(v, 5)));
  f.vix_pct252 = rollingRankPct(v, 252, 120);
  f.vix_minus_rv20 = zip(v.map(x => x / 100 / Math.sqrt(252)), rv[20], (p, q) => p - q);

  // Option chain, aligned to the NIFTY sessions by date (a missing date is NaN, as reindex gives).
  const chainFeatures = ['pcr_oi_near', 'pcr_oi_all', 'pcr_vol_near', 'chg_oi_skew', 'atm_iv', 'iv_minus_vix'];
  if (inp.chain && inp.chain.dates.length) {
    const ix = new Map(inp.chain.dates.map((d, i) => [d, i] as const));
    const col = (key: keyof Omit<NonNullable<DailyInput['chain']>, 'dates'>) => inp.dates.map(d => {
      const i = ix.get(d);
      return i === undefined ? NAN : num(inp.chain![key][i]);
    });
    const ceOi = col('ce_oi'), peOi = col('pe_oi'), ceOiAll = col('ce_oi_all'), peOiAll = col('pe_oi_all');
    const ceVol = col('ce_vol'), peVol = col('pe_vol'), ceChg = col('ce_chg_oi'), peChg = col('pe_chg_oi'), iv = col('atm_iv');
    f.pcr_oi_near = div(peOi, ceOi);
    f.pcr_oi_all = div(peOiAll, ceOiAll);
    f.pcr_vol_near = div(peVol, ceVol);
    const denom = zip(peChg.map(Math.abs), ceChg.map(Math.abs), (p, q) => p + q);
    f.chg_oi_skew = div(zip(peChg, ceChg, (p, q) => p - q), denom);
    f.atm_iv = iv;
    f.iv_minus_vix = zip(iv, v, (p, q) => p - q);
  } else {
    for (const k of chainFeatures) f[k] = new Array(n).fill(NAN);
  }

  for (const k of Object.keys(f)) f[k] = f[k].map(x => (fin(x) ? x : NAN));
  return { dates: inp.dates, features: f };
}
