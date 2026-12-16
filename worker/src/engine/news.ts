// Headline sentiment features, ported from ai_agent/news.py (online prediction cycle, step 2). The finance lexicon, the
// inverse-subject rule and the time windows match the Python version exactly. Times are epoch milliseconds; a session's
// close is 15:30 IST on its date, and "previous session" means the previous row of the NIFTY session list.
//
// No look-ahead: the daily row for session t uses headlines published after the previous session's close up to t's close;
// an intraday row at minute m uses headlines published after the previous close and before m. Before the feed history
// starts those rows stay NaN, never 0.

export const DAILY_NEWS_FEATURES = ['news_n', 'news_sent', 'news_sent_india', 'news_sent_global', 'news_neg_share', 'news_sent_3d'] as const;
export const INTRADAY_NEWS_FEATURES = ['news_n', 'news_sent', 'news_sent_60'] as const;
const CLOSE_MIN = 15 * 60 + 30;
const NAN = Number.NaN;

const POS = new Set(['rally', 'rallies', 'rallied', 'surge', 'surges', 'surged', 'soar', 'soars', 'soared', 'jump', 'jumps', 'jumped', 'gain', 'gains', 'gained',
  'rise', 'rises', 'rising', 'rose', 'climb', 'climbs', 'climbed', 'higher', 'high', 'highs', 'bullish', 'upbeat', 'rebound', 'rebounds',
  'recover', 'recovers', 'recovery', 'boost', 'boosts', 'strong', 'stronger', 'beat', 'beats', 'upgrade', 'upgrades', 'inflow', 'inflows',
  'optimism', 'optimistic', 'ease', 'eases', 'eased', 'easing', 'cool', 'cools', 'cooling', 'cut', 'cuts', 'stimulus', 'outperform',
  'outperforms', 'outshines', 'advance', 'advances', 'positive', 'record', 'buy', 'buying', 'green', 'relief', 'steady', 'robust', 'dovish']);
const NEG = new Set(['fall', 'falls', 'fell', 'falling', 'slip', 'slips', 'slipped', 'slump', 'slumps', 'plunge', 'plunges', 'plunged', 'tank', 'tanks', 'tanked',
  'crash', 'crashes', 'drop', 'drops', 'dropped', 'decline', 'declines', 'declined', 'lower', 'low', 'loss', 'losses', 'selloff', 'sell-off',
  'bearish', 'weak', 'weaker', 'fear', 'fears', 'worry', 'worries', 'concern', 'concerns', 'outflow', 'outflows', 'selling', 'downgrade',
  'downgrades', 'miss', 'misses', 'recession', 'war', 'tension', 'tensions', 'tariff', 'tariffs', 'sanction', 'sanctions', 'hike', 'hikes',
  'volatile', 'volatility', 'uncertainty', 'crisis', 'default', 'slowdown', 'red', 'drag', 'drags', 'dragged', 'sinks', 'sink', 'tumble',
  'tumbles', 'underperform', 'negative', 'pressure', 'risk', 'risks', 'turmoil', 'escalation', 'attack', 'panic', 'hawkish', 'tighten',
  'tightens', 'tightening', 'pinch', 'costly']);
const INVERSE = new Set(['crude', 'oil', 'brent', 'wti', 'inflation', 'yield', 'yields', 'dollar', 'vix', 'unemployment', 'jobless', 'cpi', 'wpi',
  'rate', 'rates', 'repo', 'mortgage', 'borrowing', 'costs', 'cost', 'treasury']);
const MOVES = new Set(['rise', 'rises', 'rising', 'rose', 'jump', 'jumps', 'jumped', 'surge', 'surges', 'surged', 'soar', 'soars', 'soared', 'climb', 'climbs',
  'climbed', 'higher', 'high', 'highs', 'gain', 'gains', 'gained', 'advance', 'advances', 'fall', 'falls', 'fell', 'falling', 'drop', 'drops',
  'dropped', 'decline', 'declines', 'declined', 'slip', 'slips', 'slipped', 'slump', 'slumps', 'plunge', 'plunges', 'plunged', 'lower', 'low',
  'tumble', 'tumbles', 'sink', 'sinks', 'crash', 'crashes']);

// Lexicon sentiment of one headline in [-1, 1] (0 = neutral or no signal).
export function scoreHeadline(title: string): number {
  const text = title.replace(/\s+-\s+[^-]{2,60}$/, '').toLowerCase();   // drop Google News' " - Publisher"
  const words = (text.replace(/sell[\s-]off/g, 'selloff').replace(/-/g, ' ').match(/[a-z]+/g) ?? []);
  let pos = 0, neg = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    let s = POS.has(w) ? 1 : NEG.has(w) ? -1 : 0;
    if (!s) continue;
    const near = words.slice(Math.max(0, i - 4), i + 3);
    if (MOVES.has(w) && near.some(n => INVERSE.has(n))) s = -s;
    if (i > 0 && ['no', 'not', 'without'].includes(words[i - 1])) s = -s;
    if (s > 0) pos++;
    if (s < 0) neg++;
  }
  return pos + neg === 0 ? 0 : (pos - neg) / (pos + neg);
}

export const bucketOf = (source: string) => (source === 'google-news:nifty' || source === 'rbi' || source === 'google-news:rbi' ? 'india' : 'global');

export interface Headline { ts: number; sent: number; bucket: 'india' | 'global' }
export interface RawHeadline { published_at: string | null; fetched_at: string | null; source: string; title: string }

// Scored headlines sorted by time. A missing publish time falls back to the fetch time; unparseable rows are dropped.
export function newsFrame(rows: RawHeadline[]): Headline[] {
  const out: Headline[] = [];
  for (const r of rows) {
    const ts = Date.parse(r.published_at ?? r.fetched_at ?? '');
    if (!Number.isFinite(ts)) continue;
    out.push({ ts, sent: scoreHeadline(r.title), bucket: bucketOf(r.source) as 'india' | 'global' });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

// Epoch ms of IST wall-clock minutes on a session date (YYYY-MM-DD).
export const istMs = (day: string, minutes = 0) => Date.parse(`${day}T00:00:00+05:30`) + minutes * 60_000;
export const sessionClose = (day: string) => istMs(day, CLOSE_MIN);

type Agg = Record<(typeof DAILY_NEWS_FEATURES)[number], number>;

function agg(g: Headline[]): Agg {
  if (!g.length) return { news_n: 0, news_sent: NAN, news_sent_india: NAN, news_sent_global: NAN, news_neg_share: NAN, news_sent_3d: NAN };
  const signal = g.filter(h => h.sent !== 0);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NAN);
  const by = (b: 'india' | 'global') => mean(signal.filter(h => h.bucket === b).map(h => h.sent));
  return {
    news_n: Math.log1p(g.length),
    news_sent: signal.length ? mean(signal.map(h => h.sent)) : 0,
    news_sent_india: by('india'),
    news_sent_global: by('global'),
    news_neg_share: g.filter(h => h.sent < 0).length / g.length,
    news_sent_3d: NAN,
  };
}

// One row per session date (YYYY-MM-DD, ascending): headlines in (previous close, this close]. NaN before the history starts.
export function dailyNewsFeatures(news: Headline[], sessions: string[], historyStart: number | null): Record<(typeof DAILY_NEWS_FEATURES)[number], number[]> {
  const n = sessions.length;
  const out = Object.fromEntries(DAILY_NEWS_FEATURES.map(k => [k, new Array<number>(n).fill(NAN)])) as Record<(typeof DAILY_NEWS_FEATURES)[number], number[]>;
  if (news.length && historyStart !== null && n) {
    for (let i = 1; i < n; i++) {
      const lo = sessionClose(sessions[i - 1]), hi = sessionClose(sessions[i]);
      if (lo < historyStart) continue;
      const a = agg(news.filter(h => h.ts > lo && h.ts <= hi));
      for (const k of DAILY_NEWS_FEATURES) if (k !== 'news_sent_3d') out[k][i] = a[k];
    }
  }
  // Three-session mean of news_sent (missing values skipped), then NaN wherever the row has no feed history.
  out.news_sent_3d = out.news_sent.map((_, i) => {
    const w = out.news_sent.slice(Math.max(0, i - 2), i + 1).filter(Number.isFinite);
    return w.length ? w.reduce((a, b) => a + b, 0) / w.length : NAN;
  });
  out.news_sent_3d = out.news_sent_3d.map((v, i) => (Number.isFinite(out.news_n[i]) ? v : NAN));
  return out;
}

// Headlines from the previous session's close to this session's close, or null when the history does not cover it.
export function sessionWindow(news: Headline[], day: string, prevDay: string | null, historyStart: number | null): Headline[] | null {
  if (prevDay === null || historyStart === null || !news.length) return null;
  const lo = sessionClose(prevDay);
  if (lo < historyStart) return null;
  const hi = sessionClose(day);
  return news.filter(h => h.ts > lo && h.ts <= hi);
}

// Features at decision minute t (IST minute of day) from headlines published before t.
export function intradayNewsValues(window: Headline[] | null, day: string, t: number): Record<(typeof INTRADAY_NEWS_FEATURES)[number], number> {
  if (window === null) return { news_n: NAN, news_sent: NAN, news_sent_60: NAN };
  const cut = istMs(day, t);
  const g = window.filter(h => h.ts < cut);
  const sig = g.filter(h => h.sent !== 0);
  const last = sig.filter(h => h.ts >= cut - 60 * 60_000);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NAN);
  return { news_n: Math.log1p(g.length), news_sent: sig.length ? mean(sig.map(h => h.sent)) : 0, news_sent_60: last.length ? mean(last.map(h => h.sent)) : NAN };
}
