// NIFTY multi-timeframe candles + indicators for the Live Analysis chart, the AI prompts and the local prediction
// engine. Built from the broker feed already in D1: 1-minute candles (atb-live, Angel One, official candles after the
// close) for 5m–1h, and daily candles (plus today's bar from the 1-minute feed while it isn't in the daily table yet)
// for 1D and longer. Read-only; indicators are computed over a warm-up window and then trimmed to the display window.
import type { Env } from '../env';
import { aggregate, bollinger, ema, macd, rsi, superTrend, type Bar } from './indicators';
import { istDateStr } from './signals';
import { freshTick, tickAgeSec, type LiveTick } from '../lib/live-tick';

export type Timeframe = '5m' | '15m' | '30m' | '1h' | '1D' | '1W' | '1M' | '3M' | '6M' | '1Y' | '5Y';

interface TfSpec { label: string; interval: string; minutes?: number; sessions?: number; bucket?: 'D' | 'W' | 'M'; days?: number }
// Intraday views: N-minute candles over the last `sessions` trading days. Longer views: daily / weekly / monthly
// candles over `days` calendar days (no limit = all stored history, five years from the backfill).
export const TIMEFRAMES: Record<Timeframe, TfSpec> = {
  '5m': { label: '5 min', interval: '5-minute candles, last 5 sessions', minutes: 5, sessions: 5 },
  '15m': { label: '15 min', interval: '15-minute candles, last 10 sessions', minutes: 15, sessions: 10 },
  '30m': { label: '30 min', interval: '30-minute candles, last 20 sessions', minutes: 30, sessions: 20 },
  '1h': { label: '1 hour', interval: '1-hour candles, last 30 sessions', minutes: 60, sessions: 30 },
  '1D': { label: '1 day', interval: 'daily candles, last 2 years', bucket: 'D', days: 730 },
  '1W': { label: '1 week', interval: 'weekly candles, last 3 years', bucket: 'W', days: 1095 },
  '1M': { label: '1 month', interval: 'monthly candles, all history', bucket: 'M' },
  '3M': { label: '3 months', interval: 'daily candles, last 3 months', bucket: 'D', days: 92 },
  '6M': { label: '6 months', interval: 'daily candles, last 6 months', bucket: 'D', days: 183 },
  '1Y': { label: '1 year', interval: 'daily candles, last 1 year', bucket: 'D', days: 365 },
  '5Y': { label: '5 years', interval: 'weekly candles, last 5 years', bucket: 'W', days: 1827 },
};
export const isTimeframe = (s: string): s is Timeframe => s in TIMEFRAMES;

const WARMUP_SESSIONS = 8;   // enough 1-hour bars for EMA50 / MACD before the display window starts
const MAX_SESSIONS = Math.max(...Object.values(TIMEFRAMES).map(t => t.sessions ?? 0));

type Num = number | null;
const fin = (v: number, dp = 2): Num => (Number.isFinite(v) ? Math.round(v * 10 ** dp) / 10 ** dp : null);

// Chart time: the IST wall clock encoded as UTC seconds, so the chart's axis reads in IST without timezone handling.
export const toTime = (ts: string) => Math.floor(Date.parse(ts.length === 10 ? `${ts}T00:00:00Z` : `${ts.slice(0, 19)}Z`) / 1000);

interface Base { intraday: Bar[]; daily: Bar[]; sessionDate: string | null; tick: LiveTick | null }

// 1-minute NIFTY bars for the last `sessions` trading days (+ warm-up), optionally with near-month futures volume
// (the index itself has none) for VWAP and the volume histogram.
async function loadIntraday(env: Env, sessions: number, withVolume: boolean): Promise<Bar[]> {
  const DB = env.DB;
  const start = await DB.prepare("SELECT date FROM hist_candles_daily WHERE symbol = 'NIFTY' AND date < ? ORDER BY date DESC LIMIT 1 OFFSET ?")
    .bind(istDateStr(), sessions + WARMUP_SESSIONS - 2).first<{ date: string }>();
  const since = start?.date ?? '0000';
  const [n, f] = await Promise.all([
    DB.prepare("SELECT ts, open, high, low, close FROM hist_candles_1m WHERE symbol = 'NIFTY' AND ts >= ? ORDER BY ts").bind(since).all<Bar>(),
    withVolume ? DB.prepare("SELECT ts, volume FROM hist_candles_1m WHERE symbol = 'NIFTY_FUT1' AND ts >= ? ORDER BY ts").bind(since).all<{ ts: string; volume: number | null }>() : null,
  ]);
  const vol = new Map((f?.results ?? []).map(r => [r.ts, r.volume]));
  return n.results.map(b => ({ ...b, volume: vol.get(b.ts) ?? null }));
}

async function loadDaily(env: Env): Promise<Bar[]> {
  return (await env.DB.prepare("SELECT date AS ts, open, high, low, close, volume FROM hist_candles_daily WHERE symbol = 'NIFTY' ORDER BY date").all<Bar>()).results;
}

// Daily bars plus the running session's bar from the 1-minute feed when the daily table doesn't have that day yet.
// The live tick's day open/high/low (from the exchange quote) refine it while the session runs.
function withTodayBar(daily: Bar[], intraday: Bar[], tick: LiveTick | null): Bar[] {
  const last = intraday.at(-1);
  if (!last) return daily;
  const day = last.ts.slice(0, 10);
  if (daily.length && daily.at(-1)!.ts >= day) return daily;
  const bars = intraday.filter(b => b.ts.startsWith(day));
  const bar: Bar = { ts: day, open: bars[0].open, high: Math.max(...bars.map(b => b.high)), low: Math.min(...bars.map(b => b.low)), close: last.close, volume: null };
  if (tick?.day && tick.minute?.ts.startsWith(day)) {
    bar.open = tick.day.open ?? bar.open;
    bar.high = Math.max(bar.high, tick.day.high ?? bar.high);
    bar.low = Math.min(bar.low, tick.day.low ?? bar.low);
    bar.close = tick.ltp;
  }
  return [...daily, bar];
}

// Appends the forming 1-minute candle (from the live tick) after the last closed one, so every view and every
// consumer sees the current price instead of the previous minute's close.
function withFormingMinute(intraday: Bar[], tick: LiveTick | null): Bar[] {
  const m = tick?.minute;
  if (!m) return intraday;
  const last = intraday.at(-1);
  if (last && m.ts <= last.ts) return intraday;
  if (!m.ts.startsWith(istDateStr())) return intraday;
  return [...intraday, { ts: m.ts, open: m.open, high: m.high, low: m.low, close: tick!.ltp, volume: null }];
}

// Weekly (Monday-keyed) or monthly (1st-keyed) candles from daily bars.
function bucketDaily(daily: Bar[], bucket: 'W' | 'M'): Bar[] {
  const key = (d: string) => {
    if (bucket === 'M') return `${d.slice(0, 7)}-01`;
    const t = Date.parse(`${d}T00:00:00Z`);
    const dow = (new Date(t).getUTCDay() + 6) % 7;
    return new Date(t - dow * 86400_000).toISOString().slice(0, 10);
  };
  const out: Bar[] = [];
  for (const b of daily) {
    const k = key(b.ts);
    const cur = out.at(-1);
    if (!cur || cur.ts !== k) out.push({ ...b, ts: k });
    else {
      cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close;
      cur.volume = cur.volume == null && b.volume == null ? null : (cur.volume ?? 0) + (b.volume ?? 0);
    }
  }
  return out;
}

// Candles for one timeframe over its warm-up + display span, and where the display window starts.
function seriesFor(tf: Timeframe, base: Base): { bars: Bar[]; from: number } {
  const spec = TIMEFRAMES[tf];
  if (spec.minutes) {
    const bars = aggregate(base.intraday, spec.minutes);
    const days = [...new Set(base.intraday.map(b => b.ts.slice(0, 10)))];
    const firstDay = days[Math.max(0, days.length - spec.sessions!)] ?? '';
    return { bars, from: Math.max(0, bars.findIndex(b => b.ts >= firstDay)) };
  }
  const daily = withTodayBar(base.daily, base.intraday, base.tick);
  const bars = spec.bucket === 'D' ? daily : bucketDaily(daily, spec.bucket!);
  if (!spec.days) return { bars, from: 0 };
  const cutoff = new Date(Date.parse(`${istDateStr()}T00:00:00Z`) - spec.days * 86400_000).toISOString().slice(0, 10);
  const i = bars.findIndex(b => b.ts >= cutoff);
  return { bars, from: i < 0 ? bars.length : i };
}

// Session-anchored VWAP per bar (null without volume).
function sessionVwap(bars: Bar[]): Num[] {
  let day = '', pv = 0, v = 0;
  return bars.map(b => {
    if (b.ts.slice(0, 10) !== day) { day = b.ts.slice(0, 10); pv = 0; v = 0; }
    const vol = b.volume ?? 0;
    pv += ((b.high + b.low + b.close) / 3) * vol; v += vol;
    return v > 0 ? fin(pv / v) : null;
  });
}

function indicatorSeries(bars: Bar[], intraday: boolean) {
  const closes = bars.map(b => b.close);
  const st = bars.length > 11 ? superTrend(bars, 10, 3) : [];
  const m = macd(closes);
  const bb = bollinger(closes, 20, 2);
  return {
    ema20: ema(closes, 20), ema50: ema(closes, 50), st, rsi: rsi(closes, 14), macd: m, bb,
    vwap: intraday ? sessionVwap(bars) : null,
  };
}

// Compact read of one timeframe for the AI prompts and the local engine: trend votes, momentum, the window's range
// and the last three candles.
function summarise(tf: Timeframe, bars: Bar[], from: number, ind: ReturnType<typeof indicatorSeries>) {
  const win = bars.slice(from);
  if (win.length < 2) return { tf, interval: TIMEFRAMES[tf].interval, bars: win.length, unavailable: 'not enough candles in the stored history' };
  const i = bars.length - 1;
  const close = bars[i].close;
  const st = ind.st[i];
  const votes = [close > ind.ema20[i], ind.ema20[i] > ind.ema50[i], st ? st.direction === 1 : null, ind.macd.hist[i] > 0].filter((v): v is boolean => v !== null);
  const bull = votes.filter(Boolean).length;
  const bb = ind.bb[i];
  return {
    tf, interval: TIMEFRAMES[tf].interval, bars: win.length, lastCandle: bars[i].ts, close: fin(close),
    changePct: fin(((close - win[0].open) / win[0].open) * 100),
    trend: bull >= votes.length - 1 && bull >= 3 ? 'UP' : bull <= 1 ? 'DOWN' : 'SIDEWAYS',
    ema20: fin(ind.ema20[i]), ema50: fin(ind.ema50[i]),
    superTrend: st && Number.isFinite(st.value) ? { direction: st.direction === 1 ? 'UP' : 'DOWN', value: fin(st.value) } : null,
    rsi14: fin(ind.rsi[i], 1), macdHist: fin(ind.macd.hist[i]), macdLastCross: ind.macd.lastCross, macdCrossBarsAgo: ind.macd.crossBarsAgo,
    bollingerPctB: Number.isFinite(bb.upper) && bb.upper > bb.lower ? fin((close - bb.lower) / (bb.upper - bb.lower), 2) : null,
    windowHigh: fin(Math.max(...win.map(b => b.high))), windowLow: fin(Math.min(...win.map(b => b.low))),
    last3: win.slice(-3).map(b => ({ t: b.ts, o: fin(b.open), h: fin(b.high), l: fin(b.low), c: fin(b.close) })),
  };
}

async function loadBase(env: Env, sessions: number, needIntraday: boolean, withVolume: boolean): Promise<Base> {
  const [closed, daily, tick] = await Promise.all([
    needIntraday ? loadIntraday(env, sessions, withVolume) : env.DB.prepare("SELECT ts, open, high, low, close FROM hist_candles_1m WHERE symbol = 'NIFTY' AND ts >= ? ORDER BY ts").bind(istDateStr()).all<Bar>().then(r => r.results),
    loadDaily(env),
    freshTick(env, 'NIFTY'),
  ]);
  const intraday = withFormingMinute(closed, tick);
  return { intraday, daily, sessionDate: intraday.at(-1)?.ts.slice(0, 10) ?? null, tick };
}

// The tick the data was brought up to (null when no fresh tick: market closed or the feed is down).
const liveInfo = (t: LiveTick | null) => (t ? { ltp: t.ltp, receivedAt: t.receivedAt, ageSec: Math.round(tickAgeSec(t)), formingMinute: t.minute?.ts ?? null } : null);

// One timeframe for the dashboard chart: candles and per-bar indicator values (null during warm-up), display window only.
export async function chartData(env: Env, tf: Timeframe) {
  const spec = TIMEFRAMES[tf];
  const intradayTf = !!spec.minutes;
  const base = await loadBase(env, spec.sessions ?? 0, intradayTf, intradayTf && spec.minutes! <= 15);
  const { bars, from } = seriesFor(tf, base);
  const ind = indicatorSeries(bars, intradayTf);
  const cut = <T>(a: T[]) => a.slice(from);
  const n = (a: number[]) => cut(a).map(v => fin(v));
  return {
    tf, label: spec.label, interval: spec.interval, intraday: intradayTf, lastCandle: bars.at(-1)?.ts ?? null, live: liveInfo(base.tick),
    source: intradayTf ? 'Angel One 1-minute candles (live feed, official after the close)' : 'NIFTY daily candles + today from the live 1-minute feed',
    bars: cut(bars).map(b => ({ t: toTime(b.ts), o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume ?? null })),
    ind: {
      ema20: n(ind.ema20), ema50: n(ind.ema50),
      bbUpper: n(ind.bb.map(x => x.upper)), bbMid: n(ind.bb.map(x => x.mid)), bbLower: n(ind.bb.map(x => x.lower)),
      superTrend: cut(ind.st.length ? ind.st : bars.map(() => ({ value: NaN, direction: 1 as const }))).map(s => (Number.isFinite(s.value) ? { v: fin(s.value)!, d: s.direction } : null)),
      vwap: ind.vwap ? cut(ind.vwap) : null,
      rsi: n(ind.rsi), macd: n(ind.macd.line), macdSignal: n(ind.macd.signal), macdHist: n(ind.macd.hist),
    },
    summary: summarise(tf, bars, from, ind),
  };
}

// All timeframes in one read of D1, summarised for the AI prompts, the AI chat and the local prediction engine.
export async function multiTimeframe(env: Env) {
  const base = await loadBase(env, MAX_SESSIONS, true, false);
  const frames = (Object.keys(TIMEFRAMES) as Timeframe[]).map(tf => {
    const { bars, from } = seriesFor(tf, base);
    return summarise(tf, bars, from, indicatorSeries(bars, !!TIMEFRAMES[tf].minutes));
  });
  const trends = frames.map(f => ('trend' in f ? f.trend : null)).filter(Boolean);
  return {
    note: 'NIFTY candles from the broker feed (Angel One), brought up to the latest live tick (live.ltp; the last candle of each timeframe is still forming while the market is open), with indicators per timeframe: trend = votes of close>EMA20, EMA20>EMA50, SuperTrend(10,3) and MACD histogram; rsi14; Bollinger %B (0 = lower band, 1 = upper band); the window high/low; the last 3 candles. Times are IST.',
    sessionDate: base.sessionDate,
    live: liveInfo(base.tick),
    consensus: { up: trends.filter(t => t === 'UP').length, down: trends.filter(t => t === 'DOWN').length, sideways: trends.filter(t => t === 'SIDEWAYS').length },
    frames,
  };
}
