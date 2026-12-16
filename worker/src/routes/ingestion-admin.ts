// Dashboard API for Phase 2 ingestion: switches, write budget, backfill progress, data coverage, manual runs.
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { nowIso, write } from '../lib/db';
import { budgetState } from '../lib/ingest';
import { ingestGlobalQuotes } from '../jobs/global-quotes';
import { embedNewsBacklog, ingestNews } from '../jobs/news';
import { runMcpSnapshots } from '../jobs/mcp-snapshots';
import { INSTRUMENTS as GLOBAL_INSTRUMENTS } from './datasources';

const admin = new Hono<AppContext>();

const SWITCHES = ['backfill_daily_enabled', 'backfill_1m_enabled', 'backfill_bhavcopy_enabled', 'live_feed_enabled', 'news_enabled', 'global_quotes_enabled'] as const;

admin.get('/', async c => {
  const [settings, budget, history, checkpoints, snapshotJobs] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM ingestion_settings WHERE id = 1').first(),
    budgetState(c.env),
    c.env.DB.prepare('SELECT * FROM write_usage ORDER BY day DESC LIMIT 14').all(),
    c.env.DB.prepare("SELECT job, status, COUNT(*) AS parts, SUM(rows) AS rows, MAX(updated_at) AS last FROM ingest_checkpoints GROUP BY job, status ORDER BY job").all(),
    c.env.DB.prepare('SELECT j.*, s.name AS server_name FROM mcp_snapshot_jobs j LEFT JOIN mcp_servers s ON s.id = j.server_id ORDER BY j.id').all(),
  ]);
  return c.json({ settings, budget, history: history.results, checkpoints: checkpoints.results, coverage: await coverage(c.env), snapshotJobs: snapshotJobs.results });
});

admin.put('/', async c => {
  const b = await c.req.json<Record<string, unknown>>();
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const k of SWITCHES) if (b[k] !== undefined) { sets.push(`${k} = ?`); vals.push(b[k] ? 1 : 0); }
  for (const [k, min, max] of [['daily_write_budget_rows', 0, 50_000_000], ['live_reserve_rows', 0, 50_000_000]] as const) {
    if (b[k] === undefined) continue;
    const v = Number(b[k]);
    if (!Number.isInteger(v) || v < min || v > max) return c.json({ error: `${k} must be a whole number between ${min} and ${max}` }, 400);
    sets.push(`${k} = ?`); vals.push(v);
  }
  if (!sets.length) return c.json({ error: 'nothing to update' }, 400);
  sets.push('updated_at = ?'); vals.push(nowIso());
  await write(c.env, { table: 'ingestion_settings', op: 'UPDATE', source: 'api.ingestion' }, c.env.DB.prepare(`UPDATE ingestion_settings SET ${sets.join(', ')} WHERE id = 1`).bind(...vals));
  return c.json({ ok: true });
});

// Manual "run now" for the Worker-side jobs.
admin.post('/run/news', async c => c.json({ ...(await ingestNews(c.env)), backlogEmbedded: await embedNewsBacklog(c.env) }));
admin.post('/run/global-quotes', async c => c.json(await ingestGlobalQuotes(c.env)));
admin.post('/run/mcp-snapshots', async c => c.json(await runMcpSnapshots(c.env, { force: true })));

admin.put('/snapshot-jobs/:id', async c => {
  const { enabled } = await c.req.json<{ enabled: boolean }>();
  const [r] = await write(c.env, { table: 'mcp_snapshot_jobs', op: 'UPDATE', source: 'api.ingestion.snapshot_job' },
    c.env.DB.prepare('UPDATE mcp_snapshot_jobs SET enabled = ? WHERE id = ?').bind(enabled ? 1 : 0, c.req.param('id')));
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

// Clears FAILED checkpoints so the backfill retries those parts (DONE parts are never refetched).
admin.post('/retry-failed', async c => {
  const [r] = await write(c.env, { table: 'ingest_checkpoints', op: 'DELETE', source: 'api.ingestion.retry' }, c.env.DB.prepare("DELETE FROM ingest_checkpoints WHERE status = 'FAILED'"));
  return c.json({ cleared: r.meta.changes });
});

const SYMBOLS_1M = ['NIFTY', 'BANKNIFTY', 'INDIAVIX', 'NIFTY_FUT1', 'BANKNIFTY_FUT1'];
const SYMBOLS_DAILY = ['NIFTY', 'BANKNIFTY', 'INDIAVIX', 'NIFTY_FUT1', 'BANKNIFTY_FUT1'];
const UNDERLYINGS = ['NIFTY', 'BANKNIFTY'];
const INSTRUMENTS = [...GLOBAL_INSTRUMENTS];

// Index-only range lookups: each MIN/MAX(... WHERE key = ?) reads ~1 row instead of scanning the table.
export async function coverage(env: AppContext['Bindings']) {
  const range = (table: string, keyCol: string, timeCol: string, keys: string[]) =>
    env.DB.batch(keys.map(k => env.DB.prepare(`SELECT ? AS symbol, (SELECT MIN(${timeCol}) FROM ${table} WHERE ${keyCol} = ?1) AS first, (SELECT MAX(${timeCol}) FROM ${table} WHERE ${keyCol} = ?1) AS last`).bind(k)));
  const checkpointRows = async (job: string) => (await env.DB.prepare('SELECT COALESCE(SUM(rows), 0) AS n FROM ingest_checkpoints WHERE job = ?').bind(job).first<{ n: number }>())?.n ?? 0;
  const [daily, minute, eod, intraday, quotes, news, snaps] = await Promise.all([
    range('hist_candles_daily', 'symbol', 'date', SYMBOLS_DAILY),
    range('hist_candles_1m', 'symbol', 'ts', SYMBOLS_1M),
    range('chain_snapshots_eod', 'underlying', 'trade_date', UNDERLYINGS),
    range('chain_snapshots_intraday', 'underlying', 'ts', UNDERLYINGS),
    range('global_macro_quotes', 'instrument', 'ts', INSTRUMENTS),
    env.DB.prepare("SELECT 'all' AS symbol, MIN(published_at) AS first, MAX(fetched_at) AS last FROM macro_news_feed").all(),
    env.DB.prepare('SELECT job_id AS symbol, MIN(bucket) AS first, MAX(bucket) AS last FROM mcp_snapshots GROUP BY job_id').all(),
  ]);
  const rows = (rs: D1Result[]) => rs.map(r => r.results[0] as { symbol: string; first: string | null; last: string | null }).filter(r => r.first);
  return [
    { dataset: 'Daily candles', rows: rows(daily), approxRows: await checkpointRows('angel.daily') },
    { dataset: '1-minute candles', rows: rows(minute), approxRows: await checkpointRows('angel.1m') },
    { dataset: 'EOD option chains', rows: rows(eod), approxRows: await checkpointRows('nse.bhavcopy') },
    { dataset: 'Intraday option chains', rows: rows(intraday), approxRows: null },
    { dataset: 'Global quotes', rows: rows(quotes), approxRows: null },
    { dataset: 'News', rows: news.results as { symbol: string; first: string | null; last: string | null }[], approxRows: null },
    { dataset: 'MCP snapshots', rows: snaps.results as { symbol: string; first: string | null; last: string | null }[], approxRows: null },
  ];
}

export default admin;
