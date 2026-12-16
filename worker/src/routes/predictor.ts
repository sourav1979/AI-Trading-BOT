// Laptop prediction engine ↔ Worker (HMAC-signed with PREDICTOR_HMAC_SECRET, which is separate from the VPS secret).
// Scope is deliberately narrow: read market data, write forecasts, metrics and health. No broker, gateway, ingest,
// ticket or trade access exists on this router, and nothing written here is read by order execution.
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { nowIso, write } from '../lib/db';
import { requirePredictorSignature } from '../lib/hmac';
import { multiTimeframe } from '../engine/chart';
import { computeSnapshot } from '../engine/signals';
import { freshTick } from '../lib/live-tick';
import { isD1DailyLimit, secondsToUtcMidnight } from '../lib/ingest';
import learning from './learning';
import infer from './infer';
import { recordShadowVotes } from '../ai/local-shadow';
import { latestQuotesSql } from '../lib/market-reads';
import { chainDaily } from '../engine/chain-daily';

const predictor = new Hono<AppContext>();
predictor.use('*', requirePredictorSignature);
predictor.route('/learning', learning);
predictor.route('/infer', infer);
predictor.onError((err, c) => {
  if (isD1DailyLimit(err)) return c.json({ error: 'Cloudflare D1 daily write limit reached', retryAfterSec: secondsToUtcMidnight() }, 429);
  throw err;
});

const DAILY_SYMBOLS = ['NIFTY', 'INDIAVIX', 'NIFTY_FUT1', 'BANKNIFTY'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const OUTLOOKS = ['BULLISH', 'BEARISH', 'SIDEWAYS', 'NO_RELIABLE_PREDICTION'];
const STATUSES = ['OK', 'DEGRADED', 'NO_RELIABLE_PREDICTION'];
const TRIGGERS = ['PRE_MARKET', 'MARKET_OPEN', 'INTRADAY', 'MANUAL', 'STARTUP'];
const MAX_JSON = 64_000;

predictor.post('/ping', c => c.json({ ok: true, time: nowIso() }));

// Daily OHLC after `since` (exclusive), oldest first. The laptop caches locally and only asks for new days.
predictor.post('/data/daily', async c => {
  const { symbol, since } = await c.req.json<{ symbol: string; since?: string }>();
  if (!DAILY_SYMBOLS.includes(symbol)) return c.json({ error: `symbol must be one of ${DAILY_SYMBOLS.join(', ')}` }, 400);
  if (since !== undefined && !DATE.test(since)) return c.json({ error: 'since must be YYYY-MM-DD' }, 400);
  const rows = await c.env.DB.prepare('SELECT date, open, high, low, close, volume FROM hist_candles_daily WHERE symbol = ? AND date > ? ORDER BY date LIMIT 3000')
    .bind(symbol, since ?? '0000-00-00').all();
  return c.json({ symbol, rows: rows.results });
});

// NIFTY 1-minute bars after `since` (exclusive; ts is the IST candle start, e.g. 2026-10-12T09:15:00+05:30), oldest
// first, one page at a time. The laptop keeps asking until a page is shorter than `limit` (today's 0d models).
const INTRADAY_PAGE = 20_000;
predictor.post('/data/intraday', async c => {
  const { symbol, since } = await c.req.json<{ symbol: string; since?: string }>();
  if (symbol !== 'NIFTY') return c.json({ error: 'symbol must be NIFTY' }, 400);
  if (since !== undefined && !/^\d{4}-\d{2}-\d{2}T[\d:.+]+$/.test(since)) return c.json({ error: 'since must be an ISO timestamp' }, 400);
  const rows = await c.env.DB.prepare('SELECT ts, open, high, low, close FROM hist_candles_1m WHERE symbol = ? AND ts > ? ORDER BY ts LIMIT ?')
    .bind(symbol, since ?? '0000', INTRADAY_PAGE).all();
  return c.json({ symbol, rows: rows.results, limit: INTRADAY_PAGE });
});

// Stored headlines published after `since` (exclusive), oldest first, one page at a time (uses idx_news_published).
// The laptop scores their sentiment and turns them into model features; it re-reads a few days to pick up late arrivals.
const NEWS_PAGE = 2000;
predictor.post('/data/news', async c => {
  const { since } = await c.req.json<{ since?: string }>();
  if (since !== undefined && !/^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/.test(since)) return c.json({ error: 'since must be an ISO date or timestamp' }, 400);
  const rows = await c.env.DB.prepare(`SELECT id, published_at, fetched_at, source, title, summary FROM macro_news_feed
    WHERE published_at > ? ORDER BY published_at LIMIT ?`).bind(since ?? '0000', NEWS_PAGE).all();
  return c.json({ rows: rows.results, limit: NEWS_PAGE });
});

// Per-day NIFTY option-chain aggregates from the EOD bhavcopy: OI/volume per side (nearest expiry and all expiries)
// and the strikes around the money (for ATM IV, computed on the laptop from settle prices).
predictor.post('/data/chain-daily', async c => {
  const { since } = await c.req.json<{ since?: string }>();
  if (since !== undefined && !DATE.test(since)) return c.json({ error: 'since must be YYYY-MM-DD' }, 400);
  const { near, all, atm } = await chainDaily(c.env, since ?? '0000-00-00');
  return c.json({ near, all, atm });
});

// The Live Analysis chart summarised on every timeframe (5m … 5Y): trend votes, EMA20/50, SuperTrend, RSI, MACD,
// Bollinger %B, the window range and the last candles. The engine adds a multi-timeframe factor from it to each forecast.
predictor.post('/data/chart', async c => c.json(await multiTimeframe(c.env)));

// The engine snapshot's market intelligence (heavyweight breadth, OI velocity, IV strategy selector) computed the same
// way the AI models see it. Advisory context for the local engine; nothing here is order-related.
predictor.post('/data/intel', async c => {
  const s = await computeSnapshot(c.env);
  return c.json({
    at: s.at, sessionDate: s.sessionDate, live: s.live, spot: s.spot, vix: s.vix, ivPercentile: s.options.ivPercentile,
    chainAt: s.options.chainAt, intel: s.intel, divergenceBlocked: s.debitBlocks.some(b => b.startsWith('Constituent divergence')),
  });
});

// Latest observed values and their timestamps (index lookups only). Global quotes are context, not model inputs.
predictor.post('/data/latest', async c => {
  const DB = c.env.DB;
  const one = (sql: string) => DB.prepare(sql).first<Record<string, unknown>>();
  const [nifty, vix, fut, dNifty, dVix, chainEod, chainIntra, quotes, holidays, tick] = await Promise.all([
    one("SELECT ts, close FROM hist_candles_1m WHERE symbol = 'NIFTY' ORDER BY ts DESC LIMIT 1"),
    one("SELECT ts, close FROM hist_candles_1m WHERE symbol = 'INDIAVIX' ORDER BY ts DESC LIMIT 1"),
    one("SELECT ts, close FROM hist_candles_1m WHERE symbol = 'NIFTY_FUT1' ORDER BY ts DESC LIMIT 1"),
    one("SELECT MAX(date) AS date FROM hist_candles_daily WHERE symbol = 'NIFTY'"),
    one("SELECT MAX(date) AS date FROM hist_candles_daily WHERE symbol = 'INDIAVIX'"),
    one("SELECT MAX(trade_date) AS date FROM chain_snapshots_eod WHERE underlying = 'NIFTY'"),
    one("SELECT MAX(ts) AS ts FROM chain_snapshots_intraday WHERE underlying = 'NIFTY'"),
    DB.prepare(latestQuotesSql('q.instrument, q.price, q.change_pct, q.ts')).all(),
    DB.prepare("SELECT date FROM market_holidays WHERE date >= date('now', '-30 day') ORDER BY date LIMIT 100").all<{ date: string }>(),
    freshTick(c.env, 'NIFTY'),
  ]);
  // While live, NIFTY's latest price is the ~3-second tick (on its forming minute) rather than the last closed candle.
  const nifty1m = tick?.minute && (!nifty?.ts || tick.minute.ts >= String(nifty.ts)) ? { ts: tick.minute.ts, close: tick.ltp } : nifty;
  return c.json({
    time: nowIso(), nifty1m, niftyTick: tick ? { ltp: tick.ltp, receivedAt: tick.receivedAt, day: tick.day } : null, vix1m: vix, fut1m: fut, niftyDaily: dNifty?.date ?? null, vixDaily: dVix?.date ?? null, chainEod: chainEod?.date ?? null,
    chainIntraday: chainIntra?.ts ?? null, globalQuotes: quotes.results, holidays: holidays.results.map(h => h.date),
  });
});

const prob = (v: unknown) => typeof v === 'number' && v >= 0 && v <= 1;

// Rejects anything that is not a well-formed forecast; the laptop validates too, this is the server-side backstop.
export function validatePrediction(p: Record<string, any>): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}\|[A-Z_]+$/.test(String(p.id ?? ''))) return 'id must be "<YYYY-MM-DDTHH:MM>|<TRIGGER>"';
  if (!TRIGGERS.includes(p.trigger) || !String(p.id).endsWith(`|${p.trigger}`)) return 'bad trigger';
  if (!OUTLOOKS.includes(p.outlook) || !STATUSES.includes(p.status)) return 'bad outlook or status';
  const created = Date.parse(p.created_at), until = Date.parse(p.valid_until);
  if (!Number.isFinite(created) || !Number.isFinite(until) || until <= created || until - created > 4 * 86400_000) return 'valid_until must be after created_at and within 4 days';
  if (Math.abs(created - Date.now()) > 15 * 60_000) return 'created_at is not current';
  if (!Number.isInteger(p.primary_horizon) || p.primary_horizon < 1 || p.primary_horizon > 10) return 'primary_horizon must be 1–10';
  if (p.spot !== null && !(typeof p.spot === 'number' && p.spot > 1000 && p.spot < 100000)) return 'implausible spot';
  if (!p.horizons || typeof p.horizons !== 'object') return 'horizons required';
  for (const [h, v] of Object.entries<any>(p.horizons)) {
    if (!v?.probabilities) continue;   // horizon with no reliable prediction
    const { bullish, bearish, sideways } = v.probabilities;
    if (![bullish, bearish, sideways].every(prob) || Math.abs(bullish + bearish + sideways - 1) > 0.02) return `horizon ${h}: probabilities must be in [0,1] and sum to 1`;
  }
  if (!p.models || !p.data) return 'models and data required';
  for (const k of ['horizons', 'models', 'volatility', 'data', 'factors']) if (JSON.stringify(p[k] ?? null).length > MAX_JSON) return `${k} too large`;
  return null;
}

// Trader Neo asks the engine to retrain its local models when none is reliable. The engine claims the request once; the
// retrained models are promoted only when they beat the current ones (the engine's own test).
predictor.post('/retrain/claim', async c => {
  const r = await c.env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'local.retrain_request'").first<{ value_json: string }>();
  if (!r) return c.json({ requested: false });
  await c.env.DB.prepare("DELETE FROM agent_state WHERE key = 'local.retrain_request'").run();
  return c.json({ requested: true, ...JSON.parse(r.value_json) });
});

predictor.post('/predictions', async c => {
  const p = await c.req.json<Record<string, any>>();
  const bad = validatePrediction(p);
  if (bad) return c.json({ error: bad }, 400);
  const [r] = await write(c.env, { table: 'model_predictions', op: 'INSERT', source: 'predictor.predictions' },
    c.env.DB.prepare(`INSERT INTO model_predictions (id, created_at, valid_until, trigger, engine_version, spot, spot_at, outlook, status, primary_horizon, horizons_json, models_json, regime, volatility_json, data_json, factors_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`).bind(
      p.id, new Date(p.created_at).toISOString(), new Date(p.valid_until).toISOString(), p.trigger, String(p.engine_version ?? '').slice(0, 40), p.spot ?? null, p.spot_at ?? null,
      p.outlook, p.status, p.primary_horizon, JSON.stringify(p.horizons), JSON.stringify(p.models), p.regime ? String(p.regime).slice(0, 40) : null,
      p.volatility ? JSON.stringify(p.volatility) : null, JSON.stringify(p.data), p.factors ? JSON.stringify(p.factors) : null));
  if (r.meta.changes) await recordShadowVotes(c.env, p.id, new Date(p.created_at).toISOString(), typeof p.spot === 'number' ? p.spot : null, p.modelVotes).catch(() => 0);
  return c.json({ ok: true, duplicate: r.meta.changes === 0 });
});

predictor.post('/metrics', async c => {
  const { rows } = await c.req.json<{ rows: Record<string, any>[] }>();
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) return c.json({ error: 'rows must be an array of 1–100' }, 400);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const ok = rows.filter(r => /^[a-z_]{2,30}$/.test(r.model) && Number.isInteger(r.horizon) && r.horizon >= 0 && r.horizon <= 10 && ['walkforward', 'live30d'].includes(r.period) && Number.isInteger(r.n) && r.n >= 0);
  if (ok.length !== rows.length) return c.json({ error: `${rows.length - ok.length} invalid row(s)` }, 400);
  const now = nowIso();
  await write(c.env, { table: 'model_metrics', op: 'UPSERT', source: 'predictor.metrics' }, ok.map(r => c.env.DB.prepare(
    `INSERT INTO model_metrics (model, horizon, period, model_version, n, accuracy, balanced_accuracy, brier, log_loss, baseline_log_loss, beats_baseline, vol_error, range_coverage, updated_at, detail_json)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
     ON CONFLICT(model, horizon, period) DO UPDATE SET model_version = ?4, n = ?5, accuracy = ?6, balanced_accuracy = ?7, brier = ?8, log_loss = ?9,
       baseline_log_loss = ?10, beats_baseline = ?11, vol_error = ?12, range_coverage = ?13, updated_at = ?14, detail_json = ?15`,
  ).bind(r.model, r.horizon, r.period, String(r.model_version ?? '').slice(0, 40), r.n, num(r.accuracy), num(r.balanced_accuracy), num(r.brier), num(r.log_loss),
    num(r.baseline_log_loss), r.beats_baseline === null || r.beats_baseline === undefined ? null : r.beats_baseline ? 1 : 0, num(r.vol_error), num(r.range_coverage), now,
    r.detail ? JSON.stringify(r.detail).slice(0, 4000) : null)));
  return c.json({ ok: true, written: ok.length });
});

predictor.post('/status', async c => {
  const { overall, health } = await c.req.json<{ overall: string; health: unknown }>();
  if (!['RUNNING', 'DEGRADED', 'ERROR', 'STOPPED'].includes(overall)) return c.json({ error: 'bad overall status' }, 400);
  const json = JSON.stringify(health ?? {});
  if (json.length > MAX_JSON) return c.json({ error: 'health too large' }, 400);
  await write(c.env, { table: 'predictor_status', op: 'UPSERT', source: 'predictor.status' }, c.env.DB.prepare(
    'INSERT INTO predictor_status (id, updated_at, host, overall, health_json) VALUES (1, ?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET updated_at = ?1, host = ?2, overall = ?3, health_json = ?4',
  ).bind(nowIso(), (c.req.header('X-ATB-Host') ?? 'laptop').slice(0, 60), overall, json));
  return c.json({ ok: true });
});

export default predictor;
