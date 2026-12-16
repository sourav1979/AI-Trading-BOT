// Duplicate-free, budgeted writes for market data.
//
// Every dataset has a natural key (e.g. symbol + candle time). Rows are written with
//   INSERT … ON CONFLICT(key) DO UPDATE SET … WHERE <values changed> [AND <incoming source ranks ≥ stored>]
// so re-sending the same data from the same or another source writes 0 rows, a better source can correct a
// worse one, and a worse source never overwrites a better one. D1 counts only rows actually changed.
import type { Env } from '../env';
import { batchWithRetry, d1Retry, errorDetail, isD1Transient, logOp } from './db';
import { invalidateChainDays } from '../engine/chain-daily';

export { isD1Transient, d1Retry, batchWithRetry };

const MAX_PARAMS = 100; // D1 limit on bound parameters per statement

export interface TableSpec {
  table: string;
  columns: string[];          // insert order
  key: string[];              // natural key = PRIMARY KEY / UNIQUE index
  // Optional source ranking: higher wins. Rows from a lower-ranked source never replace a higher-ranked one.
  sourceRank?: Record<string, number>;
}

function rankExpr(spec: TableSpec, ref: string): string {
  const ranks = Object.entries(spec.sourceRank ?? {}).map(([s, r]) => `WHEN '${s.replace(/'/g, "''")}' THEN ${Number(r)}`).join(' ');
  return `(CASE ${ref}.source ${ranks} ELSE 0 END)`;
}

function upsertSql(spec: TableSpec, rowCount: number): string {
  const cols = spec.columns;
  const placeholders = Array.from({ length: rowCount }, () => `(${cols.map(() => '?').join(', ')})`).join(', ');
  const valueCols = cols.filter(c => !spec.key.includes(c));
  const set = valueCols.map(c => `${c} = excluded.${c}`).join(', ');
  // Row-value IS NOT treats NULLs as comparable, so unchanged rows (including NULL columns) are skipped.
  const changed = `(${valueCols.map(c => `${spec.table}.${c}`).join(', ')}) IS NOT (${valueCols.map(c => `excluded.${c}`).join(', ')})`;
  const ranked = spec.sourceRank ? ` AND ${rankExpr(spec, 'excluded')} >= ${rankExpr(spec, spec.table)}` : '';
  return `INSERT INTO ${spec.table} (${cols.join(', ')}) VALUES ${placeholders} ON CONFLICT(${spec.key.join(', ')}) DO UPDATE SET ${set} WHERE ${changed}${ranked}`;
}

// Removes rows that repeat a key within the same request (last one wins) before they reach D1.
export function dedupeByKey<T extends Record<string, unknown>>(rows: T[], key: string[]): T[] {
  const map = new Map<string, T>();
  for (const r of rows) map.set(key.map(k => String(r[k])).join('\u0001'), r);
  return [...map.values()];
}

export const utcDay = () => new Date().toISOString().slice(0, 10);

export type D1LimitKind = 'READ' | 'WRITE' | 'GENERAL';

export interface D1LimitInfo {
  isLimit: boolean;
  kind: D1LimitKind;
  message: string;
}

export function d1LimitInfo(err: unknown): D1LimitInfo {
  const msg = String((err as Error)?.message ?? err);
  if (!/daily row (write|read) limit|row read limit|row write limit|exceeded D1's free tier/i.test(msg)) {
    return { isLimit: false, kind: 'GENERAL', message: '' };
  }
  if (/read limit|row read/i.test(msg)) {
    return {
      isLimit: true,
      kind: 'READ',
      message: "The database has reached its Cloudflare D1 daily row read limit (5M rows/day). Logins and views work again after 05:30 IST (00:00 UTC), or upgrade to Workers Paid for instant access.",
    };
  }
  return {
    isLimit: true,
    kind: 'WRITE',
    message: "The database has reached its Cloudflare D1 daily write limit. Logins and changes work again after 05:30 IST (00:00 UTC), or upgrade to Workers Paid for instant access.",
  };
}

// True when D1 refuses a write or read because the account's daily limit is used up.
export const isD1DailyLimit = (err: unknown) => d1LimitInfo(err).isLimit;

export interface BudgetState { budget: number; reserve: number; used: number; backfillUsed: number }

export async function budgetState(env: Env): Promise<BudgetState> {
  const s = await env.DB.prepare('SELECT daily_write_budget_rows AS budget, live_reserve_rows AS reserve FROM ingestion_settings WHERE id = 1').first<{ budget: number; reserve: number }>();
  const u = await env.DB.prepare('SELECT rows_written AS used, backfill_rows AS backfillUsed FROM write_usage WHERE day = ?').bind(utcDay()).first<{ used: number; backfillUsed: number }>();
  return { budget: s?.budget ?? 20000, reserve: s?.reserve ?? 12000, used: u?.used ?? 0, backfillUsed: u?.backfillUsed ?? 0 };
}

// Seconds until the D1 daily quota resets (00:00 UTC).
export const secondsToUtcMidnight = () => {
  const now = new Date();
  return Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000);
};

export class BudgetExceeded extends Error {
  retryAfterSec: number;
  constructor(message: string) { super(message); this.retryAfterSec = secondsToUtcMidnight(); }
}

// Writes rows with de-duplication and the daily budget. `kind` = 'live' may use the whole budget;
// 'backfill' may only use budget − live reserve, so history loading never starves live data.
export async function ingestRows(
  env: Env,
  spec: TableSpec,
  rows: Record<string, unknown>[],
  meta: { source: string; kind: 'live' | 'backfill' },
): Promise<{ received: number; written: number; skippedDuplicates: number }> {
  const unique = dedupeByKey(rows, spec.key);
  if (!unique.length) return { received: rows.length, written: 0, skippedDuplicates: rows.length };

  const b = await budgetState(env);
  const limit = meta.kind === 'live' ? b.budget : Math.max(0, b.budget - b.reserve);
  // Worst case every row is new; refuse up front rather than half-write a batch.
  if (b.used + unique.length > limit) {
    await env.DB.prepare('INSERT INTO write_usage (day, rejected_batches) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET rejected_batches = rejected_batches + 1').bind(utcDay()).run();
    throw new BudgetExceeded(`daily ${meta.kind} write budget reached (${b.used}/${limit} rows used today, batch of ${unique.length})`);
  }

  const perStmt = Math.max(1, Math.floor(MAX_PARAMS / spec.columns.length));
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < unique.length; i += perStmt) {
    const chunk = unique.slice(i, i + perStmt);
    statements.push(env.DB.prepare(upsertSql(spec, chunk.length)).bind(...chunk.flatMap(r => spec.columns.map(c => (r[c] === undefined ? null : r[c])))));
  }

  try {
    const results = await batchWithRetry(env, statements);
    // Budget in billed writes: D1's rows_written counts table AND index rows (falls back to changes locally).
    const written = results.reduce((n: number, r: D1Result) => n + (r.meta?.changes ?? 0), 0);
    const billed = results.reduce((n: number, r: D1Result) => n + ((r.meta as { rows_written?: number })?.rows_written ?? r.meta?.changes ?? 0), 0);
    await env.DB.prepare(
      'INSERT INTO write_usage (day, rows_written, backfill_rows) VALUES (?1, ?2, ?3) ON CONFLICT(day) DO UPDATE SET rows_written = rows_written + ?2, backfill_rows = backfill_rows + ?3',
    ).bind(utcDay(), billed, meta.kind === 'backfill' ? billed : 0).run();
    // EOD chain days whose rows changed must be recomputed by engine/chain-daily.ts.
    if (spec.table === 'chain_snapshots_eod' && written > 0) {
      await invalidateChainDays(env, unique.map(r => ({ underlying: String(r.underlying), trade_date: String(r.trade_date) })))
        .catch(e => console.error('chain_eod_daily_cache invalidation failed', (e as Error).message));
    }
    await logOp(env, {
      table: spec.table, op: 'UPSERT', count: written, status: 'SUCCESS', source: meta.source,
      reason: `${rows.length} received, ${unique.length} unique, ${written} new/changed, ${rows.length - written} duplicates skipped, ${billed} billed row writes`,
    });
    return { received: rows.length, written, skippedDuplicates: rows.length - written };
  } catch (err) {
    if (isD1DailyLimit(err)) throw new BudgetExceeded('Cloudflare D1 daily write limit reached for the account (resets 00:00 UTC / 05:30 IST)');
    await logOp(env, { table: spec.table, op: 'UPSERT', count: 0, status: 'FAILED', source: meta.source, reason: errorDetail(env, err) });
    throw err;
  }
}

// --- Dataset specs (natural keys match the PRIMARY KEY / UNIQUE indexes in migrations) ---

export const SPECS = {
  candlesDaily: {
    table: 'hist_candles_daily', key: ['symbol', 'date'],
    columns: ['symbol', 'date', 'open', 'high', 'low', 'close', 'volume', 'oi', 'source'],
    // Broker daily candles are authoritative for indices; Bhavcopy fills futures series.
    sourceRank: { angelone: 3, kite: 3, upstox: 3, bhavcopy: 2 },
  },
  candles1m: {
    table: 'hist_candles_1m', key: ['symbol', 'ts'],
    columns: ['symbol', 'ts', 'open', 'high', 'low', 'close', 'volume', 'oi', 'source'],
    // Historical API candles are final; candles rolled up from live ticks are provisional and never overwrite them.
    sourceRank: { angelone: 3, kite: 3, upstox: 3, 'angelone-live': 2, 'kite-live': 2, 'upstox-live': 2 },
  },
  chainEod: {
    table: 'chain_snapshots_eod', key: ['underlying', 'trade_date', 'expiry', 'strike', 'option_type'],
    columns: ['underlying', 'trade_date', 'expiry', 'strike', 'option_type', 'open', 'high', 'low', 'close', 'settle', 'volume', 'oi', 'chg_oi', 'underlying_price', 'source_format'],
  },
  chainIntraday: {
    table: 'chain_snapshots_intraday', key: ['underlying', 'ts', 'expiry', 'strike', 'option_type'],
    columns: ['underlying', 'ts', 'expiry', 'strike', 'option_type', 'ltp', 'volume', 'oi', 'bid', 'ask', 'iv', 'underlying_price'],
  },
  globalQuotes: {
    table: 'global_macro_quotes', key: ['instrument', 'ts'],
    columns: ['instrument', 'ts', 'price', 'prev_close', 'change_pct', 'source'],
    // API data beats scraped data for the same 15-minute slot.
    sourceRank: { alphavantage: 3, playwright: 1 },
  },
  calendar: {
    // id = source-native event id (Investing.com row id, or a hash for ForexFactory); event_key mirrors it.
    // Actual values arrive after release, so a re-sent event writes only when actual/forecast/time changed.
    table: 'macro_calendar_events', key: ['id'],
    columns: ['id', 'event_time', 'country', 'title', 'importance', 'actual', 'forecast', 'previous', 'source', 'event_key'],
  },
} satisfies Record<string, TableSpec>;
