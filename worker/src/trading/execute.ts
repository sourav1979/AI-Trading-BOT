// One entry point for executing an AI ticket and for closing a trade. Trades open only through the AI auto path:
// the Paper/Live switch picks the venue and the ticket decides everything else (holding type, strategy, strikes,
// lots capped by the lot caps, stop-loss, target, trailing stop) — never edited by hand.
import type { Env } from '../env';
import { logSystemError } from '../lib/db';
import { loadLimits } from '../engine/signals';
import type { Ticket } from '../ai/pipeline';
import { openPaperTrade } from './paper';
import { exitLiveTrade, openLiveTrade } from './live';
import { latestFunds } from './live';
import { lotCap } from './rewards';
import { sizeLots, sizingSummary, type Sizing } from './sizing';
import { chainQuotes, claimExit, finalizeClose, hedgeProblem, marginEstimate, netOf, preTradeChecks, todaysPnl, tradingMode, type TradeRow, type TradeType, type Venue } from './trades';
import type { Limits } from '../engine/signals';

// Gathers the live inputs for sizeLots: current premiums, margin per lot, margin already open on this venue, the daily
// loss left (same formula as the ticket validator) and, for LIVE, the broker's latest available margin. The broker's own
// margin check for the final quantity still runs in openLiveTrade.
export async function sizeTicket(env: Env, ticket: Ticket, legs: (Ticket['legs'][number] & { expiry: string })[], venue: Venue, lotSize: number,
  cap: { cap: number; multiplier: number; reasons: string[] }, limits: Limits): Promise<Sizing> {
  const q = await chainQuotes(env, legs);
  const net = q ? netOf(legs, q.ltps) : ticket.entry;
  const open = await env.DB.prepare("SELECT COALESCE(SUM(margin_used), 0) AS m FROM paper_trades WHERE status IN ('PENDING', 'OPEN', 'CLOSING') AND venue = ?")
    .bind(venue).first<{ m: number }>();
  const capital = limits.capital_inr || null;
  const dailyLossLeft = capital ? (capital * limits.daily_loss_limit_pct) / 100 + Math.min(0, await todaysPnl(env)) : null;
  const funds = venue === 'LIVE' ? await latestFunds(env) : null;
  return sizeLots({
    requested: ticket.lots, confidence: Number.isFinite(ticket.confidence) ? ticket.confidence : null, multiplier: cap.multiplier, cap, lotSize,
    riskPerUnit: ticket.entry - ticket.stop_loss, legPremiums: q?.ltps ?? legs.map(() => Math.abs(ticket.entry) / Math.max(1, legs.length)),
    dailyLossLeft, marginPerLot: marginEstimate(legs, net, lotSize),
    availableMargin: venue === 'LIVE' ? (funds?.available_margin ?? funds?.net ?? 0) : null,
    capital, openMargin: open?.m ?? 0,
  });
}

export async function executeTicket(env: Env, ticketId: string, mode: 'AUTO' | 'MANUAL', opts: { venue?: Venue; tradeType?: TradeType } = {}) {
  const t = await env.DB.prepare('SELECT * FROM trade_tickets WHERE id = ?').bind(ticketId).first<Record<string, any>>();
  if (!t) throw new Error('Ticket not found');
  if (t.validation_status !== 'VALIDATED' || t.status !== 'OPEN') throw new Error(`Only open, validated tickets can be executed (this one is ${t.status})`);
  const ticket = JSON.parse(t.final_json) as Ticket;
  if (ticket.action === 'NO_TRADE') throw new Error('The AI recommends no trade');
  const switched = await tradingMode(env);
  const venue: Venue = opts.venue ?? switched;
  if (venue === 'LIVE' && switched !== 'LIVE') throw new Error('Live trading is not switched on — turn on LIVE in Settings → Execution (needs your Telegram approval) or execute as Paper');
  const tradeType: TradeType = opts.tradeType ?? (t.trade_type === 'POSITIONAL' ? 'POSITIONAL' : 'INTRADAY');
  const legs = ticket.legs.map(l => ({ ...l, expiry: ticket.expiry }));
  if (tradeType === 'POSITIONAL') { const h = hedgeProblem(legs); if (h) throw new Error(h); }
  const checks = await preTradeChecks(env, mode, tradeType, ticket.expiry, ticket.legs, ticket.action, venue);
  if (!checks.ok) throw new Error(checks.failures.join('; '));
  const limits = await loadLimits(env);
  const cap = await lotCap(env, limits, [t.predictor_id, t.refiner_id]);
  const cfg = await env.DB.prepare("SELECT lot_size FROM market_config WHERE underlying = 'NIFTY'").first<{ lot_size: number }>();
  const lotSize = cfg?.lot_size ?? 65;
  const sizing = await sizeTicket(env, ticket, legs, venue, lotSize, cap, limits);
  console.log('[sizing]', JSON.stringify({ ticketId, venue, mode, summary: sizingSummary(sizing), reductions: sizing.reductions }));
  if (!sizing.ok) {
    await logSystemError(env, 'trade.sizing', 'WARN', new Error(sizing.refusal ?? 'refused'), { ticketId, venue, sizing: sizingSummary(sizing) });
    throw new Error(`Lot sizing refused: ${sizing.refusal}`);
  }
  const lots = sizing.lots;
  const pretrade = { at: new Date().toISOString(), venue, mode, tradeType, lotsRequested: ticket.lots, lots, lotCap: cap, sizing, submittedQty: lots * lotSize, checks: { failures: checks.failures, warnings: checks.warnings } };
  const req = { ticketId, ticket, mode, lots, lotSize, pretrade, tradeType };
  const res = venue === 'LIVE' ? await openLiveTrade(env, req) : await openPaperTrade(env, req);
  return { ...res, lots, tradeType, sizing: sizingSummary(sizing), warnings: checks.warnings };
}

// Closes a trade by any path (manual button, AI exit, cron square-off). Only one path wins the CLOSING claim.
export async function closeTrade(env: Env, id: string, reason: string) {
  const tr = await env.DB.prepare('SELECT * FROM paper_trades WHERE id = ?').bind(id).first<TradeRow>();
  if (!tr) throw new Error('Trade not found');
  if (!(await claimExit(env, id))) throw new Error(`Trade is ${tr.status}, not OPEN`);
  try {
    if (tr.venue === 'LIVE') {
      const k = await env.DB.prepare('SELECT kill_switch FROM ai_system_settings WHERE id = 1').first<{ kill_switch: number }>();
      if (k?.kill_switch) {
        await env.DB.prepare("UPDATE paper_trades SET status = 'OPEN' WHERE id = ?").bind(id).run();
        throw new Error('Kill switch is on — no orders are sent, including exits');
      }
      const r = await exitLiveTrade(env, tr, reason);
      if (!r) throw new Error('Live exit did not complete — check the broker terminal');
      return r;
    }
    const q = await chainQuotes(env, JSON.parse(tr.legs_json));
    if (!q) { await env.DB.prepare("UPDATE paper_trades SET status = 'OPEN' WHERE id = ?").bind(id).run(); throw new Error('No current option prices to close at'); }
    const prices = tr.last_mark_at && tr.last_mark_at > q.ts && tr.last_mark !== null ? null : q.ltps;
    // Prefer the VPS monitor's live leg prices when they are newer than the last option-chain snapshot.
    const live = prices ? null : await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = ?").bind(`mark.${id}`).first<{ value_json: string }>();
    return await finalizeClose(env, tr, prices ?? (live ? JSON.parse(live.value_json) : q.ltps), reason);
  } catch (e) {
    await logSystemError(env, 'trades.close', 'WARN', e, { trade: id, reason });
    throw e;
  }
}
