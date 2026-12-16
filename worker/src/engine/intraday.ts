// Intraday (0d) feature rows, ported from ai_agent/intraday.py (online prediction cycle, step 2). A row for decision minute t
// uses only 1-minute bars that started before t and the daily data of earlier sessions, never the current daily row.
// Training-only code (labels and the walk-forward dataset) is not ported; it stays on the laptop.
import { diff, div, fin, log, num, rollingRankPct, rollingStats, rsi, shift } from './daily-features';
import { intradayNewsValues, sessionWindow, type Headline } from './news';

export const SESSION_OPEN = 9 * 60 + 15;     // 555
export const SESSION_CLOSE = 15 * 60 + 30;   // 930
export const SESSION_MIN = SESSION_CLOSE - SESSION_OPEN; // 375
export const DECISION_FIRST = 9 * 60 + 30;   // config intraday.first_decision
export const DECISION_LAST = 15 * 60 + 15;   // config intraday.last_decision
export const DECISION_STEP = 15;             // config intraday.step_min
export const MIN_BARS = 15;                  // config intraday.min_bars
const NAN = Number.NaN;

export const INTRADAY_FEATURES = ['tod', 'gap_z', 'ret_open_z', 'ret_15_z', 'ret_30_z', 'ret_60_z', 'range_z', 'pos_range', 'dist_twap_z',
  'rv_intra_ratio', 'sigma20', 'prev_ret_1_z', 'prev_ret_5_z', 'prev_rsi14', 'prev_dist_sma20', 'vix', 'vix_pct252', 'dow',
  'news_n', 'news_sent', 'news_sent_60'] as const;

export interface Bar { m: number; open: number; high: number; low: number; close: number }
export interface DailyCtx {
  prev_close: number; sigma20: number; prev_ret_1_z: number; prev_ret_5_z: number; prev_rsi14: number; prev_dist_sma20: number;
  vix: number; vix_pct252: number;
}
export interface IntradayRow extends Record<string, number> { _t: number; _p: number }

const EMPTY_CTX: DailyCtx = { prev_close: NAN, sigma20: NAN, prev_ret_1_z: NAN, prev_ret_5_z: NAN, prev_rsi14: NAN, prev_dist_sma20: NAN, vix: NAN, vix_pct252: NAN };

// Values known at the close of each daily row (the nifty and vix series are aligned to `dates`, ascending).
export function dailyContext(dates: string[], close: (number | null)[], vix: (number | null)[]): DailyCtx[] {
  const c = close.map(num), v = vix.map(num);
  const r1 = diff(log(c));
  const sigma = rollingStats(r1, 20).std;
  const ret1z = div(r1, sigma);
  const ret5z = div(log(div(c, shift(c, 5))), sigma);
  const rsi14 = rsi(c);
  const distSma20 = rollingStats(c, 20).mean.map((m, i) => (fin(m) ? c[i] / m - 1 : NAN));
  const pct = rollingRankPct(v, 252, 120);
  return dates.map((_, i) => ({ prev_close: c[i], sigma20: sigma[i], prev_ret_1_z: ret1z[i], prev_ret_5_z: ret5z[i], prev_rsi14: rsi14[i],
    prev_dist_sma20: distSma20[i], vix: v[i], vix_pct252: pct[i] }));
}

// For a session date, the daily context of the last row strictly before it (no same-day look-ahead).
export function contextFor(dates: string[], ctx: DailyCtx[], day: string): DailyCtx {
  let j = -1;
  for (let i = 0; i < dates.length; i++) if (dates[i] < day) j = i;
  return j < 0 ? EMPTY_CTX : ctx[j];
}

const dowOf = (day: string) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

// Feature rows for one session at each decision time. `bars` = that day's 1-minute bars sorted by minute; a row needs at
// least minBars bars that started before t and a usable sigma20.
export function sessionRows(day: string, bars: Bar[], ctx: DailyCtx, times: number[], minBars = MIN_BARS,
  newsAt?: (t: number) => Record<string, number>): IntradayRow[] {
  const sigma = ctx.sigma20, prevClose = ctx.prev_close;
  if (!(Number.isFinite(sigma) && sigma > 0 && Number.isFinite(prevClose) && prevClose !== 0)) return [];
  const m = bars.map(b => b.m), c = bars.map(b => b.close);
  const hi: number[] = [], lo: number[] = [], csum: number[] = [];
  let runHi = -Infinity, runLo = Infinity, run = 0;
  bars.forEach(b => { runHi = Math.max(runHi, b.high); runLo = Math.min(runLo, b.low); run += b.close; hi.push(runHi); lo.push(runLo); csum.push(run); });
  const lr = diff(log(c));
  const lr2: number[] = [];
  let acc = 0;
  lr.forEach(x => { acc += fin(x) ? x * x : 0; lr2.push(acc); });
  const o = bars.length ? bars[0].open : NAN;
  const countBelow = (x: number) => m.filter(v => v < x).length;   // searchsorted(m, x, 'left')
  const dow = dowOf(day);
  const rows: IntradayRow[] = [];
  for (const t of times) {
    const k = countBelow(t);
    if (k < minBars) continue;
    const p = c[k - 1];
    const back = (n: number) => {
      const j = countBelow(t - n) - 1;
      return j >= 0 ? Math.log(p / c[j]) / sigma : NAN;
    };
    const varIntra = lr2[k - 1] / Math.max(k - 1, 1);
    const row: Record<string, number> = {
      tod: t - SESSION_OPEN, gap_z: Math.log(o / prevClose) / sigma, ret_open_z: Math.log(p / o) / sigma,
      ret_15_z: back(15), ret_30_z: back(30), ret_60_z: back(60),
      range_z: Math.log(hi[k - 1] / lo[k - 1]) / sigma,
      pos_range: hi[k - 1] > lo[k - 1] ? (p - lo[k - 1]) / (hi[k - 1] - lo[k - 1]) : 0.5,
      dist_twap_z: Math.log(p / (csum[k - 1] / k)) / sigma,
      rv_intra_ratio: Math.sqrt(varIntra * SESSION_MIN) / sigma,
      sigma20: sigma, prev_ret_1_z: ctx.prev_ret_1_z, prev_ret_5_z: ctx.prev_ret_5_z, prev_rsi14: ctx.prev_rsi14,
      prev_dist_sma20: ctx.prev_dist_sma20, vix: ctx.vix, vix_pct252: ctx.vix_pct252, dow,
      ...(newsAt ? newsAt(t) : { news_n: NAN, news_sent: NAN, news_sent_60: NAN }),
    };
    rows.push({ ...(row as Record<string, number>), _t: t, _p: p } as IntradayRow);
  }
  return rows;
}

// Replaces infinities with NaN, as the Python feature frames do.
export const cleanRow = (r: Record<string, number>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, fin(v) ? v : NAN]));

// Feature row for the running session at minute t (IST minute of day), or the reason it is unavailable.
export function liveRow(p: {
  day: string; t: number; bars: Bar[]; dates: string[]; close: (number | null)[]; vix: (number | null)[]; news?: Headline[] | null;
  newsHistoryStart?: number | null; sessionDates: string[];
}): { X: Record<string, number>; p: number; t: number; minutes_left: number; sigma20: number } | { unavailable: string } {
  const first = DECISION_FIRST, last = DECISION_LAST;
  if (!(p.t >= first && p.t <= last + 5)) return { unavailable: `today's (0d) forecast runs 09:30–15:15 IST during the session` };
  if (!p.bars.length) return { unavailable: 'no 1-minute bars for today\'s session yet' };
  const ctx = contextFor(p.dates, dailyContext(p.dates, p.close, p.vix), p.day);
  const prev = p.sessionDates.filter(d => d < p.day);
  const prevDay = prev.length ? prev[prev.length - 1] : null;
  const win = p.news ? sessionWindow(p.news, p.day, prevDay, p.newsHistoryStart ?? null) : null;
  const rows = sessionRows(p.day, p.bars, ctx, [p.t], MIN_BARS, t => intradayNewsValues(win, p.day, t));
  if (!rows.length) return { unavailable: `not enough data for today's session yet (need ${MIN_BARS} 1-minute bars and 20 days of daily history)` };
  const r = rows[0];
  return { X: cleanRow(r), p: r._p, t: p.t, minutes_left: SESSION_CLOSE - p.t, sigma20: r.sigma20 };
}

