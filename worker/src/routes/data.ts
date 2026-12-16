// Read endpoints for the Global Markets and Macro News tabs (data arrives from Phase 2 ingestion).
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { ingestGlobalQuotes } from '../jobs/global-quotes';
import { marketStatus } from '../lib/market';
import { latestQuotesSql } from '../lib/market-reads';

const data = new Hono<AppContext>();

// NSE F&O session state for the status bar on every page: open/closed, today's holiday, next open, upcoming holidays.
data.get('/market-status', async c => c.json(await marketStatus(c.env)));

data.get('/global-quotes', async c => {
  const rows = await c.env.DB.prepare(latestQuotesSql('q.*')).all();
  return c.json({ quotes: rows.results });
});

// Refresh button: pull API-source quotes now (into the current 15-minute slot) instead of waiting for the cron.
data.post('/global-quotes/refresh', async c => c.json(await ingestGlobalQuotes(c.env)));

data.get('/news', async c => {
  const limit = Math.min(Number(c.req.query('limit')) || 50, 200);
  const q = c.req.query('q');
  const rows = q
    ? await c.env.DB.prepare('SELECT * FROM macro_news_feed WHERE title LIKE ? ORDER BY published_at DESC LIMIT ?').bind(`%${q}%`, limit).all()
    : await c.env.DB.prepare('SELECT * FROM macro_news_feed ORDER BY published_at DESC LIMIT ?').bind(limit).all();
  return c.json({ news: rows.results });
});

data.get('/calendar', async c => {
  // From 12 hours ago (so today's released actuals stay visible) to the next 8 days.
  const from = new Date(Date.now() - 12 * 3600_000).toISOString();
  const to = new Date(Date.now() + 8 * 86400_000).toISOString();
  const rows = await c.env.DB.prepare('SELECT id, event_time, country, title, importance, actual, forecast, previous, source FROM macro_calendar_events WHERE event_time BETWEEN ? AND ? ORDER BY event_time, id LIMIT 300')
    .bind(from, to).all();
  const scraper = await c.env.DB.prepare("SELECT last_seen_at, status, detail FROM daemon_heartbeats WHERE daemon = 'atb-calendar'").first();
  return c.json({ events: rows.results, scraper: scraper ?? null });
});

// Latest timestamp per dataset via index lookups (no full-table counts: D1 bills rows read).
data.get('/status', async c => {
  const one = (sql: string) => c.env.DB.prepare(sql).first<{ last: string | null }>();
  const [daily, minute, chain, quotes, news] = await Promise.all([
    one("SELECT MAX(date) AS last FROM hist_candles_daily WHERE symbol = 'NIFTY'"),
    one("SELECT MAX(ts) AS last FROM hist_candles_1m WHERE symbol = 'NIFTY'"),
    one("SELECT MAX(trade_date) AS last FROM chain_snapshots_eod WHERE underlying = 'NIFTY'"),
    one('SELECT MAX(ts) AS last FROM global_macro_quotes'),
    one('SELECT MAX(fetched_at) AS last FROM macro_news_feed'),
  ]);
  return c.json({ hist_candles_daily: daily, hist_candles_1m: minute, chain_snapshots_eod: chain, global_macro_quotes: quotes, macro_news_feed: news });
});

export default data;
