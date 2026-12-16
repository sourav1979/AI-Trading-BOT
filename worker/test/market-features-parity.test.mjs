// Parity of the Worker's news and intraday ports (src/engine/news.ts, intraday.ts) with the Python reference
// (ai_agent/news.py, ai_agent/intraday.py). Fixture: `python -m ai_agent.market_feature_fixture`.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { dailyNewsFeatures, intradayNewsValues, newsFrame, scoreHeadline, sessionWindow } from '../src/engine/news';
import { contextFor, dailyContext, liveRow, sessionRows } from '../src/engine/intraday';

const fx = JSON.parse(readFileSync(resolve(globalThis.process.cwd(), 'test', 'fixtures', 'market-features-parity.json'), 'utf8'));
const TOL = 1e-6;
const close = (want, got) => (want === null ? !Number.isFinite(got) : Number.isFinite(got) && Math.abs(got - want) <= TOL);

const news = newsFrame(fx.news.rows);
const historyStart = fx.news.historyStart;
const ctxAll = dailyContext(fx.dates, fx.nifty.close, fx.vix);
const barsByDay = new Map(Object.entries(fx.intraday.bars).map(([d, cols]) => [d, cols.m.map((m, i) => ({ m, open: cols.open[i], high: cols.high[i], low: cols.low[i], close: cols.close[i] }))]));

describe('headline sentiment (news.py score)', () => {
  it('scores every headline exactly as Python does', () => {
    const bad = fx.news.titles.map((t, i) => [i, t, scoreHeadline(t), fx.news.scores[i]]).filter(([, , got, want]) => Math.abs(got - want) > 1e-12);
    expect(bad.slice(0, 5)).toEqual([]);
  });
  it('keeps the same headlines in the same time order (none dropped, none added)', () => {
    expect(news.length).toBe(fx.news.scores.length);
  });
});

describe('daily news features (news.py daily_features)', () => {
  const daily = dailyNewsFeatures(news, fx.dates, historyStart);
  for (const name of fx.dailyNews.features) {
    it(`${name} matches Python on every session`, () => {
      const want = fx.dailyNews.expected[name];
      const bad = [];
      want.forEach((w, i) => { if (!close(w, daily[name][i])) bad.push(`${fx.dates[i]}: ${w} vs ${daily[name][i]}`); });
      expect(bad.slice(0, 5)).toEqual([]);
    });
  }
});

describe('intraday rows (intraday.py session_rows with news)', () => {
  const newsWindowCache = new Map();
  const newsAtFor = (day) => {
    if (!newsWindowCache.has(day)) {
      const i = fx.dates.indexOf(day);
      const prevDay = i > 0 ? fx.dates[i - 1] : null;
      const win = sessionWindow(news, day, prevDay, historyStart);
      newsWindowCache.set(day, t => intradayNewsValues(win, day, t));
    }
    return newsWindowCache.get(day);
  };
  for (const day of fx.intraday.days) {
    it(`session ${day}: every decision row matches Python`, () => {
      const ctx = contextFor(fx.dates, ctxAll, day);
      const rows = sessionRows(day, barsByDay.get(day), ctx, [...new Set(fx.intraday.rows.filter(r => r.day === day).map(r => r.t))], 15, newsAtFor(day));
      const want = fx.intraday.rows.filter(r => r.day === day);
      expect(rows.length).toBe(want.length);
      const bad = [];
      for (const w of want) {
        const got = rows.find(r => r._t === w.t);
        if (!got) { bad.push(`t=${w.t} missing`); continue; }
        for (const f of fx.intraday.features) if (!close(w[f], got[f])) bad.push(`t=${w.t} ${f}: ${w[f]} vs ${got[f]}`);
      }
      expect(bad.slice(0, 5)).toEqual([]);
    });
  }
});

describe('live row (intraday.py live_row)', () => {
  it('matches the Python live row for the same session and minute', () => {
    const { day, t, expected } = fx.intraday.live;
    const bars = barsByDay.get(day);
    const out = liveRow({ day, t, bars, dates: fx.dates, close: fx.nifty.close, vix: fx.vix, news, newsHistoryStart: historyStart, sessionDates: fx.dates });
    if ('unavailable' in expected) { expect(out.unavailable).toBeTruthy(); return; }
    expect(out.unavailable).toBeUndefined();
    expect(out.p).toBeCloseTo(expected.p, 9);
    expect(out.minutes_left).toBe(expected.minutes_left);
    const bad = Object.entries(expected.X).filter(([k, v]) => !close(v, out.X[k])).map(([k, v]) => `${k}: ${v} vs ${out.X[k]}`);
    expect(bad).toEqual([]);
  });
});
