// VPS → Worker ingestion (HMAC-signed). All writes go through ingestRows(): de-duplicated, source-ranked, budgeted.
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { decryptJson } from '../lib/crypto';
import { nowIso, write } from '../lib/db';
import { requireVpsSignature } from '../lib/hmac';
import { BudgetExceeded, budgetState, d1Retry, ingestRows, isD1DailyLimit, isD1Transient, secondsToUtcMidnight, SPECS, type TableSpec } from '../lib/ingest';
import { parseFeed, storeNews } from '../jobs/news';
import { ACTIONS } from '../agents/core';
import { recordAgentNotice as sendTelegram } from '../agents/notices';
import { actionAllowed } from '../agents/autonomy';
import { plausible } from './datasources';
import { marketStatus } from '../lib/market';
import { cleanTicks, putTicks } from '../lib/live-tick';

const ingest = new Hono<AppContext>();
ingest.use('*', requireVpsSignature);
ingest.onError((err, c) => {
  if (isD1DailyLimit(err)) return c.json({ error: 'Cloudflare D1 daily write limit reached', retryAfterSec: secondsToUtcMidnight() }, 429);
  if (isD1Transient(err)) return c.json({ error: 'Database temporarily busy (transient D1 error), retry shortly', retryable: true }, 503);
  throw err;
});

const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

// Validates and normalises incoming rows; bad rows are counted and dropped, never written.
function clean(spec: TableSpec, rows: unknown[], required: string[], numeric: string[]) {
  const ok: Record<string, unknown>[] = [];
  let rejected = 0;
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') { rejected++; continue; }
    const r: Record<string, unknown> = {};
    for (const c of spec.columns) {
      const v = (raw as Record<string, unknown>)[c];
      r[c] = numeric.includes(c) ? num(v) : v === undefined ? null : typeof v === 'string' ? v.trim() : v;
    }
    if (required.some(k => r[k] === null || r[k] === '')) { rejected++; continue; }
    ok.push(r);
  }
  return { ok, rejected };
}

const DATASETS: Record<string, { spec: TableSpec; required: string[]; numeric: string[] }> = {
  'candles-daily': { spec: SPECS.candlesDaily, required: ['symbol', 'date', 'open', 'high', 'low', 'close', 'source'], numeric: ['open', 'high', 'low', 'close', 'volume', 'oi'] },
  'candles-1m': { spec: SPECS.candles1m, required: ['symbol', 'ts', 'open', 'high', 'low', 'close', 'source'], numeric: ['open', 'high', 'low', 'close', 'volume', 'oi'] },
  'chain-eod': { spec: SPECS.chainEod, required: ['underlying', 'trade_date', 'expiry', 'strike', 'option_type', 'source_format'], numeric: ['strike', 'open', 'high', 'low', 'close', 'settle', 'volume', 'oi', 'chg_oi', 'underlying_price'] },
  'chain-intraday': { spec: SPECS.chainIntraday, required: ['underlying', 'ts', 'expiry', 'strike', 'option_type'], numeric: ['strike', 'ltp', 'volume', 'oi', 'bid', 'ask', 'iv', 'underlying_price'] },
  'global-quotes': { spec: SPECS.globalQuotes, required: ['instrument', 'ts', 'price', 'source'], numeric: ['price', 'prev_close', 'change_pct'] },
};

// Live ticks every ~3 s from atb-live: kept in the LiveTicks Durable Object only (no D1 write).
ingest.post('/live-tick', async c => {
  const body = await c.req.json<{ ticks: unknown }>();
  const ticks = cleanTicks(body.ticks);
  if (!ticks.length) return c.json({ error: 'no valid ticks' }, 400);
  return c.json({ ok: true, stored: await putTicks(c.env, ticks) });
});

ingest.post('/rows/:dataset', async c => {
  const ds = DATASETS[c.req.param('dataset')];
  if (!ds) return c.json({ error: 'unknown dataset' }, 404);
  const body = await c.req.json<{ rows: unknown[]; kind?: 'live' | 'backfill'; source: string }>();
  if (!Array.isArray(body.rows) || body.rows.length > 5000) return c.json({ error: 'rows must be an array of at most 5000' }, 400);
  let { ok, rejected } = clean(ds.spec, body.rows, ds.required, ds.numeric);
  // A scraped quote outside the instrument's price band means the page served the wrong thing; drop it.
  if (ds.spec === SPECS.globalQuotes) { const n = ok.length; ok = ok.filter(r => plausible(String(r.instrument), Number(r.price))); rejected += n - ok.length; }
  try {
    const r = await ingestRows(c.env, ds.spec, ok, { source: `ingest.${c.req.param('dataset')}.${body.source ?? 'vps'}`, kind: body.kind === 'backfill' ? 'backfill' : 'live' });
    return c.json({ ...r, rejectedInvalid: rejected });
  } catch (e) {
    if (e instanceof BudgetExceeded) return c.json({ error: e.message, retryAfterSec: e.retryAfterSec }, 429);
    throw e;
  }
});

// Backfill checkpoints: the VPS asks which parts are already done so nothing is fetched or written twice.
ingest.post('/checkpoints/query', async c => {
  const { job, parts } = await c.req.json<{ job: string; parts: string[] }>();
  if (!job || !Array.isArray(parts)) return c.json({ error: 'job and parts are required' }, 400);
  const done = new Set<string>();
  for (let i = 0; i < parts.length; i += 90) {
    const chunk = parts.slice(i, i + 90);
    const rows = await c.env.DB.prepare(`SELECT part FROM ingest_checkpoints WHERE job = ? AND status IN ('DONE', 'EMPTY') AND part IN (${chunk.map(() => '?').join(',')})`).bind(job, ...chunk).all<{ part: string }>();
    for (const r of rows.results) done.add(r.part);
  }
  return c.json({ done: [...done] });
});

ingest.post('/checkpoints', async c => {
  const { job, part, status, rows, detail } = await c.req.json<{ job: string; part: string; status: 'DONE' | 'EMPTY' | 'FAILED'; rows?: number; detail?: string }>();
  if (!job || !part || !['DONE', 'EMPTY', 'FAILED'].includes(status)) return c.json({ error: 'job, part and status are required' }, 400);
  await c.env.DB.prepare(
    'INSERT INTO ingest_checkpoints (job, part, status, rows, detail, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(job, part) DO UPDATE SET status = ?3, rows = ?4, detail = ?5, updated_at = ?6',
  ).bind(job, part, status, rows ?? 0, detail?.slice(0, 500) ?? null, nowIso()).run();
  await c.env.DB.prepare(
    "INSERT INTO daemon_heartbeats (daemon, host, last_seen_at, status, detail) VALUES ('atb-backfill', ?1, ?2, 'RUNNING', ?3) ON CONFLICT(daemon) DO UPDATE SET host = ?1, last_seen_at = ?2, status = 'RUNNING', detail = ?3",
  ).bind(c.req.header('X-ATB-Host') ?? 'vps', nowIso(), `working: ${job} ${part}`).run();
  return c.json({ ok: true });
});

// What the daemons should do right now: switches, budget, and today's usage.
ingest.post('/config', async c => {
  const s = await c.env.DB.prepare('SELECT * FROM ingestion_settings WHERE id = 1').first();
  const b = await budgetState(c.env);
  const cfg = await c.env.DB.prepare('SELECT underlying, lot_size, freeze_qty, strike_step FROM market_config').all();
  const m = await marketStatus(c.env);
  // Daemons follow the same calendar as the Worker: no streaming on NSE holidays, and the 15:40 IST F&O close.
  const market = { state: m.state, tradingDay: m.state !== 'WEEKEND' && m.state !== 'HOLIDAY', holiday: m.holiday, openMin: m.session.openMin, closeMin: m.session.closeMin, calendarThrough: m.calendarThrough };
  return c.json({ settings: s, budget: b, marketConfig: cfg.results, market });
});

// NSE F&O trading holidays, fetched from NSE's holiday master by the VPS (NSE blocks Cloudflare IPs). Upserts only
// rows that changed; a date NSE has dropped from a year it still lists is removed (holiday cancelled by circular).
ingest.post('/holidays', async c => {
  const { holidays } = await c.req.json<{ holidays: { date: string; description: string }[] }>();
  const rows = (Array.isArray(holidays) ? holidays : []).filter(h => /^\d{4}-\d{2}-\d{2}$/.test(h?.date ?? '') && typeof h.description === 'string').slice(0, 100);
  if (!rows.length) return c.json({ error: 'holidays must be a non-empty array of { date: YYYY-MM-DD, description }' }, 400);
  const years = [...new Set(rows.map(h => h.date.slice(0, 4)))];
  const at = nowIso();
  const stmts = rows.map(h => c.env.DB.prepare(
    `INSERT INTO market_holidays (date, description, segment, source, updated_at) VALUES (?1, ?2, 'FO', 'nse', ?3)
     ON CONFLICT(date) DO UPDATE SET description = ?2, segment = 'FO', source = 'nse', updated_at = ?3 WHERE market_holidays.description IS NOT ?2 OR market_holidays.source != 'nse'`,
  ).bind(h.date, h.description.trim().slice(0, 200), at));
  for (const y of years) {
    const dates = rows.filter(h => h.date.startsWith(y)).map(h => h.date);
    stmts.push(c.env.DB.prepare(`DELETE FROM market_holidays WHERE segment = 'FO' AND date LIKE ? AND date NOT IN (${dates.map(() => '?').join(',')})`).bind(`${y}-%`, ...dates));
  }
  const res = await c.env.DB.batch(stmts);
  const changed = res.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
  return c.json({ received: rows.length, changed, years });
});

// The active broker's credentials for the VPS daemons (encrypted at rest; sent only over this signed channel).
ingest.post('/broker-session', async c => {
  const row = await c.env.DB.prepare(
    `SELECT b.id, b.broker, b.credentials_enc, b.session_enc FROM broker_connections b
     JOIN ai_system_settings s ON s.active_broker_id = b.id WHERE s.id = 1 AND b.enabled = 1`,
  ).first<{ id: string; broker: string; credentials_enc: string; session_enc: string | null }>();
  if (!row) return c.json({ error: 'No active broker. Set one in Settings → Brokers.' }, 409);
  return c.json({
    id: row.id, broker: row.broker,
    credentials: await decryptJson(c.env, row.credentials_enc),
    session: row.session_enc ? await decryptJson(c.env, row.session_enc) : null,
  });
});

ingest.post('/heartbeat', async c => {
  const { daemon, status, detail } = await c.req.json<{ daemon: string; status: string; detail?: string }>();
  if (!daemon) return c.json({ error: 'daemon is required' }, 400);
  await c.env.DB.prepare(
    `INSERT INTO daemon_heartbeats (daemon, host, last_seen_at, status, detail) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(daemon) DO UPDATE SET host = ?2, last_seen_at = ?3, status = ?4, detail = ?5`,
  ).bind(daemon, c.req.header('X-ATB-Host') ?? 'vps', nowIso(), status ?? 'OK', detail?.slice(0, 500) ?? null).run();
  return c.json({ ok: true });
});

// Exchange parameters discovered by the VPS from the broker's instrument master (lot size, strike step).
ingest.post('/market-config', async c => {
  const { rows } = await c.req.json<{ rows: { underlying: string; lot_size: number; freeze_qty?: number; strike_step: number }[] }>();
  const stmts = (rows ?? []).filter(r => r.underlying && r.lot_size > 0 && r.strike_step > 0).map(r => c.env.DB.prepare(
    `INSERT INTO market_config (underlying, lot_size, freeze_qty, strike_step, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(underlying) DO UPDATE SET lot_size = ?2, freeze_qty = COALESCE(?3, market_config.freeze_qty), strike_step = ?4, updated_at = ?5
     WHERE (market_config.lot_size, market_config.strike_step) IS NOT (?2, ?4) OR (?3 IS NOT NULL AND market_config.freeze_qty IS NOT ?3)`,
  ).bind(r.underlying, r.lot_size, r.freeze_qty ?? null, r.strike_step, nowIso()));
  if (stmts.length) await write(c.env, { table: 'market_config', op: 'UPSERT', source: 'ingest.market_config' }, stmts);
  return c.json({ ok: true, rows: stmts.length });
});

// Raw RSS fetched by the VPS (feeds that block Cloudflare, e.g. Google News). Parsed and de-duplicated here.
ingest.post('/news-feed', async c => {
  const s = await d1Retry(() => c.env.DB.prepare('SELECT news_enabled FROM ingestion_settings WHERE id = 1').first<{ news_enabled: number }>());
  if (!s?.news_enabled) return c.json({ skipped: 'news disabled' });
  const { feeds } = await c.req.json<{ feeds: { source: string; xml?: string; error?: string }[] }>();
  if (!Array.isArray(feeds) || !feeds.length || feeds.length > 20) return c.json({ error: 'feeds must be an array of 1–20 items' }, 400);
  const errors: string[] = [];
  const items = [];
  for (const f of feeds) {
    if (!/^google-news:[a-z]+$/.test(f.source ?? '')) { errors.push(`invalid source ${f.source}`); continue; }
    if (f.error || !f.xml) { errors.push(`${f.source}: ${f.error ?? 'empty'}`); continue; }
    items.push(...(await parseFeed(f.xml.slice(0, 2_000_000), f.source)));
  }
  return c.json(await storeNews(c.env, items, errors, 'ingest.news.vps', feeds.length));
});

// Economic calendar from the VPS (atb-calendar). Investing.com (Playwright) is the primary source; ForexFactory's
// weekly JSON is only sent when Investing.com failed. One source per range, so the same release is never stored twice:
// a ForexFactory upload is ignored where Investing.com events exist, and an Investing.com upload replaces any
// ForexFactory rows in its range and drops its own future events that vanished (cancelled or merged).
// Unchanged events cost 0 writes.
const CAL_SOURCES = ['investing', 'forexfactory'];
const CAL_IMPORTANCE = ['high', 'medium', 'low', 'holiday'];
ingest.post('/calendar', async c => {
  const body = await c.req.json<{ source: string; from: string; to: string; events: Record<string, unknown>[] }>();
  if (!CAL_SOURCES.includes(body.source)) return c.json({ error: 'unknown source' }, 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(body.from ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(body.to ?? '') || body.from > body.to) return c.json({ error: 'from/to must be YYYY-MM-DD' }, 400);
  if (!Array.isArray(body.events) || body.events.length > 2000) return c.json({ error: 'events must be an array of at most 2000' }, 400);
  const prefix = body.source === 'investing' ? 'inv:' : 'ff:';
  let rejected = 0;
  const rows = body.events.flatMap(e => {
    const id = str(e.id), title = str(e.title), t = str(e.event_time);
    if (!id || !title || !t || !id.startsWith(prefix) || Number.isNaN(Date.parse(t))) { rejected++; return []; }
    const importance = CAL_IMPORTANCE.includes(String(e.importance)) ? String(e.importance) : 'low';
    return [{ id, event_time: new Date(t).toISOString(), country: str(e.country)?.slice(0, 8) ?? null, title: title.slice(0, 200), importance,
      actual: str(e.actual)?.slice(0, 40) ?? null, forecast: str(e.forecast)?.slice(0, 40) ?? null, previous: str(e.previous)?.slice(0, 40) ?? null, source: body.source, event_key: id }];
  });
  // The range is in IST days; compare as UTC instants (IST midnight = 18:30 UTC the day before).
  const fromUtc = new Date(Date.parse(`${body.from}T00:00:00+05:30`)).toISOString();
  const toUtc = new Date(Date.parse(`${body.to}T23:59:59+05:30`)).toISOString();
  let removed = 0;
  if (body.source === 'forexfactory') {
    // Investing.com data for this range (even 30 minutes old) beats the fallback; mixing both would store releases twice.
    const inv = await c.env.DB.prepare("SELECT 1 FROM macro_calendar_events WHERE source = 'investing' AND event_time BETWEEN ? AND ? LIMIT 1").bind(fromUtc, toUtc).first();
    if (inv) return c.json({ received: rows.length, written: 0, skippedDuplicates: rows.length, removed: 0, rejectedInvalid: rejected, skipped: 'Investing.com events already cover this range' });
  }
  if (body.source === 'investing' && rows.length) {
    const ids = new Set(rows.map(r => r.id));
    const stale = await c.env.DB.prepare('SELECT id FROM macro_calendar_events WHERE event_time BETWEEN ?1 AND ?2 AND (source = ?3 OR (source = ?4 AND event_time > ?5))')
      .bind(fromUtc, toUtc, 'forexfactory', 'investing', nowIso()).all<{ id: string }>();
    const drop = stale.results.map(r => r.id).filter(id => !ids.has(id));
    for (let i = 0; i < drop.length; i += 90) {
      const chunk = drop.slice(i, i + 90);
      const r = await c.env.DB.prepare(`DELETE FROM macro_calendar_events WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).run();
      removed += r.meta.changes ?? 0;
    }
  }
  try {
    const r = await ingestRows(c.env, SPECS.calendar, rows, { source: `ingest.calendar.${body.source}`, kind: 'live' });
    return c.json({ ...r, removed, rejectedInvalid: rejected });
  } catch (e) {
    if (e instanceof BudgetExceeded) return c.json({ error: e.message, retryAfterSec: e.retryAfterSec }, 429);
    throw e;
  }
});

// VPS system/security probe (latest snapshot only) — read by the System Health and Security agents.
ingest.post('/probe', async c => {
  const probe = await c.req.json<Record<string, unknown>>();
  await c.env.DB.prepare('INSERT INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value_json = ?2, updated_at = ?3')
    .bind('vps.probe', JSON.stringify({ ...probe, at: nowIso() }).slice(0, 20000), nowIso()).run();
  await c.env.DB.prepare(
    "INSERT INTO daemon_heartbeats (daemon, host, last_seen_at, status) VALUES ('atb-sysprobe', ?1, ?2, 'OK') ON CONFLICT(daemon) DO UPDATE SET host = ?1, last_seen_at = ?2, status = 'OK'",
  ).bind(c.req.header('X-ATB-Host') ?? 'vps', nowIso()).run();
  return c.json({ ok: true });
});

// Approved VPS fixes: the VPS claims each one once (only codes from the fixed catalogue), runs it, reports back.
ingest.post('/actions/claim', async c => {
  const job = await c.env.DB.prepare(
    "UPDATE telegram_approvals SET executed_at = ?1 WHERE id = (SELECT id FROM telegram_approvals WHERE status = 'PROCEED' AND target = 'vps' AND executed_at IS NULL AND expires_at > ?1 ORDER BY decided_at LIMIT 1) RETURNING id, action_code",
  ).bind(nowIso()).first<{ id: string; action_code: string }>();
  if (!job) return c.json({ action: null });
  if (!await actionAllowed(c.env, job.action_code)) {
    await c.env.DB.prepare('UPDATE telegram_approvals SET executed_at = NULL WHERE id = ?').bind(job.id).run();
    return c.json({ action: null });
  }
  if (!ACTIONS[job.action_code] || ACTIONS[job.action_code].target !== 'vps') {
    await c.env.DB.prepare('UPDATE telegram_approvals SET result = ? WHERE id = ?').bind('rejected: not a VPS action in the catalogue', job.id).run();
    return c.json({ action: null });
  }
  return c.json({ action: { id: job.id, code: job.action_code } });
});

ingest.post('/actions/:id/result', async c => {
  const { ok, result } = await c.req.json<{ ok: boolean; result: string }>();
  const row = await c.env.DB.prepare('SELECT action_code FROM telegram_approvals WHERE id = ?').bind(c.req.param('id')).first<{ action_code: string }>();
  await c.env.DB.prepare('UPDATE telegram_approvals SET result = ? WHERE id = ?').bind(`${ok ? 'ok' : 'failed'}: ${String(result).slice(0, 500)}`, c.req.param('id')).run();
  await sendTelegram(c.env, `🔧 ${ok ? 'Fix executed' : 'Fix failed'} (${ACTIONS[row?.action_code ?? '']?.label ?? row?.action_code}): ${String(result).slice(0, 300)}`).catch(() => {});
  return c.json({ ok: true });
});

export default ingest;
