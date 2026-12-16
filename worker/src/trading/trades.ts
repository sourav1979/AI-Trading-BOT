// Shared trade lifecycle for both venues (paper_trades.venue = PAPER | LIVE): pre-trade checks, trailing stop,
// marking, closing, P&L, charges and §7 scoring. The VPS exit monitor watches open trades every few seconds; the
// Worker cron below is the fallback for paper trades (option-chain prices) when the VPS is silent.
import type { Env } from '../env';
import { logSystemError, nowIso } from '../lib/db';
import { sendTelegram } from '../lib/telegram';
import { recordAgentNotice } from '../agents/notices';
import { istDateStr, istNowDate, loadLimits, type Leg } from '../engine/signals';
import { applyResult, rewardAllAgents, scoreResult } from './rewards';
import { tradeDocument } from '../ai/rag-documents';
import { indexDocumentSafe } from '../ai/rag';
import { reviewLimits } from '../ai/limits-review';
import { FO_SESSION_TEXT, INTRADAY_ENTRY_CUTOFF, marketStatus } from '../lib/market';

export type Venue = 'PAPER' | 'LIVE';
// INTRADAY: squared off at the square-off time every day. POSITIONAL: carried overnight (SL/target/trailing stay
// active) and force-closed at the square-off time on its contract's expiry day. Live product: MIS vs NRML.
export type TradeType = 'INTRADAY' | 'POSITIONAL';
export const productType = (t: TradeType | null | undefined) => (t === 'POSITIONAL' ? 'CARRYFORWARD' : 'INTRADAY');
export interface TradeLeg { side: 'BUY' | 'SELL'; option_type: 'CE' | 'PE'; strike: number; expiry: string; entry: number; exit?: number | null; token?: string; symbol?: string }
export interface TradeRow {
  id: string; ticket_id: string; venue: Venue; opened_at: string; mode: 'AUTO' | 'MANUAL'; action: string; legs_json: string; lots: number; lot_size: number;
  entry_net: number; stop_loss: number; initial_stop: number | null; target: number; trail_activate: number | null; trail_by: number | null; peak_net: number | null;
  status: string; margin_used: number | null; broker_id: string | null; last_mark: number | null; last_mark_at: string | null;
  trade_type: TradeType; expiry: string | null;
  realized_net?: number; adj_charges?: number; adjustments?: number; restructured_at?: string | null;   // AI restructures
}

export const r2 = (v: number) => Math.round(v * 100) / 100;
export const istMins = () => { const d = istNowDate(); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
export const todayStartUtc = () => new Date(Date.parse(`${istDateStr()}T00:00:00+05:30`)).toISOString();
export const hhmm = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
export const netOf = (legs: { side: 'BUY' | 'SELL' }[], ltps: number[]) => {
  if (!legs.length || legs.length !== ltps.length || ltps.some(price => !Number.isFinite(price) || price < 0)) {
    throw new Error('Every trade leg requires a finite, non-negative price');
  }
  return r2(legs.reduce((total, leg, index) => total + (leg.side === 'BUY' ? ltps[index] : -ltps[index]), 0));
};

export async function tradingMode(env: Env): Promise<Venue> {
  return ((await env.DB.prepare('SELECT trading_mode FROM ai_system_settings WHERE id = 1').first<{ trading_mode: Venue }>())?.trading_mode ?? 'PAPER');
}

export const earliestExpiry = (legs: { expiry: string }[]) => legs.map(l => l.expiry).filter(Boolean).sort()[0] ?? null;

// Positional option selling must be hedged: every SELL leg needs a BUY leg of the same option type and expiry.
export function hedgeProblem(legs: { side: 'BUY' | 'SELL'; option_type: string; expiry: string; strike: number }[]) {
  const naked = legs.filter(l => l.side === 'SELL' && !legs.some(b => b.side === 'BUY' && b.option_type === l.option_type && b.expiry === l.expiry));
  return naked.length ? `positional option selling needs a BUY hedge — unhedged: ${naked.map(l => `SELL ${l.strike}${l.option_type}`).join(', ')}` : null;
}

// Is the trade due for its forced square-off now? Intraday: from the square-off time, or any time once it has
// survived past its entry day. Positional: from the square-off time on its expiry day (or any time after expiry).
export function squareOffDue(t: Pick<TradeRow, 'trade_type' | 'expiry' | 'opened_at'>, sqMin: number, ist = istNowDate()) {
  const today = istDateStr(ist);
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (t.trade_type === 'POSITIONAL' && t.expiry) return today > t.expiry || (today === t.expiry && mins >= sqMin);
  const openedDay = istDateStr(new Date(Date.parse(t.opened_at) + 5.5 * 3600_000));
  return openedDay < today || mins >= sqMin;
}

// Latest option-chain LTP for each leg (newest snapshot of that expiry). Null when any leg has no quote.
export async function chainQuotes(env: Env, legs: Pick<Leg, 'option_type' | 'strike' | 'expiry'>[]): Promise<{ ltps: number[]; ts: string } | null> {
  const ltps: number[] = [];
  let ts = '';
  for (const l of legs) {
    const q = await env.DB.prepare("SELECT ltp, ts FROM chain_snapshots_intraday WHERE underlying = 'NIFTY' AND expiry = ? AND strike = ? AND option_type = ? AND ltp IS NOT NULL ORDER BY ts DESC LIMIT 1")
      .bind(l.expiry, l.strike, l.option_type).first<{ ltp: number; ts: string }>();
    if (!q || !Number.isFinite(q.ltp) || q.ltp < 0 || !Number.isFinite(Date.parse(q.ts))) return null;
    ltps.push(q.ltp);
    ts = ts && ts < q.ts ? ts : q.ts;
  }
  return { ltps, ts };
}

// Brokerage ₹20 per order + STT 0.1% on option sell premium + exchange/GST/stamp ≈ 0.06% of turnover.
export function charges(legs: TradeLeg[], qty: number) {
  let turnover = 0, sellPremium = 0;
  for (const l of legs) {
    const buy = l.side === 'BUY' ? l.entry : l.exit ?? 0;
    const sell = l.side === 'BUY' ? l.exit ?? 0 : l.entry;
    turnover += (buy + sell) * qty;
    sellPremium += sell * qty;
  }
  return r2(legs.length * 2 * 20 + sellPremium * 0.001 + turnover * 0.0006);
}

// Margin estimate used for paper trades: a debit costs its premium; a credit spread blocks about its maximum loss.
export function marginEstimate(legs: { side: 'BUY' | 'SELL'; strike: number; option_type?: string }[], net: number, qty: number) {
  if (net > 0) return r2(net * qty);
  const sells = legs.filter(l => l.side === 'SELL');
  const hedge = (l: { option_type?: string }) => legs.find(b => b.side === 'BUY' && (b.option_type ?? '') === (l.option_type ?? ''));
  // Naked selling (intraday short straddle/strangle): rough SPAN + exposure ≈ 13% of one short strike's notional, plus the credit.
  if (sells.some(l => !hedge(l))) return r2(Math.max(...sells.map(l => l.strike)) * qty * 0.13 + Math.abs(net) * qty);
  // Hedged credit (spread, iron fly, iron condor): only one side can lose at expiry, so the widest wing sets the max loss.
  const width = Math.max(0, ...sells.map(l => Math.abs(l.strike - hedge(l)!.strike)));
  return r2(Math.max(width + net, 0) * qty * 1.1 + Math.abs(net) * qty * 0.1);
}

// Profit protection when the AI sets no trailing stop: it activates 40% of the way from entry to target and trails
// the best net premium by 30% of that distance, so once active it locks in at least 10% of it.
export function defaultTrailing(entry: number, target: number) {
  const reach = target - entry;
  return reach > 0 ? { activate_at: r2(entry + 0.4 * reach), trail_by: r2(0.3 * reach) } : null;
}

// Trailing stop: once the net premium reaches trail_activate, the stop follows the peak by trail_by (never loosens).
export function trail(t: Pick<TradeRow, 'stop_loss' | 'trail_activate' | 'trail_by' | 'peak_net'>, net: number) {
  const peak = Math.max(t.peak_net ?? net, net);
  let stop = t.stop_loss;
  if (t.trail_activate !== null && t.trail_by !== null && peak >= t.trail_activate) stop = Math.max(stop, r2(peak - t.trail_by));
  return { peak, stop };
}

export async function todaysPnl(env: Env, venue?: Venue) {
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(pnl), 0) AS pnl FROM paper_trades WHERE status = 'CLOSED' AND closed_at >= ?${venue ? ' AND venue = ?' : ''}`)
    .bind(...(venue ? [todayStartUtc(), venue] : [todayStartUtc()])).first<{ pnl: number }>();
  return r?.pnl ?? 0;
}

// Checks for every new trade. Auto trades also need the auto-trade switch, the daily count and the daily loss limit;
// a manual trade past the daily loss limit is allowed with a warning (§2.3).
// `action`: the strategy of the proposed trade. `venue`: the venue it would trade on. Open trades are counted on that venue only.
export async function preTradeChecks(env: Env, mode: 'AUTO' | 'MANUAL', tradeType: TradeType = 'INTRADAY', expiry: string | null = null, ticketLegs?: Array<{ side: string; strike: number; option_type: string }> | null, action: string | null = null, venue: Venue | null = null) {
  const s = await env.DB.prepare('SELECT kill_switch, execution_mode, auto_trade_enabled FROM ai_system_settings WHERE id = 1').first<{ kill_switch: number; execution_mode: string; auto_trade_enabled: number }>();
  const limits = await loadLimits(env);
  // Open-trade caps are per type: intraday against max_open_positions, positional against max_open_positional.
  const openByType = (await env.DB.prepare("SELECT trade_type AS t, COUNT(*) AS n FROM paper_trades WHERE status IN ('PENDING', 'OPEN', 'CLOSING') GROUP BY trade_type").all<{ t: string; n: number }>()).results;
  const openOfType = openByType.find(r => r.t === tradeType)?.n ?? 0;
  const capOfType = tradeType === 'POSITIONAL' ? limits.max_open_positional : limits.max_open_positions;
  const autoToday = (await env.DB.prepare("SELECT COUNT(*) AS n FROM paper_trades WHERE mode = 'AUTO' AND opened_at >= ? AND status != 'FAILED'").bind(todayStartUtc()).first<{ n: number }>())?.n ?? 0;
  const pnl = await todaysPnl(env);
  const lossLimit = limits.capital_inr ? (limits.capital_inr * limits.daily_loss_limit_pct) / 100 : null;
  const failures: string[] = [];
  const warnings: string[] = [];
  const market = await marketStatus(env);
  if (market.state !== 'OPEN') failures.push(market.holiday ? `NSE holiday today (${market.holiday}) — no F&O trading` : `Market is closed — ${FO_SESSION_TEXT}`);
  if (s?.kill_switch) failures.push('Kill switch is on');
  // A manual trade past the cap goes ahead with a warning (the user decides); an AI/auto trade is blocked.
  if (openOfType >= capOfType) {
    const msg = `${openOfType} open ${tradeType.toLowerCase()} trade(s) — max ${capOfType}`;
    if (mode === 'AUTO') failures.push(msg); else warnings.push(`${msg} — manual trade allowed`);
  }
  // Open trades on this venue (both venues when none is given), used by the two checks below.
  const openTrades = await env.DB.prepare(
    `SELECT id, action, legs_json, expiry, trade_type FROM paper_trades WHERE status IN ('PENDING', 'OPEN', 'CLOSING')${venue ? ' AND venue = ?' : ''}`
  ).bind(...(venue ? [venue] : [])).all<{ id: string; action: string | null; legs_json: string; expiry: string | null; trade_type: string }>();
  // One open trade per strategy: a repeat of an open strategy waits until that trade closes (AI trades are blocked, manual trades warned).
  // Each strategy counts on its own, so a bull put spread and a bear call spread may be open together.
  if (action) {
    const repeat = openTrades.results.find(ot => ot.action === action);
    if (repeat) {
      const msg = `${action.replace(/_/g, ' ')} is already open (trade #${repeat.id}) — one open trade per strategy; size up instead`;
      if (mode === 'AUTO') failures.push(msg); else warnings.push(`${msg} — manual trade allowed`);
    }
  }
  // Deduplication check: prevent placing duplicate trades on identical strikes and expiry while an active position is open.
  if (ticketLegs && ticketLegs.length > 0) {
    const proposedKey = ticketLegs.map(l => `${l.side}:${l.strike}:${l.option_type}`).sort().join('|');

    const duplicate = openTrades.results.find(ot => {
      if (expiry && ot.expiry && ot.expiry !== expiry) return false;
      try {
        const legs = JSON.parse(ot.legs_json) as Array<{ side: string; strike: number; option_type: string }>;
        const openKey = legs.map(l => `${l.side}:${l.strike}:${l.option_type}`).sort().join('|');
        return openKey === proposedKey;
      } catch {
        return false;
      }
    });

    if (duplicate) {
      const legDesc = ticketLegs.map(l => `${l.side} ${l.strike}${l.option_type}`).join(' / ');
      const msg = `An active trade (#${duplicate.id}) with identical legs (${legDesc}) is already open`;
      if (mode === 'AUTO') failures.push(msg); else warnings.push(`${msg} — manual scale-in allowed`);
    }
  }
  // Intraday entries stop at 14:30 IST (or 30 min before the square-off). Positional entries are carried, so they may open until the
  // close — except on the contract's expiry day, when they would be squared off the same afternoon.
  const intradayCut = Math.min(INTRADAY_ENTRY_CUTOFF.min, hhmm(limits.square_off_time_ist) - 30);
  if (tradeType === 'INTRADAY' && istMins() >= intradayCut) failures.push(`No new intraday trades after ${INTRADAY_ENTRY_CUTOFF.time} IST — only positional`);
  if (tradeType === 'POSITIONAL' && expiry && expiry <= istDateStr()) failures.push(`Today is the contract's expiry day (${expiry}) — a positional trade would be squared off today; use Intraday`);
  const breached = lossLimit !== null && pnl <= -lossLimit;
  if (mode === 'AUTO') {
    if (s?.execution_mode !== 'AUTO' || !s.auto_trade_enabled) failures.push('Auto-trade mode is off');
    if (autoToday >= limits.max_auto_trades_per_day) failures.push(`${autoToday} auto trade(s) today — max ${limits.max_auto_trades_per_day}`);
    if (breached) failures.push(`Daily loss limit reached (₹${r2(pnl)} today)`);
  } else if (breached) warnings.push(`Daily loss limit reached (₹${r2(pnl)} today) — manual trade allowed`);
  return { ok: !failures.length, failures, warnings, limits, dailyLossBreached: breached };
}

// Atomically moves an open trade to CLOSING so only one exit path (VPS monitor, AI, manual, cron) acts on it.
// `fencedSince`: refuse when the legs changed after that time (the VPS monitor may still hold the old legs).
export async function claimExit(env: Env, id: string, fencedSince?: string) {
  const r = await env.DB.prepare(`UPDATE paper_trades SET status = 'CLOSING' WHERE id = ? AND status = 'OPEN'${fencedSince ? ' AND (restructured_at IS NULL OR restructured_at < ?)' : ''}`)
    .bind(...(fencedSince ? [id, fencedSince] : [id])).run();
  return r.meta.changes === 1;
}

// Books a closed trade (exit prices per leg), scores it (§7) and notifies. The trade must be CLOSING.
export async function finalizeClose(env: Env, tr: TradeRow, exitLtps: number[], reason: string) {
  const legs = (JSON.parse(tr.legs_json) as TradeLeg[]).map((l, i) => ({ ...l, exit: exitLtps[i] }));
  const exitNet = netOf(legs, exitLtps);
  const qty = tr.lots * tr.lot_size;
  const ch = charges(legs, qty);
  // realized_net / adj_charges: legs an AI restructure already closed (per unit / ₹).
  const pnl = r2((exitNet - tr.entry_net + (tr.realized_net ?? 0)) * qty - ch - (tr.adj_charges ?? 0));
  const result = pnl > 0 ? 'WIN' : pnl < 0 ? 'LOSS' : 'SCRATCH';
  const closedAt = nowIso();
  const upd = await env.DB.prepare("UPDATE paper_trades SET status = 'CLOSED', closed_at = ?, exit_net = ?, exit_reason = ?, charges = ?, pnl = ?, result = ?, legs_json = ?, last_mark = ?, last_mark_at = ? WHERE id = ? AND status = 'CLOSING'")
    .bind(closedAt, exitNet, reason, ch, pnl, result, JSON.stringify(legs), exitNet, closedAt, tr.id).run();
  if (!upd.meta.changes) return null;
  // The closed trade becomes RAG memory (its setup and outcome), so later analyses can recall similar setups. Not awaited.
  // The run that opened this trade (trade_tickets.run_id), so its memory document links back to the run. Null if unknown.
  const runOfTrade = (await env.DB.prepare('SELECT run_id FROM trade_tickets WHERE id = ?').bind(tr.ticket_id).first<{ run_id: string | null }>().catch(() => null))?.run_id ?? null;
  void indexDocumentSafe(env, { ...tradeDocument({ id: tr.id, venue: tr.venue, trade_type: tr.trade_type, action: tr.action, legs, lots: tr.lots, lot_size: tr.lot_size,
    entry_net: tr.entry_net, exit_net: exitNet, pnl, charges: ch, margin_used: tr.margin_used, result, exit_reason: reason, opened_at: tr.opened_at, closed_at: closedAt }), runId: runOfTrade });
  // The closed trade's result feeds the Limits Panel suggestions. Not awaited: a slow AI reply must not delay the close.
  void reviewLimits(env, 'TRADE_CLOSED');
  const ticket = await env.DB.prepare('SELECT predictor_id, refiner_id FROM trade_tickets WHERE id = ?').bind(tr.ticket_id).first<{ predictor_id: string | null; refiner_id: string | null }>();
  const limits = await loadLimits(env);
  const lossLimit = limits.capital_inr ? (limits.capital_inr * limits.daily_loss_limit_pct) / 100 : null;
  const scored = scoreResult(pnl, tr.margin_used, tr.trade_type);
  const sys = await applyResult(env, { id: tr.id, pnl, result: scored, predictorId: ticket?.predictor_id ?? null, refinerId: ticket?.refiner_id ?? null, capital: limits.capital_inr, dailyLossBreached: lossLimit !== null && (await todaysPnl(env)) <= -lossLimit });
  await rewardAllAgents(env, tr.id, pnl, tr.margin_used).catch(e => logSystemError(env, 'rewards.agents', 'WARN', e));
  const icon = result === 'WIN' ? '✅' : result === 'LOSS' ? '🔻' : '➖';
  await recordAgentNotice(env, `Trade ${tr.id}: scored ${scored}; system multiplier ${sys.multiplier}, tier ${sys.tier}`).catch(() => {});
  await sendTelegram(env, `${icon} ${tr.venue} trade closed (${reason.replace(/_/g, ' ')}): ${tr.action} ${tr.lots} lot(s)\nEntry ${tr.entry_net} → exit ${exitNet} · P&L ₹${pnl} after ₹${ch} charges`).catch(() => {});
  return { pnl, result, exitNet };
}

// Fallback marking for paper trades when the VPS exit monitor is silent (option-chain prices, every cron run).
export async function monitorFallback(env: Env) {
  const hb = await env.DB.prepare("SELECT last_seen_at FROM daemon_heartbeats WHERE daemon = 'atb-exit-monitor'").first<{ last_seen_at: string }>();
  const vpsAlive = !!hb && Date.now() - Date.parse(hb.last_seen_at) < 2 * 60_000;
  const open = (await env.DB.prepare("SELECT * FROM paper_trades WHERE status = 'OPEN' AND venue = 'PAPER'").all<TradeRow>()).results;
  const limits = await loadLimits(env);
  const sq = hhmm(limits.square_off_time_ist);
  for (const tr of open) {
    try {
      // The VPS monitor handles it with live prices unless its square-off is 2+ minutes overdue (or a day late).
      if (vpsAlive && !squareOffDue(tr, sq + 2)) continue;
      const q = await chainQuotes(env, JSON.parse(tr.legs_json));
      if (!q) continue;
      const net = netOf(JSON.parse(tr.legs_json), q.ltps);
      const { peak, stop } = trail(tr, net);
      const reason = net >= tr.target ? 'TARGET' : net <= stop ? (stop > tr.stop_loss ? 'TRAILING_STOP' : 'STOP_LOSS') : squareOffDue(tr, sq) ? 'SQUARE_OFF' : null;
      if (reason && (await claimExit(env, tr.id))) await finalizeClose(env, tr, q.ltps, reason);
      else await env.DB.prepare('UPDATE paper_trades SET last_mark = ?, last_mark_at = ?, peak_net = ?, stop_loss = MAX(stop_loss, ?) WHERE id = ?').bind(net, q.ts, peak, stop, tr.id).run();
    } catch (e) {
      await logSystemError(env, 'trades.monitor_fallback', 'ERROR', e, { trade: tr.id });
    }
  }
}
