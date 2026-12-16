// Backfill daemon (PM2: atb-backfill). Loads history into D1 without duplicates:
//  • every part (symbol+window or trading day) is checkpointed; DONE/EMPTY parts are never fetched again
//  • the Worker upserts by natural key, so re-sent rows cost 0 writes
//  • it pauses until the daily write budget resets when the Worker answers 429
// Jobs are switched on/off from the dashboard (Data & DB Logs → Ingestion).
import { loadConfig, signedPost } from '../lib/worker-client.mjs';
import { BudgetPause, candles, checkpoint, checkpointsDone, heartbeat, ingestConfig, instruments, istDate, istNow, postRows } from '../lib/angel-data.mjs';
import { downloadBhavcopy, extract } from './bhavcopy.mjs';

const cfg = loadConfig();
const DAEMON = 'atb-backfill';
const CYCLE_MS = 30 * 60_000;
const YEARS = 5;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

const daysAgo = n => { const d = istNow(); d.setUTCDate(d.getUTCDate() - n); return d; };
const at = (d, hh, mm) => { const x = new Date(d); x.setUTCHours(hh, mm, 0, 0); return x; };
const ymd = d => d.toISOString().slice(0, 10);

const dailyRow = (symbol, c, source) => ({ symbol, date: String(c[0]).slice(0, 10), open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] ?? null, oi: null, source });
const minuteRow = (symbol, c, source) => ({ symbol, ts: String(c[0]), open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] ?? null, oi: null, source });

async function dailyJob(inst) {
  const job = 'angel.daily';
  const symbols = Object.entries(inst.index).filter(([, t]) => t);
  const done = await checkpointsDone(cfg, job, symbols.map(([s]) => `${s}:${YEARS}y`));
  for (const [sym, token] of symbols) {
    const full = !done.has(`${sym}:${YEARS}y`);
    // First run loads 5 years in one request; later runs only top up the last 15 days (duplicates cost nothing).
    const from = full ? daysAgo(YEARS * 365) : daysAgo(15);
    const rows = (await candles(cfg, { exchange: 'NSE', token, interval: 'ONE_DAY', fromIst: at(from, 9, 15), toIst: at(istNow(), 15, 30) })).map(c => dailyRow(sym, c, 'angelone'));
    const r = await postRows(cfg, 'candles-daily', rows, full ? 'backfill' : 'live', 'angelone');
    if (full) await checkpoint(cfg, job, `${sym}:${YEARS}y`, rows.length ? 'DONE' : 'EMPTY', r.written, `${rows.length} candles`);
    log(`daily ${sym}: ${rows.length} fetched, ${r.written} written, ${r.skipped} duplicates skipped`);
  }
}

// 1-minute history in 30-day windows (Angel's per-request limit), newest first.
async function minuteJob(inst) {
  const job = 'angel.1m';
  const windows = [];
  for (let end = 0; end < YEARS * 365; end += 30) windows.push({ end, start: Math.min(end + 29, YEARS * 365) });
  for (const [sym, token] of Object.entries(inst.index).filter(([, t]) => t)) {
    const parts = windows.map(w => `${sym}:${ymd(daysAgo(w.start))}`);
    const done = await checkpointsDone(cfg, job, parts);
    for (const [i, w] of windows.entries()) {
      const part = parts[i];
      const current = w.end === 0; // window containing today is refreshed every cycle, never checkpointed
      if (!current && done.has(part)) continue;
      const rows = (await candles(cfg, { exchange: 'NSE', token, interval: 'ONE_MINUTE', fromIst: at(daysAgo(w.start), 9, 15), toIst: at(daysAgo(w.end), 15, 30) })).map(c => minuteRow(sym, c, 'angelone'));
      const r = await postRows(cfg, 'candles-1m', rows, 'backfill', 'angelone');
      if (!current) await checkpoint(cfg, job, part, rows.length ? 'DONE' : 'EMPTY', r.written, `${rows.length} candles`);
      log(`1m ${part}: ${rows.length} fetched, ${r.written} written`);
    }
  }
  // Near-month futures (volume for VWAP / volume profile): only the live contract has history, ~last 60 days.
  for (const [und, f] of Object.entries(inst.fut).filter(([, f]) => f)) {
    for (const [from, to] of [[59, 30], [29, 0]]) {
      const rows = (await candles(cfg, { exchange: 'NFO', token: f.token, interval: 'ONE_MINUTE', fromIst: at(daysAgo(from), 9, 15), toIst: at(daysAgo(to), 15, 30) })).map(c => minuteRow(`${und}_FUT1`, c, 'angelone'));
      const r = await postRows(cfg, 'candles-1m', rows, 'backfill', 'angelone');
      log(`1m ${und}_FUT1 (${f.symbol}) ${from}-${to}d: ${rows.length} fetched, ${r.written} written`);
    }
  }
}

// Official NSE F&O Bhavcopy, one trading day at a time, newest first. Polite pacing: one file every 2 s.
async function bhavcopyJob() {
  const job = 'nse.bhavcopy';
  const dates = [];
  for (let n = 0; n <= YEARS * 365; n++) {
    const d = daysAgo(n);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) dates.push(ymd(d));
  }
  const done = await checkpointsDone(cfg, job, dates);
  for (const date of dates) {
    if (done.has(date)) continue;
    const today = istDate();
    if (date === today && istNow().getUTCHours() * 60 + istNow().getUTCMinutes() < 18 * 60 + 30) continue; // published after ~18:30 IST
    await sleep(2000);
    const file = await downloadBhavcopy(date);
    if (!file) {
      // Missing files are holidays — but the last few days may simply not be published yet.
      if ((Date.parse(today) - Date.parse(date)) / 86400_000 > 3) await checkpoint(cfg, job, date, 'EMPTY', 0, 'no file (holiday)');
      continue;
    }
    const { chainRows, futRows } = extract(file.csv, file.format, date);
    const a = await postRows(cfg, 'chain-eod', chainRows, 'backfill', 'bhavcopy');
    const b = await postRows(cfg, 'candles-daily', futRows, 'backfill', 'bhavcopy');
    await checkpoint(cfg, job, date, chainRows.length ? 'DONE' : 'EMPTY', a.written + b.written, `${file.format}: ${chainRows.length} chain rows, ${futRows.length} futures rows`);
    log(`bhavcopy ${date} (${file.format}): ${chainRows.length} chain + ${futRows.length} fut rows, ${a.written + b.written} written`);
  }
}

async function cycle() {
  const { settings: s } = await ingestConfig(cfg);
  const inst = await instruments();
  if (inst.config.length) await signedPost(cfg, '/api/ingest/market-config', { rows: inst.config });
  const steps = [
    // Smallest and most useful first: option-chain history (~300k rows) before 1-minute history (~1.4M rows).
    ['daily candles', s.backfill_daily_enabled, () => dailyJob(inst)],
    ['bhavcopy option chains', s.backfill_bhavcopy_enabled, () => bhavcopyJob()],
    ['1-minute candles', s.backfill_1m_enabled, () => minuteJob(inst)],
  ];
  for (const [name, enabled, run] of steps) {
    if (!enabled) continue;
    try {
      await run();
    } catch (e) {
      if (e instanceof BudgetPause) throw e;
      log(`${name} failed: ${e.message}`);
      await heartbeat(cfg, DAEMON, 'ERROR', `${name}: ${e.message}`.slice(0, 400));
    }
  }
}

log(`${DAEMON} started → ${cfg.workerUrl}`);
for (;;) {
  try {
    await heartbeat(cfg, DAEMON, 'RUNNING');
    await cycle();
    await heartbeat(cfg, DAEMON, 'OK', 'cycle complete');
    await sleep(CYCLE_MS);
  } catch (e) {
    if (e instanceof BudgetPause) {
      log(e.message);
      // Keep checking in while paused (every 30 min), or System Health reports the daemon as dead.
      const until = Date.now() + Math.min(e.retryAfterSec * 1000 + 60_000, 24 * 3600_000);
      while (Date.now() < until) {
        await heartbeat(cfg, DAEMON, 'PAUSED', `${e.message.replace(/; resume in \d+ min/, '')}; resume in ${Math.round((until - Date.now()) / 60_000)} min`);
        await sleep(Math.min(30 * 60_000, until - Date.now()));
      }
    } else {
      log(`cycle error: ${e.message}`);
      await heartbeat(cfg, DAEMON, 'ERROR', e.message.slice(0, 400));
      await sleep(5 * 60_000);
    }
  }
}
