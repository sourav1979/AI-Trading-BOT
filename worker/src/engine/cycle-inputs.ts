// Builds one online prediction cycle's model inputs (orchestration step 3 / migration plan step 2–4). The output has the same
// JSON shape the laptop's ai_agent/inference_job.encode_inputs produces, so the laptop poller decodes it unchanged.
// Inputs: the daily NIFTY and VIX rows, the option-chain rows, the recent headlines, and today's 1-minute bars. Features come
// from the ported modules (daily-features, news, intraday), each checked against Python.
import { buildDailyFeatures, num, type DailyInput } from './daily-features';
import { DAILY_NEWS_FEATURES, dailyNewsFeatures, newsFrame, type RawHeadline } from './news';
import { INTRADAY_FEATURES, liveRow, type Bar } from './intraday';

export const SESSION_OPEN_MIN = 9 * 60 + 15;
export const SESSION_CLOSE_MIN = 15 * 60 + 30;
export const DECISION_TIMES = Array.from({ length: 16 }, (_, i) => 9 * 60 + 30 + 15 * i).filter(t => t <= 15 * 60 + 15);

export interface CycleDailyRows extends DailyInput {}
export interface EncodedRow { index: string; columns: string[]; values: (number | null)[] }
export interface EncodedInputs {
  X: EncodedRow;
  close: { index: string[]; values: (number | null)[] };
  spot: number | null;
  as_of: string;
  intraday: { unavailable: string } | { X: EncodedRow; p: number | null; minutes_left: number | null; t: string };
}
export interface Freshness { missing: string[]; market_open: boolean }

const clean = (v: number) => (Number.isFinite(v) ? v : null);
const hhmm = (t: number) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;

// The daily feature row (build_features + news daily features) at the last session, in the Python column names.
export function dailyFeatureRow(daily: CycleDailyRows, news: RawHeadline[], newsHistoryStart: number | null): EncodedRow | null {
  const n = daily.dates.length;
  if (!n) return null;
  const feats = buildDailyFeatures(daily).features;
  const newsCols = dailyNewsFeatures(newsFrame(news), daily.dates, newsHistoryStart);
  const columns = [...Object.keys(feats), ...DAILY_NEWS_FEATURES];
  const values = columns.map(c => clean(c in feats ? feats[c][n - 1] : (newsCols as Record<string, number[]>)[c][n - 1]));
  return { index: `${daily.dates[n - 1]}T00:00:00`, columns, values };
}

export function buildCycleInputs(p: {
  daily: CycleDailyRows; news: RawHeadline[]; newsHistoryStart: number | null;
  day: string; decisionMinute: number; bars: Bar[];
}): { inputs: EncodedInputs; spot: number | null; freshness: Freshness } {
  const { daily } = p;
  const n = daily.dates.length;
  const closes = daily.nifty.close.map(num);
  const vixLast = daily.vix.length ? num(daily.vix[daily.vix.length - 1]) : NaN;
  const X = dailyFeatureRow(daily, p.news, p.newsHistoryStart);
  const marketOpen = p.decisionMinute >= SESSION_OPEN_MIN && p.decisionMinute <= SESSION_CLOSE_MIN;

  const missing: string[] = [];
  if (!n || !Number.isFinite(closes[n - 1])) missing.push('nifty_daily');
  if (!Number.isFinite(vixLast)) missing.push('vix_daily');
  const lastDate = n ? daily.dates[n - 1] : null;
  const chainHasLast = !!(daily.chain && lastDate && daily.chain.dates.includes(lastDate));
  if (!chainHasLast) missing.push('option_chain_eod');
  if (marketOpen && !p.bars.length) missing.push('nifty_live');

  // Spot: the live bar's close during the session, else the last daily close (as the laptop's prepare stage does).
  const lastBar = p.bars.filter(b => b.m <= p.decisionMinute).at(-1);
  const spot = marketOpen && lastBar && !missing.includes('nifty_live') ? lastBar.close : (n ? closes[n - 1] : null);

  const intra = liveRow({ day: p.day, t: p.decisionMinute, bars: p.bars, dates: daily.dates, close: daily.nifty.close, vix: daily.vix,
    news: newsFrame(p.news), newsHistoryStart: p.newsHistoryStart, sessionDates: daily.dates });
  const intraday: EncodedInputs['intraday'] = 'unavailable' in intra
    ? { unavailable: intra.unavailable }
    : { X: { index: `${p.day}T${hhmm(p.decisionMinute)}:00`, columns: [...INTRADAY_FEATURES], values: INTRADAY_FEATURES.map(c => clean(intra.X[c])) },
        p: clean(intra.p), minutes_left: clean(intra.minutes_left), t: String(p.decisionMinute) };

  const inputs: EncodedInputs = {
    X: X ?? { index: '', columns: [], values: [] },
    close: { index: daily.dates.map(d => `${d}T00:00:00`), values: closes.map(clean) },
    spot: spot === null || !Number.isFinite(spot) ? null : spot,
    as_of: lastDate ?? '',
    intraday,
  };
  return { inputs, spot: inputs.spot, freshness: { missing, market_open: marketOpen } };
}
