// Phase 5 agents (deterministic, zero LLM tokens): 6 Execution Guardian, 9 Unauthorized Trade Detection and the
// Funds & Margin agent. Each also checks its canary sandbox so the Coordination Manager can prove it is looking.
import { AgentRun, isMarketHours, istMinutes, istNow, type Finding } from './core';
import { squareOffDue, type TradeType } from '../trading/trades';
import { fundsStaleFinding, positionMismatchFinding, runCanaries, unknownOrderFinding } from './detectors';

const minutesSince = (iso: string | null | undefined) => (iso ? (Date.now() - Date.parse(iso)) / 60_000 : Infinity);
const todayStart = () => new Date(Date.parse(`${istNow().toISOString().slice(0, 10)}T00:00:00+05:30`)).toISOString();
const hhmm = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

async function brokerState(run: AgentRun) {
  const get = (k: string) => run.env.DB.prepare('SELECT value_json, updated_at FROM agent_state WHERE key = ?').bind(k).first<{ value_json: string; updated_at: string }>();
  const [p, o] = await Promise.all([get('broker.positions'), get('broker.orders')]);
  return {
    positions: p ? (JSON.parse(p.value_json) as { symbol: string; token: string; netqty: number; product: string }[]) : null, positionsAt: p?.updated_at ?? null,
    orders: o ? (JSON.parse(o.value_json) as { orderid: string; symbol: string; side: string; qty: number; status: string; tag: string; at: string }[]) : null, ordersAt: o?.updated_at ?? null,
  };
}

// 6 — Execution Guardian: stuck entries/exits, broker reconciliation, square-off, pre-trade evidence, hedge-first, slippage.
export async function executionGuardian(run: AgentRun) {
  const { env } = run;
  const limits = await env.DB.prepare('SELECT square_off_time_ist, max_lots FROM limits WHERE id = 1').first<{ square_off_time_ist: string; max_lots: number }>();
  const trades = (await env.DB.prepare("SELECT id, venue, status, action, opened_at, trade_type, expiry, legs_json, lots, lot_size, entry_net, pretrade_json, error, ticket_id FROM paper_trades WHERE status IN ('PENDING', 'OPEN', 'CLOSING') OR opened_at >= ?").bind(todayStart())
    .all<{ id: string; venue: string; status: string; action: string; opened_at: string; trade_type: TradeType; expiry: string | null; legs_json: string; lots: number; lot_size: number; entry_net: number | null; pretrade_json: string | null; error: string | null; ticket_id: string }>()).results;
  run.check('trades open or opened today', trades.length);
  run.input(trades.map(t => `${t.id}:${t.status}`));
  const live = trades.filter(t => t.venue === 'LIVE');
  for (const t of live) {
    if (t.status === 'PENDING' && minutesSince(t.opened_at) > 3) run.find({ severity: 'CRITICAL', title: `Live entry stuck for ${t.action}`, detail: `${t.id} PENDING since ${t.opened_at}${t.error ? ` — ${t.error}` : ''}. Check the broker terminal.`, scope: 'live_trades' });
    if (t.status === 'CLOSING' && t.error) run.find({ severity: 'CRITICAL', title: `Live exit incomplete for ${t.action}`, detail: `${t.id}: ${t.error}. The position may still be open at the broker.`, scope: 'live_trades' });
    const pre = t.pretrade_json ? JSON.parse(t.pretrade_json) : null;
    if (!pre?.funds || !(pre?.marginRequired > 0)) run.find({ severity: 'CRITICAL', title: 'Live trade placed without a funds and margin check', detail: t.id, scope: 'live_trades' });
  }
  run.completeScope('live_trades');
  // Hedge first: on every live spread the first entry order must be the BUY leg.
  const spreads = live.filter(t => t.action.endsWith('SPREAD'));
  for (const t of spreads) {
    const first = await env.DB.prepare("SELECT side FROM broker_orders WHERE trade_id = ? AND purpose = 'ENTRY' ORDER BY seq LIMIT 1").bind(t.id).first<{ side: string }>();
    run.check(`hedge-first order for ${t.id}`, 1);
    if (first && first.side !== 'BUY') run.find({ severity: 'CRITICAL', title: 'Spread entry did not buy the hedge first', detail: t.id, scope: 'hedge_first' });
  }
  run.completeScope('hedge_first');
  // Slippage of live fills against the AI ticket's entry.
  for (const t of live.filter(x => x.entry_net !== null && x.status !== 'PENDING')) {
    const tk = await env.DB.prepare('SELECT final_json FROM trade_tickets WHERE id = ?').bind(t.ticket_id).first<{ final_json: string }>();
    const planned = tk ? Number(JSON.parse(tk.final_json).entry) : null;
    if (planned && Math.abs(t.entry_net! - planned) > Math.max(Math.abs(planned) * 0.1, 3)) run.find({ severity: 'WARN', title: 'High slippage on a live entry', detail: `${t.id}: planned ${planned}, filled ${t.entry_net}`, scope: 'slippage' });
  }
  run.completeScope('slippage');
  // Reconciliation: broker net quantity per contract must match the system's open live legs.
  const b = await brokerState(run);
  const openLive = live.filter(t => t.status === 'OPEN');
  if (openLive.length) {
    run.check('broker positions vs open live trades', b.positions?.length ?? 0);
    if (!b.positions || minutesSince(b.positionsAt) > 5) run.find({ severity: 'WARN', title: 'Cannot reconcile live trades: broker positions are out of date', detail: `last sync ${b.positionsAt ?? 'never'}`, scope: 'reconciliation' });
    else {
      const expected = new Map<string, number>();
      for (const t of openLive) for (const l of JSON.parse(t.legs_json) as { side: string; token?: string; symbol?: string }[]) {
        const k = l.token ?? l.symbol ?? '';
        expected.set(k, (expected.get(k) ?? 0) + (l.side === 'BUY' ? 1 : -1) * t.lots * t.lot_size);
      }
      for (const [k, q] of expected) {
        const have = b.positions.filter(p => p.token === k || p.symbol === k).reduce((a, p) => a + p.netqty, 0);
        const mismatch = positionMismatchFinding(k, q, have);
        if (mismatch) run.find({ ...mismatch, scope: 'reconciliation' });
      }
      // A positional leg held as INTRADAY (MIS) would be auto-squared off by the broker before the close.
      for (const t of openLive.filter(x => x.trade_type === 'POSITIONAL')) for (const l of JSON.parse(t.legs_json) as { token?: string; symbol?: string }[]) {
        const mis = b.positions.find(p => (p.token === l.token || p.symbol === l.symbol) && p.netqty !== 0 && p.product === 'INTRADAY');
        if (mis) run.find({ severity: 'CRITICAL', title: 'Positional trade is held as INTRADAY at the broker', detail: `${t.id}: ${mis.symbol} is MIS — the broker will square it off today. Expected CARRYFORWARD (NRML).`, scope: 'reconciliation' });
      }
    }
  }
  // Broker reconciliation ran (with nothing to reconcile when no live trade is open).
  run.completeScope('reconciliation');
  // Square-off: nothing due may stay open 5 minutes after the square-off time (intraday daily; positional on its
  // expiry day — positional trades are meant to be carried overnight before that).
  if (limits && isMarketHours() && istMinutes() >= hhmm(limits.square_off_time_ist) + 5) {
    const still = trades.filter(t => ['OPEN', 'CLOSING'].includes(t.status) && squareOffDue(t, hhmm(limits.square_off_time_ist) + 5));
    for (const t of still) run.find({ severity: t.venue === 'LIVE' ? 'CRITICAL' : 'WARN', title: `${t.venue} trade still open after the ${limits.square_off_time_ist} square-off`, detail: t.id, action: t.venue === 'LIVE' ? 'vps.restart:atb-broker-gateway' : undefined, scope: 'square_off' });
  }
  // Nothing overdue (or the square-off is not yet due): the check ran.
  run.completeScope('square_off');
  // The VPS exit monitor must be alive whenever trades are open.
  const hb = await env.DB.prepare("SELECT last_seen_at FROM daemon_heartbeats WHERE daemon = 'atb-exit-monitor'").first<{ last_seen_at: string }>();
  run.check('exit monitor heartbeat', 1);
  if (isMarketHours() && trades.some(t => t.status === 'OPEN') && minutesSince(hb?.last_seen_at) > 2) {
    run.find({ severity: live.some(t => t.status === 'OPEN') ? 'CRITICAL' : 'WARN', title: 'VPS exit monitor is not watching open trades', detail: `last seen ${hb?.last_seen_at ?? 'never'}`, action: 'vps.restart:atb-broker-gateway', scope: 'exit_monitor' });
  }
  run.completeScope('exit_monitor');
  const rejected = await env.DB.prepare("SELECT COUNT(*) AS n FROM broker_orders WHERE at >= ? AND status IN ('REJECTED', 'FAILED')").bind(new Date(Date.now() - 3600_000).toISOString()).first<{ n: number }>();
  run.check('rejected broker orders (1 h)', rejected?.n ?? 0);
  if (rejected?.n) run.find({ severity: 'WARN', title: 'Broker rejected or failed orders', detail: `${rejected.n} in the last hour — see Trading → Broker orders` });
  await runCanaries(run, 'orphan_position', p => positionMismatchFinding(p.symbol, p.expected, p.have));
}

// 9 — Unauthorized Trade Detection: broker orders and positions the system did not create. Alert only, never block.
// The canary's injected order: nothing in the system placed it and it carries no tag, so the production rule must fire.
const unknownCanaryOrder = (p: { symbol: string }) => unknownOrderFinding({ orderid: 'canary-order', tag: null, symbol: p.symbol, side: 'BUY', qty: 65, status: 'OPEN', at: '00:00' }, new Set());

export async function unauthorizedTrade(run: AgentRun) {
  const { env } = run;
  const b = await brokerState(run);
  run.check('broker order book', b.orders?.length ?? 0);
  run.input({ orders: b.ordersAt, positions: b.positionsAt });
  if (!b.orders) { await runCanaries(run, 'unknown_order', unknownCanaryOrder); return; }
  if (isMarketHours() && minutesSince(b.ordersAt) > 10) run.find({ severity: 'WARN', title: 'Broker order book has not synced recently', detail: `last sync ${b.ordersAt}`, scope: 'order_book' });
  const ours = new Set((await env.DB.prepare('SELECT broker_order_id FROM broker_orders WHERE at >= ? AND broker_order_id IS NOT NULL').bind(todayStart()).all<{ broker_order_id: string }>()).results.map(r => r.broker_order_id));
  const limits = await env.DB.prepare('SELECT max_lots FROM limits WHERE id = 1').first<{ max_lots: number }>();
  const lot = (await env.DB.prepare("SELECT lot_size FROM market_config WHERE underlying = 'NIFTY'").first<{ lot_size: number }>())?.lot_size ?? 65;
  for (const o of b.orders) {
    const tagged = o.tag?.startsWith('atb');
    const unknown = unknownOrderFinding(o, ours);
    if (unknown) run.find({ ...unknown, scope: 'order_book' });
    else if (tagged && !ours.has(o.orderid)) run.find({ severity: 'WARN', title: `System-tagged order missing from the order log: ${o.symbol}`, detail: o.orderid, scope: 'order_book' });
    if (limits && o.qty > limits.max_lots * lot) run.find({ severity: 'CRITICAL', title: `Order above the lot cap: ${o.qty} ${o.symbol}`, detail: `cap ${limits.max_lots} lots × ${lot}`, scope: 'order_book' });
    const t = /(\d{2}):(\d{2})/.exec(o.at ?? '');
    if (t && (Number(t[1]) * 60 + Number(t[2]) < 9 * 60 + 15 || Number(t[1]) * 60 + Number(t[2]) > 15 * 60 + 40)) run.find({ severity: 'WARN', title: `Order outside market hours: ${o.symbol}`, detail: `${o.orderid} at ${o.at}`, scope: 'order_book' });
  }
  run.completeScope('order_book');
  // Open broker positions with no matching open live trade (e.g. placed manually on the terminal).
  if (b.positions) {
    const open = (await env.DB.prepare("SELECT legs_json FROM paper_trades WHERE venue = 'LIVE' AND status IN ('PENDING', 'OPEN', 'CLOSING')").all<{ legs_json: string }>()).results;
    const known = new Set(open.flatMap(t => (JSON.parse(t.legs_json) as { token?: string; symbol?: string }[]).flatMap(l => [l.token, l.symbol]).filter(Boolean) as string[]));
    for (const p of b.positions.filter(x => x.netqty !== 0)) if (!known.has(p.token) && !known.has(p.symbol)) run.find({ severity: 'CRITICAL', title: `Broker position not opened by the system: ${p.symbol}`, detail: `net qty ${p.netqty} (${p.product})`, scope: 'positions' });
    run.completeScope('positions');
  }
  await runCanaries(run, 'unknown_order', unknownCanaryOrder);
}

// Funds & Margin: broker funds always in sync, margin headroom, M2M against the loss limit, paper capital.
export async function fundsMargin(run: AgentRun) {
  const { env } = run;
  const s = await env.DB.prepare(`SELECT s.trading_mode, b.broker, b.id AS broker_id FROM ai_system_settings s LEFT JOIN broker_connections b ON b.id = s.active_broker_id AND b.enabled = 1 WHERE s.id = 1`)
    .first<{ trading_mode: string; broker: string | null; broker_id: string | null }>();
  const limits = await env.DB.prepare('SELECT capital_inr, daily_loss_limit_pct FROM limits WHERE id = 1').first<{ capital_inr: number | null; daily_loss_limit_pct: number }>();
  const openLive = (await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(margin_used), 0) AS m FROM paper_trades WHERE venue = 'LIVE' AND status IN ('PENDING', 'OPEN', 'CLOSING')").first<{ n: number; m: number }>())!;
  const openPaper = (await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(margin_used), 0) AS m FROM paper_trades WHERE venue = 'PAPER' AND status IN ('OPEN', 'CLOSING')").first<{ n: number; m: number }>())!;
  run.check('open trades and margin in use', openLive.n + openPaper.n);
  run.input({ mode: s?.trading_mode, openLive, openPaper });
  const liveRelevant = s?.trading_mode === 'LIVE' || openLive.n > 0;

  if (s?.broker === 'angelone') {
    const f = await env.DB.prepare('SELECT * FROM broker_funds WHERE broker_id = ? ORDER BY at DESC LIMIT 1').bind(s.broker_id).first<{ at: string; net: number | null; available_margin: number | null; available_cash: number | null; utilised_margin: number | null; m2m_unrealised: number | null }>();
    run.check('latest broker funds sync', f ? 1 : 0);
    run.input(f);
    const age = minutesSince(f?.at);
    if (!f) run.find({ severity: liveRelevant ? 'CRITICAL' : 'WARN', title: 'Broker funds have never synced', detail: 'The VPS gateway pushes funds every minute in market hours', action: 'vps.restart:atb-broker-gateway', scope: 'broker_funds' });
    else {
      const stale = fundsStaleFinding(age, liveRelevant, isMarketHours());
      if (stale) run.find({ ...stale, scope: 'broker_funds' });
      else if (!isMarketHours() && age > 90) run.find({ severity: 'INFO', title: 'Broker funds not synced in the last 90 minutes', detail: f.at, scope: 'broker_funds' });
    }
    if (f) {
      const avail = f.available_margin ?? f.net ?? 0;
      const used = f.utilised_margin ?? 0;
      if (avail < 0) run.find({ severity: 'CRITICAL', title: 'Negative available margin at the broker', detail: `₹${avail}`, scope: 'broker_funds' });
      else if (used > 0 && used / (used + avail) > 0.9) run.find({ severity: 'WARN', title: 'Broker margin utilisation above 90%', detail: `₹${used} used, ₹${avail} available`, scope: 'broker_funds' });
      if (s.trading_mode === 'LIVE' && avail <= 0) run.find({ severity: 'CRITICAL', title: 'Live mode is on but no margin is available', scope: 'broker_funds' });
      const lossLimit = limits?.capital_inr ? (limits.capital_inr * limits.daily_loss_limit_pct) / 100 : null;
      if (lossLimit && f.m2m_unrealised !== null && f.m2m_unrealised < -lossLimit) run.find({ severity: 'CRITICAL', title: 'Broker M2M loss exceeds the daily loss limit', detail: `M2M ₹${f.m2m_unrealised} vs limit ₹${lossLimit}`, scope: 'broker_funds' });
    }
    run.completeScope('broker_funds');
  } else if (s?.trading_mode === 'LIVE') run.find({ severity: 'CRITICAL', title: 'Live mode is on but no Angel One broker is active' });

  if (!limits?.capital_inr) run.find({ severity: 'INFO', title: 'Capital is not set in the Limits Panel', detail: 'Paper margin and the daily loss limit need it' });
  else if (openPaper.m > limits.capital_inr) run.find({ severity: 'WARN', title: 'Paper trades use more margin than the configured capital', detail: `₹${openPaper.m} vs ₹${limits.capital_inr}` });
  // The canary tests the staleness rule itself, so it is judged as if the market were open; the market-hours gate is unit-tested.
  await runCanaries(run, 'stale_funds', p => fundsStaleFinding(minutesSince(p.at), true, true));
}
