// Free-plan read optimisations (migration 0062): the per-day EOD chain cache and the latest-quote loose index scan must
// return exactly what the original whole-table queries returned. Real migrations, node:sqlite.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../src/lib/db', () => ({
  write: async (env, _meta, stmts) => env.DB.batch(Array.isArray(stmts) ? stmts : [stmts]),
}));

const { chainDaily, invalidateChainDays } = await import('../src/engine/chain-daily');
const { latestQuotesSql } = await import('../src/lib/market-reads');

const { DatabaseSync } = globalThis.process.getBuiltinModule('node:sqlite');
const root = resolve(globalThis.process.cwd(), '..', 'migrations');
const SCHEMA = `
CREATE TABLE chain_snapshots_eod (underlying TEXT NOT NULL, trade_date TEXT NOT NULL, expiry TEXT NOT NULL, strike REAL NOT NULL,
  option_type TEXT NOT NULL, open REAL, high REAL, low REAL, close REAL, settle REAL, volume INTEGER, oi INTEGER, chg_oi INTEGER,
  underlying_price REAL, source_format TEXT NOT NULL, PRIMARY KEY (underlying, trade_date, expiry, strike, option_type)) WITHOUT ROWID;
CREATE TABLE global_macro_quotes (instrument TEXT NOT NULL, ts TEXT NOT NULL, price REAL NOT NULL, prev_close REAL, change_pct REAL,
  source TEXT NOT NULL, PRIMARY KEY (instrument, ts)) WITHOUT ROWID;
` + readFileSync(resolve(root, '0062_free_tier_hot_reads.sql'), 'utf8').match(/CREATE TABLE IF NOT EXISTS chain_eod_daily_cache[\s\S]*?WITHOUT ROWID;/)[0];

let reads = 0;
function d1(db) {
  const stmt = (sql, args) => ({
    bind: (...a) => stmt(sql, a),
    run: async () => { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: Number(r.changes) } }; },
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => { reads++; return { results: db.prepare(sql).all(...args) }; },
    exec: () => db.prepare(sql).run(...args),
  });
  return { prepare: sql => stmt(sql, []), batch: async list => list.map(s => ({ success: true, meta: { changes: Number(s.exec().changes) } })) };
}

// The three queries exactly as routes/predictor.ts ran them before the cache.
function original(db, from) {
  const near = db.prepare(`WITH n AS (SELECT trade_date, MIN(expiry) AS e FROM chain_snapshots_eod WHERE underlying = 'NIFTY' AND trade_date > ?1 AND expiry >= trade_date GROUP BY trade_date)
      SELECT c.trade_date, n.e AS expiry, MAX(c.underlying_price) AS underlying_price,
        SUM(CASE WHEN c.option_type = 'CE' THEN c.oi END) AS ce_oi, SUM(CASE WHEN c.option_type = 'PE' THEN c.oi END) AS pe_oi,
        SUM(CASE WHEN c.option_type = 'CE' THEN c.chg_oi END) AS ce_chg_oi, SUM(CASE WHEN c.option_type = 'PE' THEN c.chg_oi END) AS pe_chg_oi,
        SUM(CASE WHEN c.option_type = 'CE' THEN c.volume END) AS ce_vol, SUM(CASE WHEN c.option_type = 'PE' THEN c.volume END) AS pe_vol
      FROM chain_snapshots_eod c JOIN n ON n.trade_date = c.trade_date AND n.e = c.expiry WHERE c.underlying = 'NIFTY' GROUP BY c.trade_date ORDER BY c.trade_date LIMIT 2000`).all(from);
  const all = db.prepare(`SELECT trade_date, SUM(CASE WHEN option_type = 'CE' THEN oi END) AS ce_oi_all, SUM(CASE WHEN option_type = 'PE' THEN oi END) AS pe_oi_all
      FROM chain_snapshots_eod WHERE underlying = 'NIFTY' AND trade_date > ?1 GROUP BY trade_date ORDER BY trade_date LIMIT 2000`).all(from);
  const atm = db.prepare(`WITH n AS (SELECT trade_date, MIN(expiry) AS e, MAX(underlying_price) AS u FROM chain_snapshots_eod WHERE underlying = 'NIFTY' AND trade_date > ?1 AND expiry >= trade_date GROUP BY trade_date)
      SELECT c.trade_date, c.strike, c.option_type, c.settle, c.close FROM chain_snapshots_eod c JOIN n ON n.trade_date = c.trade_date AND n.e = c.expiry
      WHERE c.underlying = 'NIFTY' AND n.u IS NOT NULL AND ABS(c.strike - n.u) <= 150 ORDER BY c.trade_date LIMIT 20000`).all(from);
  return { near, all, atm };
}

const plain = r => JSON.parse(JSON.stringify(r));
// Row order inside one day is not fixed by the original ORDER BY, so atm legs are compared sorted.
const norm = r => ({ ...plain(r), atm: plain(r.atm).sort((a, b) => (a.trade_date + a.option_type + a.strike).localeCompare(b.trade_date + b.option_type + b.strike)) });

const ins = (db, row) => db.prepare(`INSERT OR REPLACE INTO chain_snapshots_eod (underlying, trade_date, expiry, strike, option_type, settle, close, volume, oi, chg_oi, underlying_price, source_format)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'udiff')`).run(...row);

function seed(db) {
  const days = ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-16'];
  days.forEach((d, i) => {
    const u = 24000 + i * 40;
    for (const expiry of ['2026-11-11', '2026-11-18', '2026-11-25']) {
      if (expiry < d && expiry !== '2026-11-11') continue;
      for (let k = 23700; k <= 24300; k += 50) for (const t of ['CE', 'PE']) {
        ins(db, ['NIFTY', d, expiry, k, t, 100 + i + k / 1000, 99 + i, 1000 + k % 7, 5000 + i * 10 + k % 13, i - 2, u]);
      }
    }
  });
  // Another underlying must never leak into NIFTY's aggregates.
  ins(db, ['BANKNIFTY', '2026-11-12', '2026-11-18', 52000, 'CE', 1, 1, 1, 1, 1, 52000]);
  // A day whose only expiry is already past: no nearest-expiry row, but it still has an all-expiry row.
  ins(db, ['NIFTY', '2026-11-17', '2026-11-11', 24000, 'CE', 1, 1, 1, 7, 0, 24100]);
}

let db, env;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  seed(db);
  env = { DB: d1(db) };
  reads = 0;
});

describe('per-day EOD chain cache', () => {
  for (const since of ['0000-00-00', '2026-11-11', '2026-11-16', '2026-11-30']) {
    it(`matches the original queries cold and warm (since ${since})`, async () => {
      const want = norm(original(db, since));
      expect(norm(await chainDaily(env, since))).toEqual(want);
      expect(norm(await chainDaily(env, since))).toEqual(want);
    });
  }

  it('serves settled days from the cache without re-reading chain rows', async () => {
    await chainDaily(env, '0000-00-00');
    reads = 0;
    await chainDaily(env, '0000-00-00');
    expect(reads).toBe(2); // the day list and the cache rows only
  });

  it('recomputes a day after its rows change and are invalidated', async () => {
    await chainDaily(env, '0000-00-00');
    ins(db, ['NIFTY', '2026-11-12', '2026-11-18', 24050, 'CE', 1, 1, 1, 999999, 0, 24080]);
    await invalidateChainDays(env, [{ underlying: 'NIFTY', trade_date: '2026-11-12' }]);
    expect(norm(await chainDaily(env, '0000-00-00'))).toEqual(norm(original(db, '0000-00-00')));
  });

  it('fills only the missing days when part of the window is cached', async () => {
    await chainDaily(env, '2026-11-12');
    expect(norm(await chainDaily(env, '0000-00-00'))).toEqual(norm(original(db, '0000-00-00')));
  });
});

describe('latest quote per instrument (loose index scan)', () => {
  beforeEach(() => {
    const q = db.prepare('INSERT INTO global_macro_quotes (instrument, ts, price, prev_close, change_pct, source) VALUES (?, ?, ?, ?, ?, ?)');
    for (const inst of ['DJI', 'SPX', 'WTI', 'DXY']) for (let h = 0; h < 30; h++) q.run(inst, `2026-11-${String(10 + (h % 10)).padStart(2, '0')}T${String(h % 24).padStart(2, '0')}:00:00Z`, 100 + h, 99, 0.1 * h, 'alphavantage');
  });

  it('matches the GROUP BY query', () => {
    const want = db.prepare(`SELECT q.* FROM global_macro_quotes q JOIN (SELECT instrument, MAX(ts) AS ts FROM global_macro_quotes GROUP BY instrument) l
      ON l.instrument = q.instrument AND l.ts = q.ts ORDER BY q.instrument`).all();
    expect(plain(db.prepare(latestQuotesSql('q.*')).all())).toEqual(plain(want));
  });

  it('matches the ranged GROUP BY query, leaving out instruments with no quote in range', () => {
    db.prepare("INSERT INTO global_macro_quotes VALUES ('N225', '2026-10-01T00:00:00Z', 1, 1, 0, 'playwright')").run();
    const [start, end] = ['2026-11-12T00:00:00Z', '2026-11-14T00:00:00Z'];
    const want = db.prepare(`SELECT q.instrument, q.price, q.change_pct FROM global_macro_quotes q
      JOIN (SELECT instrument, MAX(ts) AS ts FROM global_macro_quotes WHERE ts >= ? AND ts < ? GROUP BY instrument) l
      ON l.instrument = q.instrument AND l.ts = q.ts ORDER BY q.instrument`).all(start, end);
    expect(plain(db.prepare(latestQuotesSql('q.instrument, q.price, q.change_pct', true)).all(start, end))).toEqual(plain(want));
  });

  it('returns nothing for an empty table', () => {
    db.exec('DELETE FROM global_macro_quotes');
    expect(db.prepare(latestQuotesSql('q.*')).all()).toEqual([]);
  });
});
