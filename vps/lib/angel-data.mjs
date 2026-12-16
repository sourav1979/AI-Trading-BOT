// Angel One market-data helpers shared by the backfill and live daemons: cached daily login, instrument master,
// historical candles and full quotes. Read-only — no order endpoints are used here.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { AngelSession } from '../gateway/angel.mjs';
import { signedPost } from './worker-client.mjs';

const CACHE_DIR = new URL('../.cache/', import.meta.url);
const SCRIP_MASTER = 'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json';
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const istNow = () => new Date(Date.now() + 5.5 * 3600_000); // use getUTC* on this for IST fields
export const istDate = (d = istNow()) => d.toISOString().slice(0, 10);
export const istMinutes = (d = istNow()) => d.getUTCHours() * 60 + d.getUTCMinutes();

// One login per process per day; re-login on auth errors.
let session = null;
let sessionDay = null;
export async function angel(cfg) {
  if (session && sessionDay === istDate()) return session;
  const active = await signedPost(cfg, '/api/ingest/broker-session', {});
  if (active.broker !== 'angelone') throw new Error(`active broker is ${active.broker}; these daemons currently support Angel One`);
  const s = new AngelSession(active.credentials);
  await s.login();
  session = s;
  sessionDay = istDate();
  return s;
}
export function dropSession() { session = null; }

// Serialized cross-process spacing for Angel One's historical API (atb-live and atb-backfill share one API key/IP).
const HIST_LOCK = new URL('hist.lock', CACHE_DIR);
const HIST_NEXT = new URL('hist-next.txt', CACHE_DIR);
const HIST_MIN_GAP_MS = 1200;
const HIST_RATE_COOLDOWN_MS = 15_000;
let lastHist = 0;

async function withHistoricalSlot(fn) {
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
  const lockDeadline = Date.now() + 120_000;
  for (;;) {
    try { mkdirSync(HIST_LOCK); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - statSync(HIST_LOCK).mtimeMs > 90_000) rmSync(HIST_LOCK, { recursive: true, force: true }); } catch {}
      if (Date.now() >= lockDeadline) throw new Error('timed out waiting for Angel historical API lock');
      await sleep(150);
    }
  }
  try {
    let sharedNext = 0;
    try { sharedNext = Number(readFileSync(HIST_NEXT, 'utf8')) || 0; } catch {}
    const wait = Math.max(lastHist, sharedNext) - Date.now();
    if (wait > 0) await sleep(wait);
    const out = await fn();
    lastHist = Date.now() + HIST_MIN_GAP_MS;
    try { writeFileSync(HIST_NEXT, String(lastHist)); } catch {}
    return out;
  } catch (e) {
    const gap = /exceeding access rate/i.test(e.message) ? HIST_RATE_COOLDOWN_MS : HIST_MIN_GAP_MS;
    lastHist = Date.now() + gap;
    try { writeFileSync(HIST_NEXT, String(lastHist)); } catch {}
    throw e;
  } finally {
    try { rmSync(HIST_LOCK, { recursive: true, force: true }); } catch {}
  }
}

const fmt = d => `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}`; // inputs are already IST-shifted

// Returns [[iso ts, o, h, l, c, v], ...] with ts as given by Angel (IST, +05:30).
// Fetch historical OHLCV candles from Angel One. Throws on HTTP/API errors except "no data" (AB1004).
export async function candles(cfg, { exchange, token, interval, fromIst, toIst }) {
  const s = await angel(cfg);
  return withHistoricalSlot(async () => {
    try {
      return (await s.call('POST', '/rest/secure/angelbroking/historical/v1/getCandleData', { exchange, symboltoken: token, interval, fromdate: fmt(fromIst), todate: fmt(toIst) })) ?? [];
    } catch (e) {
      if (/AG8001|Invalid Token|401/i.test(e.message)) dropSession();
      if (/AB1004|No Data|no data/i.test(e.message)) return [];
      throw e;
    }
  });
}

// Full quotes for up to 50 tokens per call (LTP, OHLC, day volume, OI, best bid/ask).
export async function quotesFull(cfg, exchangeTokens) {
  const s = await angel(cfg);
  const out = [];
  for (const [exchange, tokens] of Object.entries(exchangeTokens)) {
    for (let i = 0; i < tokens.length; i += 50) {
      const d = await s.call('POST', '/rest/secure/angelbroking/market/v1/quote/', { mode: 'FULL', exchangeTokens: { [exchange]: tokens.slice(i, i + 50) } });
      out.push(...(d?.fetched ?? []));
    }
  }
  return out;
}

// Instrument master, cached on disk once per day.
let master = null;
let masterDay = null;
export async function scripMaster() {
  const today = istDate();
  if (master && masterDay === today) return master;
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
  const file = new URL(`scrip-${today}.json`, CACHE_DIR);
  if (existsSync(file)) master = JSON.parse(readFileSync(file, 'utf8'));
  else {
    const r = await fetch(SCRIP_MASTER, { signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`scrip master HTTP ${r.status}`);
    master = await r.json();
    writeFileSync(file, JSON.stringify(master));
  }
  masterDay = today;
  return master;
}

// Angel expiry strings look like "27OCT2026".
const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
export function parseExpiry(e) {
  const m = /^(\d{2})([A-Z]{3})(\d{4})$/.exec(e ?? '');
  return m ? new Date(Date.UTC(Number(m[3]), MONTHS[m[2]], Number(m[1]))) : null;
}
export const isoDay = d => d.toISOString().slice(0, 10);

// NIFTY heavyweights for the breadth check. Keep in sync with HEAVYWEIGHTS in worker/src/engine/intel.ts.
export const HEAVYWEIGHT_SYMBOLS = ['HDFCBANK', 'RELIANCE', 'ICICIBANK', 'INFY', 'TCS'];

// Resolves index tokens, heavyweight equity tokens, near-month futures and option contracts for NIFTY / BANKNIFTY.
export async function instruments() {
  const m = await scripMaster();
  const today = new Date(`${istDate()}T00:00:00Z`);
  const idx = name => m.find(x => x.exch_seg === 'NSE' && x.instrumenttype === 'AMXIDX' && x.name.toUpperCase() === name)?.token;
  const stocks = Object.fromEntries(HEAVYWEIGHT_SYMBOLS.map(s => [s, m.find(x => x.exch_seg === 'NSE' && x.symbol === `${s}-EQ`)?.token]));
  const out = { index: { NIFTY: idx('NIFTY'), BANKNIFTY: idx('BANKNIFTY'), INDIAVIX: idx('INDIA VIX') }, stocks, fut: {}, options: {}, config: [] };
  for (const und of ['NIFTY', 'BANKNIFTY']) {
    const futs = m.filter(x => x.exch_seg === 'NFO' && x.instrumenttype === 'FUTIDX' && x.name === und && parseExpiry(x.expiry) >= today)
      .sort((a, b) => parseExpiry(a.expiry) - parseExpiry(b.expiry));
    out.fut[und] = futs[0] ? { token: futs[0].token, symbol: futs[0].symbol, expiry: isoDay(parseExpiry(futs[0].expiry)) } : null;
    const opts = m.filter(x => x.exch_seg === 'NFO' && x.instrumenttype === 'OPTIDX' && x.name === und && parseExpiry(x.expiry) >= today);
    const expiries = [...new Set(opts.map(o => isoDay(parseExpiry(o.expiry))))].sort();
    // Angel strikes are in paise (×100).
    const list = opts.map(o => ({ token: o.token, symbol: o.symbol, expiry: isoDay(parseExpiry(o.expiry)), strike: Number(o.strike) / 100, type: o.symbol.endsWith('CE') ? 'CE' : 'PE', lot: Number(o.lotsize) }));
    out.options[und] = { expiries, list };
    const strikes = [...new Set(list.filter(o => o.expiry === expiries[0]).map(o => o.strike))].sort((a, b) => a - b);
    const gaps = strikes.slice(1).map((s, i) => s - strikes[i]).filter(g => g > 0);
    const step = gaps.length ? gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : null; // median gap
    if (list[0]?.lot && step) out.config.push({ underlying: und, lot_size: list[0].lot, strike_step: step });
  }
  return out;
}

// Posts rows to the Worker in chunks. Throws BudgetPause when the daily write budget is reached.
export class BudgetPause extends Error {
  constructor(retryAfterSec) { super(`write budget reached; resume in ${Math.round(retryAfterSec / 60)} min`); this.retryAfterSec = retryAfterSec; }
}
// Network errors and HTTP 5xx (e.g. a transient D1 "Network connection lost") are retried with backoff; rows are
// upserted, so resending a batch is harmless. 4xx (incl. the 429 budget pause) is returned to the caller at once.
async function postWithRetry(cfg, path, payload, attempts = 4) {
  for (let i = 1; ; i++) {
    try {
      return await signedPost(cfg, path, payload, 60_000);
    } catch (e) {
      const status = Number(/HTTP (\d{3})/.exec(e.message)?.[1]);
      if (i >= attempts || (status && status < 500)) throw e;
      await new Promise(r => setTimeout(r, 5_000 * 2 ** (i - 1)));
    }
  }
}

export async function postRows(cfg, dataset, rows, kind, source) {
  let written = 0;
  let skipped = 0;
  for (let i = 0; i < rows.length; i += 2000) {
    try {
      const r = await postWithRetry(cfg, `/api/ingest/rows/${dataset}`, { rows: rows.slice(i, i + 2000), kind, source });
      written += r.written;
      skipped += r.skippedDuplicates + (r.rejectedInvalid ?? 0);
    } catch (e) {
      const m = /HTTP 429: (.*)$/s.exec(e.message);
      if (m) { let retry = 3600; try { retry = JSON.parse(m[1]).retryAfterSec ?? 3600; } catch { /* default */ } throw new BudgetPause(retry); }
      throw e;
    }
  }
  return { written, skipped };
}

export const heartbeat = (cfg, daemon, status, detail) => signedPost(cfg, '/api/ingest/heartbeat', { daemon, status, detail }).catch(() => {});
export const checkpointsDone = async (cfg, job, parts) => new Set((await signedPost(cfg, '/api/ingest/checkpoints/query', { job, parts })).done);
export const checkpoint = (cfg, job, part, status, rows, detail) => signedPost(cfg, '/api/ingest/checkpoints', { job, part, status, rows, detail });
export const ingestConfig = cfg => signedPost(cfg, '/api/ingest/config', {});
