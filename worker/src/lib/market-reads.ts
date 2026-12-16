// Shared D1 reads that several jobs made with the same SQL (orchestration step 7: remove duplicate reads). Each helper runs
// one query; callers keep their own logic.
import type { Env } from '../env';

export interface LatestQuote { instrument: string; price: number; change_pct: number | null; ts: string; source: string }

// The latest global_macro_quotes row per instrument, as a loose index scan on the (instrument, ts) primary key.
// `GROUP BY instrument` with MAX(ts) read the whole table (about 16k rows per call). This walks the distinct instruments
// with one seek each, so a call reads a few rows per instrument. `range` adds `ts >= ?1 AND ts < ?2` to the MAX lookup;
// instruments with no quote in the range are left out, as before. Yields columns `instrument` (alias i) and `ts`.
export function latestQuoteKeysSql(range = false): string {
  return `WITH RECURSIVE i(instrument) AS (
      SELECT MIN(instrument) FROM global_macro_quotes
      UNION ALL
      SELECT (SELECT MIN(instrument) FROM global_macro_quotes WHERE instrument > i.instrument) FROM i WHERE i.instrument IS NOT NULL
    ), l AS (
      SELECT i.instrument, (SELECT MAX(ts) FROM global_macro_quotes WHERE instrument = i.instrument${range ? ' AND ts >= ?1 AND ts < ?2' : ''}) AS ts
      FROM i WHERE i.instrument IS NOT NULL
    )`;
}

// Selects `cols` (qualified with `q.`) from the latest quote per instrument, ordered by instrument.
export function latestQuotesSql(cols: string, range = false): string {
  return `${latestQuoteKeysSql(range)}
    SELECT ${cols} FROM l JOIN global_macro_quotes q ON q.instrument = l.instrument AND q.ts = l.ts ORDER BY q.instrument`;
}

// The latest quote per instrument (global markets).
export function latestGlobalQuotes(env: Pick<Env, 'DB'>) {
  return env.DB.prepare(latestQuotesSql('q.instrument, q.price, q.change_pct, q.ts, q.source')).all<LatestQuote>();
}

// Timestamp of the latest NIFTY 1-minute bar, or null when there is none.
export async function latestNiftyBarTs(env: Pick<Env, 'DB'>): Promise<string | null> {
  const r = await env.DB.prepare("SELECT MAX(ts) AS ts FROM hist_candles_1m WHERE symbol = 'NIFTY'").first<{ ts: string | null }>();
  return r?.ts ?? null;
}
