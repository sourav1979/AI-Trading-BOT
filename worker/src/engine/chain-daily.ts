// Per-day NIFTY EOD option-chain aggregates for the online cycle and the laptop's /data/chain-daily, served from
// chain_eod_daily_cache (migration 0062). The three source queries read every chain_snapshots_eod row in the window
// (about 54k rows each for 10 days) and ran about 60 times a day. Settled EOD days do not change, so each day is
// computed once. ingestRows() drops a day's cache row whenever rows for that day are written, so late or corrected
// Bhavcopy data is picked up on the next read. Each day's figures depend only on that day's rows, so results built
// from the cache match the original whole-window queries.
import type { Env } from '../env';
import { write } from '../lib/db';
import type { AllRow, ChainLeg, NearRow } from './chain';

export type AtmRow = ChainLeg & { trade_date: string };
export interface ChainDaily { near: NearRow[]; all: AllRow[]; atm: AtmRow[] }

const UNDERLYING = 'NIFTY';
const MAX_DAYS = 2000;     // the original queries' LIMIT on per-day rows
const MAX_ATM = 20000;     // the original LIMIT on at-the-money legs
const ROWS_PER_INSERT = 16; // 6 bound values per row; D1 allows 100 per statement

// The trading days after `since`, as a loose index scan on the (underlying, trade_date, …) primary key: one seek per day.
const DATES_SQL = `WITH RECURSIVE d(t) AS (
    SELECT (SELECT MIN(trade_date) FROM chain_snapshots_eod WHERE underlying = '${UNDERLYING}' AND trade_date > ?1)
    UNION ALL
    SELECT (SELECT MIN(trade_date) FROM chain_snapshots_eod WHERE underlying = '${UNDERLYING}' AND trade_date > d.t) FROM d WHERE d.t IS NOT NULL
  ) SELECT t AS trade_date FROM d WHERE t IS NOT NULL LIMIT ${MAX_DAYS}`;

// The original three queries, bounded to trade days ?1 … ?2 (inclusive).
async function computeRange(env: Pick<Env, 'DB'>, lo: string, hi: string): Promise<ChainDaily> {
  const DB = env.DB;
  const range = `underlying = '${UNDERLYING}' AND trade_date >= ?1 AND trade_date <= ?2`;
  const [near, all, atm] = await Promise.all([
    DB.prepare(`WITH n AS (SELECT trade_date, MIN(expiry) AS e FROM chain_snapshots_eod WHERE ${range} AND expiry >= trade_date GROUP BY trade_date)
      SELECT c.trade_date, n.e AS expiry, MAX(c.underlying_price) AS underlying_price,
        SUM(CASE WHEN c.option_type = 'CE' THEN c.oi END) AS ce_oi, SUM(CASE WHEN c.option_type = 'PE' THEN c.oi END) AS pe_oi,
        SUM(CASE WHEN c.option_type = 'CE' THEN c.chg_oi END) AS ce_chg_oi, SUM(CASE WHEN c.option_type = 'PE' THEN c.chg_oi END) AS pe_chg_oi,
        SUM(CASE WHEN c.option_type = 'CE' THEN c.volume END) AS ce_vol, SUM(CASE WHEN c.option_type = 'PE' THEN c.volume END) AS pe_vol
      FROM chain_snapshots_eod c JOIN n ON n.trade_date = c.trade_date AND n.e = c.expiry WHERE c.underlying = '${UNDERLYING}' GROUP BY c.trade_date ORDER BY c.trade_date`).bind(lo, hi).all<NearRow>(),
    DB.prepare(`SELECT trade_date, SUM(CASE WHEN option_type = 'CE' THEN oi END) AS ce_oi_all, SUM(CASE WHEN option_type = 'PE' THEN oi END) AS pe_oi_all
      FROM chain_snapshots_eod WHERE ${range} GROUP BY trade_date ORDER BY trade_date`).bind(lo, hi).all<AllRow>(),
    DB.prepare(`WITH n AS (SELECT trade_date, MIN(expiry) AS e, MAX(underlying_price) AS u FROM chain_snapshots_eod WHERE ${range} AND expiry >= trade_date GROUP BY trade_date)
      SELECT c.trade_date, c.strike, c.option_type, c.settle, c.close FROM chain_snapshots_eod c JOIN n ON n.trade_date = c.trade_date AND n.e = c.expiry
      WHERE c.underlying = '${UNDERLYING}' AND n.u IS NOT NULL AND ABS(c.strike - n.u) <= 150 ORDER BY c.trade_date`).bind(lo, hi).all<AtmRow>(),
  ]);
  return { near: near.results, all: all.results, atm: atm.results };
}

interface DayEntry { near: NearRow | null; all: AllRow | null; atm: AtmRow[] }

function limited(days: string[], byDay: Map<string, DayEntry>): ChainDaily {
  const out: ChainDaily = { near: [], all: [], atm: [] };
  for (const d of days) {
    const e = byDay.get(d);
    if (!e) continue;
    if (e.near && out.near.length < MAX_DAYS) out.near.push(e.near);
    if (e.all && out.all.length < MAX_DAYS) out.all.push(e.all);
    for (const leg of e.atm) if (out.atm.length < MAX_ATM) out.atm.push(leg);
  }
  return out;
}

function groupByDay(days: string[], r: ChainDaily): Map<string, DayEntry> {
  const byDay = new Map<string, DayEntry>(days.map(d => [d, { near: null, all: null, atm: [] }]));
  for (const row of r.near) { const e = byDay.get(row.trade_date); if (e) e.near = row; }
  for (const row of r.all) { const e = byDay.get(row.trade_date); if (e) e.all = row; }
  for (const leg of r.atm) byDay.get(leg.trade_date)?.atm.push(leg);
  return byDay;
}

const parse = <T>(s: string | null): T | null => (s ? JSON.parse(s) as T : null);

// Chain aggregates for trade days after `since` (YYYY-MM-DD, exclusive), oldest first: { near, all, atm } exactly as the
// original whole-window queries returned them.
export async function chainDaily(env: Env, since: string): Promise<ChainDaily> {
  const days = (await env.DB.prepare(DATES_SQL).bind(since).all<{ trade_date: string }>()).results.map(r => r.trade_date);
  if (!days.length) return { near: [], all: [], atm: [] };

  let cached: { trade_date: string; near_json: string | null; all_json: string | null; atm_json: string }[];
  try {
    cached = (await env.DB.prepare('SELECT trade_date, near_json, all_json, atm_json FROM chain_eod_daily_cache WHERE underlying = ?1 AND trade_date > ?2')
      .bind(UNDERLYING, since).all<{ trade_date: string; near_json: string | null; all_json: string | null; atm_json: string }>()).results;
  } catch (e) {
    // Migration 0062 not applied yet: compute directly, without caching.
    if (!/no such table/i.test(String((e as Error)?.message ?? e))) throw e;
    return limited(days, groupByDay(days, await computeRange(env, days[0], days[days.length - 1])));
  }

  const byDay = new Map<string, DayEntry>();
  for (const c of cached) byDay.set(c.trade_date, { near: parse<NearRow>(c.near_json), all: parse<AllRow>(c.all_json), atm: parse<AtmRow[]>(c.atm_json) ?? [] });
  const missing = days.filter(d => !byDay.has(d));
  if (missing.length) {
    const lo = missing[0], hi = missing[missing.length - 1];
    const inRange = days.filter(d => d >= lo && d <= hi);
    const fresh = groupByDay(inRange, await computeRange(env, lo, hi));
    for (const [d, e] of fresh) byDay.set(d, e);
    await storeDays(env, fresh).catch(e => console.warn('chain_eod_daily_cache write failed; serving computed rows', (e as Error).message));
  }
  return limited(days, byDay);
}

async function storeDays(env: Env, byDay: Map<string, DayEntry>) {
  const at = new Date().toISOString();
  const rows = [...byDay].map(([d, e]) => [UNDERLYING, d, e.near ? JSON.stringify(e.near) : null, e.all ? JSON.stringify(e.all) : null, JSON.stringify(e.atm), at]);
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    const chunk = rows.slice(i, i + ROWS_PER_INSERT);
    statements.push(env.DB.prepare(`INSERT INTO chain_eod_daily_cache (underlying, trade_date, near_json, all_json, atm_json, updated_at) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}
      ON CONFLICT(underlying, trade_date) DO UPDATE SET near_json = excluded.near_json, all_json = excluded.all_json, atm_json = excluded.atm_json, updated_at = excluded.updated_at`)
      .bind(...chunk.flat()));
  }
  if (statements.length) await write(env, { table: 'chain_eod_daily_cache', op: 'UPSERT', source: 'engine.chain_daily' }, statements);
}

// Called by ingestRows() after chain_snapshots_eod rows change: forget the cached aggregates for those days.
export async function invalidateChainDays(env: Pick<Env, 'DB'>, keys: { underlying: string; trade_date: string }[]) {
  const unique = [...new Map(keys.map(k => [`${k.underlying}\u0001${k.trade_date}`, k])).values()];
  if (!unique.length) return;
  await env.DB.batch(unique.map(k => env.DB.prepare('DELETE FROM chain_eod_daily_cache WHERE underlying = ? AND trade_date = ?').bind(k.underlying, k.trade_date)))
    .catch(e => { if (!/no such table/i.test(String((e as Error)?.message ?? e))) throw e; });
}
