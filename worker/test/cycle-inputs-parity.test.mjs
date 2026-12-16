// The Worker's cycle inputs (src/engine/cycle-inputs.ts) match the Python feature values for the same session. The daily data
// is cut just before the session, as a live cycle sees it; the daily row is then the last closed session, whose features are
// causal, so they must equal the recorded Python features for that date. The intraday row must equal the Python live row.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildCycleInputs } from '../src/engine/cycle-inputs';

const dir = resolve(globalThis.process.cwd(), 'test', 'fixtures');
const dailyFx = JSON.parse(readFileSync(resolve(dir, 'daily-features-parity.json'), 'utf8'));
const mkt = JSON.parse(readFileSync(resolve(dir, 'market-features-parity.json'), 'utf8'));
const TOL = 1e-6;
const close = (want, got) => (want === null ? !Number.isFinite(got) : Number.isFinite(got) && Math.abs(got - want) <= TOL);

const day = mkt.intraday.live.day;
const t = mkt.intraday.live.t;
const cut = dailyFx.dates.indexOf(day);

const daily = {
  dates: dailyFx.dates.slice(0, cut),
  nifty: { open: dailyFx.nifty.open.slice(0, cut), high: dailyFx.nifty.high.slice(0, cut), low: dailyFx.nifty.low.slice(0, cut), close: dailyFx.nifty.close.slice(0, cut) },
  vix: dailyFx.vix.slice(0, cut),
  chain: dailyFx.chain ? (() => {
    const keep = dailyFx.chain.dates.map((d, i) => [d, i]).filter(([d]) => d < day).map(([, i]) => i);
    const out = { dates: keep.map(i => dailyFx.chain.dates[i]) };
    for (const k of Object.keys(dailyFx.chain)) if (k !== 'dates') out[k] = keep.map(i => dailyFx.chain[k][i]);
    return out;
  })() : undefined,
};

const bars = (mkt.intraday.bars[day] ? mkt.intraday.bars[day].m.map((m, i) => ({
  m, open: mkt.intraday.bars[day].open[i], high: mkt.intraday.bars[day].high[i], low: mkt.intraday.bars[day].low[i], close: mkt.intraday.bars[day].close[i],
})) : []);

const { inputs, spot, freshness } = buildCycleInputs({ daily, news: mkt.news.rows, newsHistoryStart: mkt.news.historyStart, day, decisionMinute: t, bars });

describe('cycle inputs: daily feature row equals the Python features for the last closed session', () => {
  const want = dailyFx.expected;
  const names = inputs.X.columns;
  it('has every daily and news feature column', () => {
    expect(names).toEqual(expect.arrayContaining([...dailyFx.features, ...mkt.dailyNews.features]));
  });
  it('matches Python on every column within 1e-6', () => {
    const bad = [];
    for (const name of dailyFx.features) {
      const got = inputs.X.values[names.indexOf(name)];
      const w = want[name][cut - 1];
      if (!close(w, got)) bad.push(`${name}: ${w} vs ${got}`);
    }
    for (const name of mkt.dailyNews.features) {
      const got = inputs.X.values[names.indexOf(name)];
      const w = mkt.dailyNews.expected[name][cut - 1];
      if (!close(w, got)) bad.push(`${name}: ${w} vs ${got}`);
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });
  it('dates the row to the last closed session', () => {
    expect(inputs.X.index.slice(0, 10)).toBe(dailyFx.dates[cut - 1]);
    expect(inputs.as_of).toBe(dailyFx.dates[cut - 1]);
  });
});

describe('cycle inputs: intraday row equals the Python live row', () => {
  it('is available during the session and matches the recorded live row', () => {
    const live = mkt.intraday.live.expected;
    expect(inputs.intraday.unavailable).toBeUndefined();
    const got = inputs.intraday;
    expect(got.p).toBeCloseTo(live.p, 6);
    expect(got.minutes_left).toBe(live.minutes_left);
    const bad = Object.entries(live.X).filter(([k, v]) => !close(v, got.X.values[got.X.columns.indexOf(k)])).map(([k]) => k);
    expect(bad).toEqual([]);
  });
  it('spot is the last bar at or before the decision minute', () => {
    const last = bars.filter(b => b.m <= t).at(-1);
    expect(spot).toBe(last.close);
  });
});

describe('cycle inputs: close series and freshness', () => {
  it('sends the full close history with one value per session', () => {
    expect(inputs.close.values).toHaveLength(daily.dates.length);
    expect(inputs.close.values[0]).toBe(dailyFx.nifty.close[0]);
  });
  it('reports the feeds that are present, and none missing during a complete session', () => {
    expect(freshness.market_open).toBe(true);
    expect(freshness.missing).toEqual([]);
  });
  it('reports a missing option chain when none is recorded for the last session', () => {
    const noChain = { ...daily, chain: undefined };
    const r = buildCycleInputs({ daily: noChain, news: mkt.news.rows, newsHistoryStart: mkt.news.historyStart, day, decisionMinute: t, bars });
    expect(r.freshness.missing).toContain('option_chain_eod');
  });
});
