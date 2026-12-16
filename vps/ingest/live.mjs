// Live market daemon (PM2: atb-live). During the NSE F&O session (09:15–15:40 IST, Mon–Fri, except NSE trading
// holidays — calendar from the Worker, synced daily from NSE's holiday master by this daemon):
//  • polls full quotes every 3 s for NIFTY, BANKNIFTY, INDIA VIX and the near-month futures, and rolls them into
//    1-minute OHLCV candles (source 'angelone-live', posted when each minute closes)
//  • snapshots the option chain (ATM ±10 strikes): nearest expiry every 5 min, next expiry every 15 min
//  • pushes every poll's latest price, forming 1-minute candle and day open/high/low to the Worker as live ticks
//    (held in a Durable Object, not D1) so the chart, the engine, the AI models and the local engine are never a minute behind
//  • after 15:45 replaces the provisional candles with Angel's official 1-minute candles (higher-ranked source);
//    unchanged candles cost no writes.
// Candle timestamps use Angel's historical format ("2026-10-12T09:15:00+05:30") so both sources share one key.
import { loadConfig, signedPost } from '../lib/worker-client.mjs';
import { syncHolidays } from '../lib/nse-holidays.mjs';
import { BudgetPause, candles, heartbeat, ingestConfig, instruments, istDate, istMinutes, istNow, postRows, quotesFull } from '../lib/angel-data.mjs';

const cfg = loadConfig();
const DAEMON = 'atb-live';
const POLL_MS = 3000;
// Defaults match lib/market.ts in the Worker; /api/ingest/config sends the live values (NSE moved the close to 15:40 on 3 Aug 2026).
let OPEN = 9 * 60 + 15, CLOSE = 15 * 60 + 40;
// Index values (NIFTY, BANKNIFTY, INDIA VIX) come from the cash market, which still ends at 15:30; only F&O runs to
// 15:40. Past this, live index bars would be flat fakes that the official-candle reconcile never overwrites.
const CASH_CLOSE = 15 * 60 + 30;
const RECONCILE_AFTER = 5; // minutes after the close
const STEP = { NIFTY: 50, BANKNIFTY: 100 };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);
async function rateLimitPause(message, durationMs) {
  const until = Date.now() + durationMs;
  while (Date.now() < until) {
    await heartbeat(cfg, DAEMON, 'PAUSED', message.slice(0, 400));
    await sleep(Math.max(1, Math.min(60_000, until - Date.now())));
  }
}

const minuteKey = d => `${d.toISOString().slice(0, 16)}:00+05:30`; // d is IST-shifted
const isWeekday = d => d.getUTCDay() >= 1 && d.getUTCDay() <= 5;

let inst = null;
let instDay = null;
const bars = new Map();      // symbol → { key, open, high, low, close, vol0, volLast }
const lastVolume = new Map(); // symbol → cumulative day volume at the end of the previous bar
let reconciledDay = null;
let holidayDay = null;
let holidaySyncDay = null;
let lastNearSnap = '', lastNextSnap = '';

async function ensureInstruments() {
  if (inst && instDay === istDate()) return;
  inst = await instruments();
  instDay = istDate();
  const missing = Object.entries(inst.stocks ?? {}).filter(([, t]) => !t).map(([s]) => s);
  if (missing.length) log(`heavyweight tokens not in the scrip master (breadth runs without them): ${missing.join(', ')}`);
  bars.clear();
  lastVolume.clear();
}

function symbolsByToken() {
  const m = new Map();
  for (const [s, t] of Object.entries(inst.index)) if (t) m.set(t, { symbol: s, exchange: 'NSE' });
  for (const [s, t] of Object.entries(inst.stocks ?? {})) if (t) m.set(t, { symbol: s, exchange: 'NSE' });
  for (const [u, f] of Object.entries(inst.fut)) if (f) m.set(f.token, { symbol: `${u}_FUT1`, exchange: 'NFO' });
  return m;
}

async function flushBars(upToKey) {
  const done = [];
  for (const [sym, b] of bars) {
    if (b.key >= upToKey) continue;
    const prev = lastVolume.get(sym);
    const vol = b.volLast != null && prev != null ? Math.max(0, b.volLast - prev) : null;
    if (b.volLast != null) lastVolume.set(sym, b.volLast);
    done.push({ symbol: sym, ts: b.key, open: b.open, high: b.high, low: b.low, close: b.close, volume: vol, oi: b.oi ?? null, source: 'angelone-live' });
    bars.delete(sym);
  }
  if (done.length) await postRows(cfg, 'candles-1m', done, 'live', 'angelone-live');
}

async function pollTick(now) {
  const byToken = symbolsByToken();
  const nse = [...byToken].filter(([, v]) => v.exchange === 'NSE').map(([t]) => t);
  const nfo = [...byToken].filter(([, v]) => v.exchange === 'NFO').map(([t]) => t);
  const quotes = await quotesFull(cfg, { NSE: nse, NFO: nfo });
  const key = minuteKey(now);
  await flushBars(key);
  const ticks = [];
  const receivedAt = new Date().toISOString();
  for (const q of quotes) {
    const s = byToken.get(q.symbolToken);
    if (!s || !(q.ltp > 0)) continue;
    if (s.symbol === 'NIFTY' || s.symbol === 'BANKNIFTY') spot[s.symbol] = q.ltp; // ATM for chain snapshots until 15:40
    if (s.exchange === 'NSE' && istMinutes(now) >= CASH_CLOSE) continue;
    if (s.symbol === 'NIFTY_FUT1') trackActivity(now, q.tradeVolume);
    const b = bars.get(s.symbol);
    if (!b || b.key !== key) bars.set(s.symbol, { key, open: q.ltp, high: q.ltp, low: q.ltp, close: q.ltp, volLast: q.tradeVolume ?? null, oi: q.opnInterest ?? null });
    else { b.high = Math.max(b.high, q.ltp); b.low = Math.min(b.low, q.ltp); b.close = q.ltp; b.volLast = q.tradeVolume ?? b.volLast; b.oi = q.opnInterest ?? b.oi; }
    const cur = bars.get(s.symbol);
    ticks.push({ symbol: s.symbol, ltp: q.ltp, receivedAt, minute: { ts: cur.key, open: cur.open, high: cur.high, low: cur.low, close: cur.close },
      day: { open: q.open ?? null, high: q.high ?? null, low: q.low ?? null, prevClose: q.close ?? null }, volume: q.tradeVolume ?? null });
  }
  if (ticks.length) pushTicks(ticks);
  return quotes;
}

// Live ticks go out without blocking the poll loop; a failed push is logged at most once a minute (the next poll
// sends a fresh tick anyway, and the 1-minute candles keep flowing through postRows regardless).
let tickErrAt = 0;
function pushTicks(ticks) {
  signedPost(cfg, '/api/ingest/live-tick', { ticks }, 5000).catch(e => {
    if (Date.now() - tickErrAt > 60_000) { tickErrAt = Date.now(); log(`live tick push failed: ${e.message}`); }
  });
}

const spot = {};

// No-trading-day detection without parsing feed timestamps: after 09:30, if the near-month NIFTY future's
// cumulative traded volume hasn't changed for 5 minutes, the market isn't trading today (holiday).
let activity = { volume: null, since: 0 };
function trackActivity(now, volume) {
  if (volume == null) return;
  if (volume !== activity.volume) { activity = { volume, since: Date.now() }; return; }
  if (istMinutes(now) >= OPEN + 15 && Date.now() - activity.since > 5 * 60_000) {
    holidayDay = istDate();
    log('no trading activity for 5 minutes — treating today as a non-trading day');
  }
}

async function snapshotChain(now, which) {
  const rows = [];
  const ts = minuteKey(now);
  for (const und of ['NIFTY', 'BANKNIFTY']) {
    const o = inst.options[und];
    const expiry = which === 'near' ? o?.expiries[0] : o?.expiries[1];
    if (!expiry || !spot[und]) continue;
    const atm = Math.round(spot[und] / STEP[und]) * STEP[und];
    const pick = o.list.filter(x => x.expiry === expiry && Math.abs(x.strike - atm) <= 10 * STEP[und]);
    const byToken = new Map(pick.map(x => [x.token, x]));
    const quotes = await quotesFull(cfg, { NFO: pick.map(x => x.token) });
    for (const q of quotes) {
      const c = byToken.get(q.symbolToken);
      if (!c) continue;
      rows.push({
        underlying: und, ts, expiry, strike: c.strike, option_type: c.type, ltp: q.ltp ?? null, volume: q.tradeVolume ?? null, oi: q.opnInterest ?? null,
        bid: q.depth?.buy?.[0]?.price ?? null, ask: q.depth?.sell?.[0]?.price ?? null, iv: null, underlying_price: spot[und],
      });
    }
  }
  if (rows.length) {
    const r = await postRows(cfg, 'chain-intraday', rows, 'live', 'angelone-live');
    log(`chain ${which} ${ts}: ${rows.length} rows, ${r.written} written`);
  }
}

let reconciledSymbolsDay = null;
const reconciledSymbols = new Set();

// After the close, official candles replace provisional ones (only changed rows are written).
// Keeps per-symbol progress for the day so a mid-loop broker 403 resumes from the remaining symbols.
async function reconcile() {
  const day = istDate();
  if (reconciledSymbolsDay !== day) { reconciledSymbols.clear(); reconciledSymbolsDay = day; }
  const today = istNow();
  const from = new Date(today); from.setUTCHours(9, 15, 0, 0);
  let total = 0;
  for (const [token, v] of symbolsByToken()) {
    if (reconciledSymbols.has(v.symbol)) continue;
    const closeMin = v.exchange === 'NSE' ? CASH_CLOSE : CLOSE;
    const to = new Date(today); to.setUTCHours(Math.floor(closeMin / 60), closeMin % 60, 0, 0);
    let raw;
    try {
      raw = await candles(cfg, { exchange: v.exchange, token, interval: 'ONE_MINUTE', fromIst: from, toIst: to });
    } catch (e) {
      if (!/exceeding access rate/i.test(e.message)) throw e;
      await heartbeat(cfg, DAEMON, 'OK', `RECONCILING pause before retry (${v.symbol})`);
      await sleep(20_000);
      raw = await candles(cfg, { exchange: v.exchange, token, interval: 'ONE_MINUTE', fromIst: from, toIst: to });
    }
    const rows = raw.map(c => ({ symbol: v.symbol, ts: String(c[0]), open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5] ?? null, oi: null, source: 'angelone' }));
    const r = await postRows(cfg, 'candles-1m', rows, 'live', 'angelone');
    reconciledSymbols.add(v.symbol);
    total += r.written;
  }
  log(`reconciled ${day}: ${total} candles corrected/added`);
}

log(`${DAEMON} started → ${cfg.workerUrl}`);
let lastBeat = 0;
let rateBackoffMs = 0;
for (;;) {
  const now = istNow();
  const mins = istMinutes(now);
  try {
    // NSE holiday list: refreshed once per IST day (new years appear when NSE publishes them in December).
    if (holidaySyncDay !== istDate()) {
      holidaySyncDay = istDate();
      try { const r = await syncHolidays(cfg); log(`NSE holidays synced: ${r.received} received, ${r.changed} changed (${r.years.join(', ')})`); }
      catch (e) { log(`NSE holiday sync failed: ${e.message}`); }
    }
    const { settings, market } = await ingestConfig(cfg);
    if (market) ({ openMin: OPEN, closeMin: CLOSE } = market);
    const holiday = market?.holiday ?? (holidayDay === istDate() ? 'no trading activity' : null);
    if (Date.now() - lastBeat > 60_000) {
      const status = !isWeekday(now) ? 'IDLE (weekend)' : holiday ? `IDLE (NSE holiday: ${holiday})` : mins < OPEN ? 'WAITING (pre-open)' : mins <= CLOSE ? 'STREAMING' : 'IDLE (after close)';
      await heartbeat(cfg, DAEMON, 'OK', status);
      lastBeat = Date.now();
    }
    if (!isWeekday(now) || holiday) { await sleep(60_000); continue; }
    if (!settings.live_feed_enabled) { await sleep(60_000); continue; }
    await ensureInstruments();

    if (mins >= OPEN && mins <= CLOSE) {
      await pollTick(now);
      rateBackoffMs = 0;   // a successful broker poll clears any pending rate-limit wait
      const k = minuteKey(now);
      if (mins % 5 === 0 && lastNearSnap !== k) { lastNearSnap = k; await snapshotChain(now, 'near'); }
      if (mins % 15 === 0 && lastNextSnap !== k) { lastNextSnap = k; await snapshotChain(now, 'next'); }
      await sleep(POLL_MS);
    } else if (mins >= CLOSE + RECONCILE_AFTER && reconciledDay !== istDate()) {
      await flushBars('9999');
      // Reconciliation can take longer than the five-minute heartbeat threshold.
      // Keep reporting progress so the Coordinator does not restart a working daemon.
      await heartbeat(cfg, DAEMON, 'OK', 'RECONCILING official candles');
      const reconcileBeat = setInterval(() => { void heartbeat(cfg, DAEMON, 'OK', 'RECONCILING official candles'); }, 60_000);
      try { await reconcile(); }
      finally { clearInterval(reconcileBeat); lastBeat = 0; }
      reconciledDay = istDate();
      rateBackoffMs = 0;
    } else {
      await sleep(30_000);
    }
  } catch (e) {
    if (e instanceof BudgetPause) { log(e.message); await heartbeat(cfg, DAEMON, 'PAUSED', e.message); await sleep(5 * 60_000); continue; }
    // A broker rate limit (403 "exceeding access rate") is not fixed by retrying every 15 s, so each rejection doubles the
    // wait: 3, 6, 12, 15 min. A successful pass resets it (see rateBackoffMs above).
    const rateLimited = /exceeding access rate/i.test(e.message);
    rateBackoffMs = rateLimited ? Math.min(rateBackoffMs ? rateBackoffMs * 2 : 3 * 60_000, 15 * 60_000) : 0;
    log(`error: ${e.message}${rateLimited ? ` — broker rate limit, waiting ${Math.round(rateBackoffMs / 60_000)} min` : ''}`);
    if (rateLimited) await rateLimitPause(e.message, rateBackoffMs);
    else { await heartbeat(cfg, DAEMON, 'ERROR', e.message.slice(0, 400)); await sleep(15_000); }
  }
}
