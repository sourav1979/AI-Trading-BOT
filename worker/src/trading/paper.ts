// Paper venue: fills at the latest option-chain LTP and is tracked on the dashboard with the AI's stop-loss, target
// and trailing rule. Margin is an estimate against the Limits Panel capital — no broker funds are needed.
import type { Env } from '../env';
import { randomId } from '../lib/crypto';
import { nowIso, write } from '../lib/db';
import { istDate } from '../lib/market';
import { sendTelegram } from '../lib/telegram';
import type { Ticket } from '../ai/pipeline';
import { nextTradeNo } from './trade-number';
import { chainQuotes, earliestExpiry, marginEstimate, netOf, r2, type TradeType } from './trades';

export interface OpenRequest { ticketId: string; ticket: Ticket; mode: 'AUTO' | 'MANUAL'; lots: number; lotSize: number; pretrade: unknown; tradeType: TradeType }

// SL, target and the trailing trigger keep their distance from the ticket's entry, re-anchored to the actual fill.
export function anchor(ticket: Ticket, entry: number) {
  const shift = entry - ticket.entry;
  const stop = r2(ticket.stop_loss + shift), target = r2(ticket.target + shift);
  const trail = ticket.trailing ? { activate: r2(ticket.trailing.activate_at + shift), by: r2(ticket.trailing.trail_by) } : null;
  if (!(stop < entry && entry < target)) throw new Error(`Stop-loss ${stop} / entry ${entry} / target ${target} are not in order`);
  return { stop, target, trail };
}

export async function openPaperTrade(env: Env, t: OpenRequest) {
  const legs = t.ticket.legs.map(l => ({ ...l, expiry: t.ticket.expiry }));
  const q = await chainQuotes(env, legs);
  if (!q) throw new Error('No current option prices for the ticket legs');
  const entry = netOf(legs, q.ltps);
  const { stop, target, trail } = anchor(t.ticket, entry);
  const qty = t.lots * t.lotSize;
  const margin = marginEstimate(legs, entry, qty);
  const id = randomId('pt');
  const tradeLegs = legs.map((l, i) => ({ side: l.side, option_type: l.option_type, strike: l.strike, expiry: l.expiry, entry: q.ltps[i] }));
  const expiry = earliestExpiry(legs) ?? istDate();
  const tradeNo = await nextTradeNo(env, expiry, t.ticket.action);
  await write(env, { table: 'paper_trades', op: 'INSERT', source: `trade.open.paper.${t.mode.toLowerCase()}` }, [
    env.DB.prepare(`INSERT INTO paper_trades (id, ticket_id, venue, opened_at, mode, action, legs_json, lots, lot_size, entry_net, stop_loss, initial_stop, target, trail_activate, trail_by, peak_net, status, last_mark, last_mark_at, margin_used, pretrade_json, trade_type, expiry, trade_no, run_id)
      VALUES (?, ?, 'PAPER', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, ?, (SELECT run_id FROM trade_tickets WHERE id = ?))`)
      .bind(id, t.ticketId, nowIso(), t.mode, t.ticket.action, JSON.stringify(tradeLegs), t.lots, t.lotSize, entry, stop, stop, target, trail?.activate ?? null, trail?.by ?? null, entry, entry, q.ts, margin, JSON.stringify(t.pretrade), t.tradeType, expiry, tradeNo, t.ticketId),
    env.DB.prepare("UPDATE trade_tickets SET status = 'TRADED' WHERE id = ?").bind(t.ticketId),
  ]);
  const legText = tradeLegs.map(l => `${l.side} ${l.strike}${l.option_type} @ ${l.entry}`).join(', ');
  await sendTelegram(env, `🧾 PAPER ${t.tradeType} trade opened (${t.mode}): ${t.ticket.action} ${t.lots} lot(s) × ${t.lotSize}\n${legText}\nNet ${entry} · SL ${stop} · Target ${target}${trail ? ` · trail ${trail.by} after ${trail.activate}` : ''} · margin ≈ ₹${margin}${t.tradeType === 'POSITIONAL' ? `\nPositional: carried overnight; squared off ${earliestExpiry(legs)} (expiry day) if SL/target not hit` : ''}`).catch(() => {});
  return { id, venue: 'PAPER' as const, entry, stop, target, margin };
}
