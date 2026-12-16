// Phase 5 — Angel One order execution from the VPS's whitelisted static IP.
//  • Orders are sent per leg, sliced to the exchange freeze quantity. BUY transactions always go first: on entry
//    that buys the hedge before selling the short leg; on exit it covers the short before selling the long.
//  • Entry: marketable LIMIT at the best ask/bid; unfilled after 10 s → cancelled (never chased).
//  • Exit / square-off: LIMIT at the best bid/ask; unfilled after the fallback time → converted to MARKET.
//  • Funds (getRMS), positions and the order book are pushed to the Worker every minute in market hours.
//  • The exit monitor checks every open trade (paper and live) every few seconds against its stop-loss, trailing stop,
//    target and its square-off: INTRADAY trades at the square-off time daily; POSITIONAL trades (carried overnight,
//    product CARRYFORWARD/NRML) only on their contract's expiry day. Live exits are executed here; paper exits are
//    reported for the Worker to book. Exits always use the trade's own product type.
import { angel, dropSession, instruments, istMinutes, istNow } from '../lib/angel-data.mjs';
import { signedPost } from '../lib/worker-client.mjs';

const BASE = '/rest/secure/angelbroking';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), '[orders]', ...a);
const tick = (p, up) => Math.max(0.05, (up ? Math.ceil(p * 20) : Math.floor(p * 20)) / 20);
const r2 = v => Math.round(v * 100) / 100;
const DEFAULT_FREEZE_QTY = { NIFTY: 1800 };

// Resolves an option leg (NIFTY, expiry, strike, CE/PE) to Angel's token and trading symbol.
export async function resolveLeg(leg, underlying = 'NIFTY') {
  const inst = await instruments();
  const o = inst.options[underlying]?.list.find(x => x.expiry === leg.expiry && x.strike === Number(leg.strike) && x.type === leg.option_type);
  if (!o) throw new Error(`no ${underlying} ${leg.expiry} ${leg.strike}${leg.option_type} contract in the instrument master`);
  return { ...leg, token: o.token, symbol: o.symbol, lot: o.lot };
}

async function call(cfg, method, path, body) {
  const s = await angel(cfg);
  try {
    return await s.call(method, path, body);
  } catch (e) {
    if (/AG8001|AG8002|Invalid Token|401/i.test(e.message)) dropSession();
    throw e;
  }
}

export async function depthQuotes(cfg, tokens) {
  const out = new Map();
  for (let i = 0; i < tokens.length; i += 50) {
    const d = await call(cfg, 'POST', `${BASE}/market/v1/quote/`, { mode: 'FULL', exchangeTokens: { NFO: tokens.slice(i, i + 50) } });
    for (const q of d?.fetched ?? []) out.set(String(q.symbolToken), { ltp: q.ltp, bid: q.depth?.buy?.[0]?.price || null, ask: q.depth?.sell?.[0]?.price || null });
  }
  return out;
}

export async function funds(cfg) {
  // Sequential and spaced: Angel rate-limits per endpoint per second ("exceeding access rate").
  const rms = await call(cfg, 'GET', `${BASE}/user/v1/getRMS`);
  await sleep(400);
  const positions = await call(cfg, 'GET', `${BASE}/order/v1/getPosition`).catch(() => []);
  await sleep(400);
  const orders = await call(cfg, 'GET', `${BASE}/order/v1/getOrderBook`).catch(() => []);
  const num = v => (v === undefined || v === null || v === '' ? null : Number(v));
  return {
    rms: {
      net: num(rms?.net), available_cash: num(rms?.availablecash), available_margin: num(rms?.availablelimitmargin) ?? num(rms?.net), collateral: num(rms?.collateral),
      utilised_margin: num(rms?.utiliseddebits), m2m_unrealised: num(rms?.m2munrealized), m2m_realised: num(rms?.m2mrealized), raw: rms,
    },
    positions: (positions ?? []).map(p => ({ symbol: p.tradingsymbol, token: p.symboltoken, exchange: p.exchange, product: p.producttype, netqty: Number(p.netqty), buyavg: Number(p.buyavgprice), sellavg: Number(p.sellavgprice), ltp: Number(p.ltp), pnl: Number(p.pnl ?? p.unrealised ?? 0) })),
    orders: (orders ?? []).map(o => ({ orderid: o.orderid, uniqueorderid: o.uniqueorderid, symbol: o.tradingsymbol, token: o.symboltoken, side: o.transactiontype, qty: Number(o.quantity), filled: Number(o.filledshares ?? 0), avg: Number(o.averageprice ?? 0), status: o.status, tag: o.ordertag ?? '', at: o.updatetime ?? o.exchorderupdatetime ?? '', type: o.ordertype, product: o.producttype })),
  };
}

// Broker margin for the legs (Angel margin calculator). qty is in units, not lots.
export async function margin(cfg, legs, productType = 'INTRADAY') {
  const resolved = await Promise.all(legs.map(l => resolveLeg(l)));
  const d = await call(cfg, 'POST', `${BASE}/margin/v1/batch`, {
    positions: resolved.map(l => ({ exchange: 'NFO', qty: l.qty, price: l.price ?? 0, productType, token: l.token, tradeType: l.side, orderType: l.price ? 'LIMIT' : 'MARKET' })),
  });
  return { totalMarginRequired: Number(d?.totalMarginRequired ?? NaN), components: d?.marginComponents ?? null };
}

async function orderStatus(cfg, uniqueId) {
  const d = await call(cfg, 'GET', `${BASE}/order/v1/details/${uniqueId}`);
  return { status: String(d?.orderstatus ?? d?.status ?? '').toLowerCase(), filled: Number(d?.filledshares ?? 0), avg: Number(d?.averageprice ?? 0), text: d?.text ?? '' };
}

// Places one slice and waits for it to complete. On timeout: exits convert to MARKET, entries are cancelled.
async function placeSlice(cfg, { leg, side, qty, purpose, tag, fallbackSec, productType }) {
  const q = (await depthQuotes(cfg, [leg.token])).get(String(leg.token));
  const ref = side === 'BUY' ? q?.ask ?? q?.ltp : q?.bid ?? q?.ltp;
  if (!ref) throw new Error(`no quote for ${leg.symbol}`);
  const price = tick(side === 'BUY' ? ref * 1.002 : ref * 0.998, side === 'BUY');
  const base = { variety: 'NORMAL', tradingsymbol: leg.symbol, symboltoken: String(leg.token), exchange: 'NFO', producttype: productType, duration: 'DAY' };
  const placed = await call(cfg, 'POST', `${BASE}/order/v1/placeOrder`, { ...base, transactiontype: side, ordertype: 'LIMIT', price: price.toFixed(2), quantity: String(qty), squareoff: '0', stoploss: '0', ordertag: tag });
  const rec = { side, symbol: leg.symbol, token: String(leg.token), qty, order_type: 'LIMIT', price, broker_order_id: placed.orderid, status: 'OPEN', filled_qty: 0, avg_price: null, message: '' };
  const wait = async sec => {
    for (let i = 0; i < sec * 2; i++) {
      await sleep(500);
      const s = await orderStatus(cfg, placed.uniqueorderid).catch(() => null);
      if (!s) continue;
      if (s.status === 'complete') return { ...s, done: true };
      if (s.status === 'rejected' || s.status === 'cancelled') return { ...s, done: true };
    }
    return null;
  };
  let s = await wait(10);
  if (!s && purpose !== 'ENTRY') {
    await call(cfg, 'POST', `${BASE}/order/v1/modifyOrder`, { ...base, orderid: placed.orderid, ordertype: 'MARKET', price: '0', quantity: String(qty) }).catch(e => log('modify→MARKET failed', e.message));
    rec.order_type = 'MARKET';
    s = await wait(Math.max(5, fallbackSec));
  }
  if (!s) {
    await call(cfg, 'POST', `${BASE}/order/v1/cancelOrder`, { variety: 'NORMAL', orderid: placed.orderid }).catch(() => {});
    const last = await orderStatus(cfg, placed.uniqueorderid).catch(() => null);
    return { ...rec, status: last?.filled ? 'PARTIAL' : 'CANCELLED', filled_qty: last?.filled ?? 0, avg_price: last?.avg || null, message: 'not filled in time' };
  }
  return { ...rec, status: s.status.toUpperCase(), filled_qty: s.filled, avg_price: s.avg || null, message: s.text };
}

// Splits one leg's total quantity into slices of whole lots no larger than the freeze quantity (at least one lot each).
// The slices always add up to the full quantity: the approved lot count is never trimmed to one order's limit.
export function sliceQuantities(qty, lotSize, freeze) {
  const slice = Math.max(lotSize, Math.floor(Math.min(freeze, qty) / lotSize) * lotSize);
  const out = [];
  for (let left = qty; left > 0; left -= Math.min(left, slice)) out.push(Math.min(left, slice));
  return out;
}

// Executes all legs of an entry or exit. legs: [{side, option_type, strike, expiry}] in ticket terms; for EXIT /
// UNWIND the transaction is the opposite of the leg's side. Returns per-leg fills and every order record.
export async function executeLegs(cfg, { legs, lots, lotSize, freezeQty, purpose, tradeId, fallbackSec = 10, productType = 'INTRADAY' }) {
  if (!['INTRADAY', 'CARRYFORWARD'].includes(productType)) throw new Error(`unsupported product type ${productType}`);
  const resolved = await Promise.all(legs.map(l => resolveLeg(l)));
  const qty = lots * lotSize;
  const tx = l => (purpose === 'ENTRY' ? l.side : l.side === 'BUY' ? 'SELL' : 'BUY');
  const order = resolved.map((l, i) => ({ l, i })).sort((a, b) => (tx(a.l) === 'BUY' ? 0 : 1) - (tx(b.l) === 'BUY' ? 0 : 1));
  const tag = `atb${String(tradeId).replace(/[^A-Za-z0-9]/g, '').slice(-14)}`.slice(0, 20);
  const records = [];
  const fills = resolved.map(() => ({ qty: 0, value: 0 }));
  let seq = 0;
  for (const { l, i } of order) {
    // The exchange rejects any single order above the freeze quantity. market_config.freeze_qty wins when set;
    // otherwise NSE's NIFTY limit (1,800 units) is used, rounded down to whole lots.
    if (!freezeQty) log(`freeze_qty not set in market_config — using the fallback ${DEFAULT_FREEZE_QTY.NIFTY}`);
    for (const q of sliceQuantities(qty, lotSize, freezeQty || DEFAULT_FREEZE_QTY.NIFTY)) {
      let rec;
      try {
        rec = await placeSlice(cfg, { leg: l, side: tx(l), qty: q, purpose, tag, fallbackSec, productType });
      } catch (e) {
        rec = { side: tx(l), symbol: l.symbol, token: String(l.token), qty: q, order_type: 'LIMIT', price: null, broker_order_id: null, status: 'FAILED', filled_qty: 0, avg_price: null, message: String(e.message).slice(0, 300) };
      }
      records.push({ ...rec, seq: seq++, leg: i });
      fills[i].qty += rec.filled_qty;
      fills[i].value += rec.filled_qty * (rec.avg_price ?? 0);
      if (rec.filled_qty < q && purpose === 'ENTRY') {
        // An entry leg that doesn't fill stops the entry; the Worker unwinds whatever did fill.
        return { complete: false, legs: summarise(resolved, fills), records, error: `${l.symbol}: ${rec.status} ${rec.message}`.trim() };
      }
    }
  }
  const complete = fills.every(f => f.qty === qty);
  return { complete, legs: summarise(resolved, fills), records, error: complete ? null : 'some exit slices did not fill' };
}

const summarise = (resolved, fills) => resolved.map((l, i) => ({ side: l.side, option_type: l.option_type, strike: l.strike, expiry: l.expiry, token: String(l.token), symbol: l.symbol, filledQty: fills[i].qty, avgPrice: fills[i].qty ? r2(fills[i].value / fills[i].qty) : null }));

// ——— Exit monitor + funds sync loop (runs alongside the job poller) ———

// Session hours come from the Worker's NSE calendar (holidays, 09:15–15:40 F&O); this is only the pre-first-poll default.
let session = { tradingDay: null, openMin: 9 * 60 + 15, closeMin: 15 * 60 + 40 };
const isMarket = () => { const d = istNow(); const m = istMinutes(d); return session.tradingDay !== false && d.getUTCDay() >= 1 && d.getUTCDay() <= 5 && m >= session.openMin && m <= session.closeMin; };
const remember = st => { if (st?.market) session = st.market; return st; };
const exiting = new Set();
// Same rule as squareOffDue() in worker/src/trading/trades.ts.
function squareOffDue(t, sq) {
  const d = istNow();
  const today = d.toISOString().slice(0, 10);
  const mins = istMinutes(d);
  if (t.trade_type === 'POSITIONAL' && t.expiry) return today > t.expiry || (today === t.expiry && mins >= sq);
  const openedMs = Date.parse(t.opened_at ?? '');
  const opened = Number.isFinite(openedMs) ? new Date(openedMs + 5.5 * 3600_000).toISOString().slice(0, 10) : today;
  return opened < today || mins >= sq;
}
const lastMarkPost = new Map(); // trade id → ms; marks are posted every 5 s so the Trading tab tracks the broker LTP (a few D1 writes per open trade), exits immediately

async function checkTrades(cfg) {
  const st = remember(await signedPost(cfg, '/api/gateway/monitor', {}));
  if (!st.trades?.length) return st;
  const tokens = new Map();
  for (const t of st.trades) for (const l of t.legs) { const r = await resolveLeg(l); l.token = r.token; tokens.set(String(r.token), true); }
  const q = await depthQuotes(cfg, [...tokens.keys()]);
  const sq = Number(st.squareOff.slice(0, 2)) * 60 + Number(st.squareOff.slice(3));
  const marks = [];
  for (const t of st.trades) {
    if (exiting.has(t.id)) continue;
    const ltps = t.legs.map(l => q.get(String(l.token))?.ltp);
    if (ltps.some(v => !(v > 0))) continue;
    const net = r2(t.legs.reduce((a, l, i) => a + (l.side === 'BUY' ? ltps[i] : -ltps[i]), 0));
    const peak = Math.max(t.peak_net ?? net, net);
    let stop = t.stop_loss;
    if (t.trail_activate !== null && t.trail_by !== null && peak >= t.trail_activate) stop = Math.max(stop, r2(peak - t.trail_by));
    const reason = net >= t.target ? 'TARGET' : net <= stop ? (stop > t.stop_loss ? 'TRAILING_STOP' : 'STOP_LOSS') : squareOffDue(t, sq) ? 'SQUARE_OFF' : null;
    if (reason || Date.now() - (lastMarkPost.get(t.id) ?? 0) >= 3_000 || stop > t.stop_loss) {
      marks.push({
        id: t.id,
        net,
        peak,
        stop,
        ltps,
        legs: t.legs.map((l, i) => ({ expiry: l.expiry, strike: l.strike, option_type: l.option_type, ltp: ltps[i] }))
      });
      lastMarkPost.set(t.id, Date.now());
    }
    if (!reason) continue;
    exiting.add(t.id);
    exitTrade(cfg, st, t, reason, ltps).finally(() => exiting.delete(t.id));
  }
  if (marks.length) await signedPost(cfg, '/api/gateway/marks', { marks }).catch(e => log('marks', e.message));
  return st;
}

async function exitTrade(cfg, st, t, reason, ltps) {
  // The Worker grants the exit once (status OPEN → CLOSING), so a parallel AI or manual exit can't double-sell.
  const claim = await signedPost(cfg, `/api/gateway/trades/${t.id}/claim-exit`, { reason }).catch(e => ({ ok: false, error: e.message }));
  if (!claim.ok) return;
  if (t.venue === 'PAPER') { await signedPost(cfg, `/api/gateway/trades/${t.id}/exited`, { reason, paperLtps: ltps }); return; }
  if (st.killSwitch) { await signedPost(cfg, `/api/gateway/trades/${t.id}/exited`, { reason, blocked: 'Kill switch is on — exit order not sent' }); return; }
  log(`exit ${t.id} ${reason}`);
  const res = await executeLegs(cfg, { legs: t.legs, lots: t.lots, lotSize: t.lot_size, freezeQty: st.freezeQty, purpose: 'EXIT', tradeId: t.id, fallbackSec: st.marketFallbackSec, productType: t.trade_type === 'POSITIONAL' ? 'CARRYFORWARD' : 'INTRADAY' });
  await signedPost(cfg, `/api/gateway/trades/${t.id}/exited`, { reason, result: res });
  await pushFunds(cfg).catch(() => {});
}

let lastFunds = 0; // last attempt (success or not), so a rate-limited sync isn't retried every loop
export async function pushFunds(cfg) {
  lastFunds = Date.now();
  const f = await funds(cfg);
  await signedPost(cfg, '/api/gateway/funds', f);
}

export async function monitorLoop(cfg) {
  for (;;) {
    let wait = 15_000;
    try {
      if (isMarket()) {
        const st = await checkTrades(cfg);
        wait = st.trades?.length ? 3_000 : 10_000;
        if (st.liveBroker && Date.now() - lastFunds > 60_000) await pushFunds(cfg).catch(e => log('funds', e.message));
      } else if (Date.now() - lastFunds > 15 * 60_000) {
        const st = remember(await signedPost(cfg, '/api/gateway/monitor', {}));
        if (st.liveBroker) await pushFunds(cfg).catch(e => log('funds', e.message));
        else lastFunds = Date.now();
      }
    } catch (e) {
      log('monitor error', e.message);
      wait = 15_000;
    }
    await sleep(wait);
  }
}
