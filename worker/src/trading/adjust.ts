// AI restructuring of an open trade (trade review agent): risk-reducing leg changes only. Allowed: buy a hedge further
// OTM than a short leg of the same type (naked short → spread, strangle → iron condor), close legs, or roll a short
// further OTM (close it and sell the same type further out). Refused unless the worst-case loss from now (held to
// expiry) does not grow, no short loses its hedge, a positional trade stays fully hedged and the new stop risks no
// more than the old one. While it runs the trade is held in CLOSING (the single-writer lock that exits use);
// restructured_at then fences the VPS exit monitor for 30 s so it re-reads the new legs before marking or exiting.
import type { Env } from '../env';
import { nowIso } from '../lib/db';
import { sendTelegram } from '../lib/telegram';
import { loadLimits } from '../engine/signals';
import { adjustLiveLegs } from './live';
import { chainQuotes, charges, claimExit, defaultTrailing, hedgeProblem, hhmm, marginEstimate, netOf, r2, squareOffDue, type TradeLeg, type TradeRow } from './trades';

export const MAX_ADJUSTMENTS = 3;
export const FENCE_MS = 30_000;
export interface LegRef { side: 'BUY' | 'SELL'; option_type: 'CE' | 'PE'; strike: number }
export interface Restructure { close_legs: LegRef[]; add_legs: LegRef[]; stop_loss: number; target: number; trailing?: { activate_at: number; trail_by: number } | null }

const sgn = (l: { side: string }) => (l.side === 'BUY' ? 1 : -1);
const key = (l: LegRef) => `${l.side} ${l.strike}${l.option_type}`;
const nakedCount = (legs: LegRef[]) => legs.filter(l => l.side === 'SELL' && !legs.some(b => b.side === 'BUY' && b.option_type === l.option_type)).length;
// A BUY of this type and strike would protect a short of the same type: further OTM than at least one short.
const hedges = (b: LegRef, legs: LegRef[]) => legs.some(s => s.side === 'SELL' && s.option_type === b.option_type && (b.option_type === 'CE' ? b.strike > s.strike : b.strike < s.strike));

// Worst further loss per unit if held to expiry, from current prices: current value − lowest expiry payoff.
// Infinity when short calls outnumber long calls (the loss is unbounded as NIFTY rises).
export function remainingMaxLoss(legs: LegRef[], ltps: number[]): number {
  if (legs.reduce((a, l) => a + (l.option_type === 'CE' ? sgn(l) : 0), 0) < 0) return Infinity;
  const payoff = (s: number) => legs.reduce((a, l) => a + sgn(l) * Math.max(l.option_type === 'CE' ? s - l.strike : l.strike - s, 0), 0);
  const worst = Math.min(...[0, ...legs.map(l => l.strike)].map(payoff));   // piecewise linear: lowest at a kink or at 0
  return r2(netOf(legs, ltps) - worst);
}

export interface Plan { ok: boolean; problems: string[]; closeIdx: number[]; netBefore: number; netAfter: number; lossBefore: number; lossAfter: number }

// Pure check of an AI restructure against the trade's legs at current prices (ltps for the legs, addLtps for adds).
export function planRestructure(tr: Pick<TradeRow, 'trade_type' | 'stop_loss'>, legs: TradeLeg[], ltps: number[], plan: Restructure, addLtps: number[]): Plan {
  const problems: string[] = [];
  const closeIdx: number[] = [];
  for (const c of plan.close_legs) {
    const i = legs.findIndex((l, j) => !closeIdx.includes(j) && l.side === c.side && l.option_type === c.option_type && l.strike === c.strike);
    if (i < 0) problems.push(`${key(c)} is not a leg of this trade`);
    else closeIdx.push(i);
  }
  const kept = legs.filter((_, i) => !closeIdx.includes(i));
  const closed = closeIdx.map(i => legs[i]);
  const after: LegRef[] = [...kept, ...plan.add_legs];
  if (!plan.close_legs.length && !plan.add_legs.length) problems.push('no leg change — use ADJUST for stop/target changes');
  if (!after.length) problems.push('closing every leg is an EXIT, not a restructure');
  for (const a of plan.add_legs) {
    if (after.filter(l => l.option_type === a.option_type && l.strike === a.strike).length > 1) problems.push(`${key(a)}: that strike is already in the trade`);
    if (a.side === 'BUY' && !hedges(a, after)) problems.push(`${key(a)}: an added BUY must hedge a short of the same type (further OTM)`);
  }
  for (const ot of ['CE', 'PE'] as const) {
    const newShorts = plan.add_legs.filter(a => a.side === 'SELL' && a.option_type === ot).sort((x, y) => x.strike - y.strike);
    const oldShorts = closed.filter(c => c.side === 'SELL' && c.option_type === ot).sort((x, y) => x.strike - y.strike);
    if (newShorts.length > oldShorts.length) problems.push(`a new ${ot} short is only allowed as a roll of a closed ${ot} short`);
    else newShorts.forEach((n, i) => {
      const o = ot === 'CE' ? oldShorts[oldShorts.length - newShorts.length + i] : oldShorts[i];
      if (ot === 'CE' ? n.strike <= o.strike : n.strike >= o.strike) problems.push(`${key(n)}: a rolled short must be further OTM than ${key(o)}`);
    });
  }
  if (nakedCount(after) > nakedCount(legs)) problems.push('the change would leave a short leg without its hedge');
  if (tr.trade_type === 'POSITIONAL') {
    const h = hedgeProblem(after.map(l => ({ ...l, expiry: legs[0]?.expiry ?? '' })));
    if (h) problems.push(h);
  }
  const afterLtps = [...ltps.filter((_, i) => !closeIdx.includes(i)), ...addLtps];
  const netBefore = netOf(legs, ltps), netAfter = netOf(after, afterLtps);
  const lossBefore = remainingMaxLoss(legs, ltps), lossAfter = remainingMaxLoss(after, afterLtps);
  if (lossAfter > lossBefore + 0.01) problems.push(`worst-case loss from now would rise from ${lossBefore} to ${lossAfter} per unit`);
  if (!(plan.stop_loss < netAfter && netAfter < plan.target)) problems.push(`stop ${plan.stop_loss} / new net ${netAfter} / target ${plan.target} are not in order`);
  else if (netAfter - plan.stop_loss > netBefore - tr.stop_loss + 0.01) problems.push(`the new stop risks ${r2(netAfter - plan.stop_loss)} per unit, more than the current ${r2(netBefore - tr.stop_loss)}`);
  const t = plan.trailing;
  if (t && !(t.activate_at > netAfter && t.activate_at <= plan.target && t.trail_by > 0 && t.activate_at - t.trail_by >= plan.stop_loss)) problems.push('trailing rule is not sane for the new structure');
  return { ok: !problems.length, problems, closeIdx, netBefore, netAfter, lossBefore, lossAfter };
}

// Validates and applies an AI restructure (paper at option-chain prices, live through broker orders).
export async function restructureTrade(env: Env, tr: TradeRow & { adjustments?: number }, plan: Restructure, reason: string) {
  const limits = await loadLimits(env);
  if ((tr.adjustments ?? 0) >= MAX_ADJUSTMENTS) throw new Error(`already restructured ${MAX_ADJUSTMENTS} times — exit instead`);
  if (squareOffDue(tr, hhmm(limits.square_off_time_ist) - 15)) throw new Error('within 15 minutes of the square-off — no restructuring');
  const legs = JSON.parse(tr.legs_json) as TradeLeg[];
  const expiry = legs[0].expiry;
  const adds = plan.add_legs.map(l => ({ ...l, expiry }));
  const q = await chainQuotes(env, legs);
  const qa = adds.length ? await chainQuotes(env, adds) : { ltps: [] as number[], ts: '' };
  if (!q || !qa) throw new Error('no current option prices for the legs');
  const p = planRestructure(tr, legs, q.ltps, plan, qa.ltps);
  if (!p.ok) throw new Error(p.problems.join('; '));
  if (!(await claimExit(env, tr.id))) throw new Error(`trade is ${tr.status}, not OPEN`);
  try {
    let closed: { idx: number; price: number }[];
    let added: { leg: TradeLeg; price: number }[];
    let problems: string[] = [];
    if (tr.venue === 'LIVE') {
      const k = await env.DB.prepare('SELECT kill_switch FROM ai_system_settings WHERE id = 1').first<{ kill_switch: number }>();
      if (k?.kill_switch) throw new Error('Kill switch is on — no orders are sent');
      const r = await adjustLiveLegs(env, tr, p.closeIdx.map(i => legs[i]), adds);
      closed = r.closed.map(c => ({ idx: p.closeIdx[c.pos], price: c.price }));
      added = r.added;
      problems = r.problems;
    } else {
      closed = p.closeIdx.map(i => ({ idx: i, price: q.ltps[i] }));
      added = adds.map((l, i) => ({ leg: { side: l.side, option_type: l.option_type, strike: l.strike, expiry, entry: qa.ltps[i] }, price: qa.ltps[i] }));
    }
    const qty = tr.lots * tr.lot_size;
    const closedLegs = closed.map(c => ({ ...legs[c.idx], exit: c.price }));
    const realized = r2(closedLegs.reduce((a, l) => a + sgn(l) * ((l.exit ?? 0) - l.entry), 0));
    const ch = closedLegs.length ? charges(closedLegs, qty) : 0;
    const gone = new Set(closed.map(c => c.idx));
    const newLegs: TradeLeg[] = [...legs.filter((_, i) => !gone.has(i)), ...added.map(a => ({ ...a.leg, entry: a.price }))];
    const marks = [...q.ltps.filter((_, i) => !gone.has(i)), ...added.map(a => a.price)];
    const net = netOf(newLegs, marks);
    const entryNet = r2(newLegs.reduce((a, l) => a + sgn(l) * l.entry, 0));
    // Complete change: the AI's levels, re-anchored to the actual net. Partial (live): keep the old distances.
    const full = !problems.length && closed.length === p.closeIdx.length && added.length === adds.length;
    const shift = net - p.netAfter;
    const stop = full ? r2(plan.stop_loss + shift) : r2(net - (p.netBefore - tr.stop_loss));
    const target = full ? r2(plan.target + shift) : r2(net + (tr.target - p.netBefore));
    const dt = defaultTrailing(net, target);   // the restructured trade keeps a trailing stop to protect profit
    const trail = full && plan.trailing ? { activate: r2(plan.trailing.activate_at + shift), by: r2(plan.trailing.trail_by) } : dt ? { activate: dt.activate_at, by: dt.trail_by } : null;
    const note = `RESTRUCTURE: ${[...closedLegs.map(l => `closed ${l.side} ${l.strike}${l.option_type} @ ${l.exit}`), ...added.map(a => `added ${a.leg.side} ${a.leg.strike}${a.leg.option_type} @ ${a.price}`)].join(', ')} — ${reason}`.slice(0, 600);
    await env.DB.batch([
      env.DB.prepare(`UPDATE paper_trades SET status = 'OPEN', legs_json = ?, entry_net = ?, realized_net = realized_net + ?, adj_charges = adj_charges + ?, adjustments = adjustments + 1,
        restructured_at = ?, stop_loss = ?, initial_stop = ?, target = ?, trail_activate = ?, trail_by = ?, peak_net = ?, last_mark = ?, last_mark_at = ?, margin_used = COALESCE(?, margin_used),
        ai_note = ?, ai_reviewed_at = ?, error = ? WHERE id = ? AND status = 'CLOSING'`)
        .bind(JSON.stringify(newLegs), entryNet, realized, ch, nowIso(), stop, stop, target, trail?.activate ?? null, trail?.by ?? null, net, net, nowIso(),
          tr.venue === 'PAPER' ? marginEstimate(newLegs, net, qty) : null, note, nowIso(), problems.length ? `restructure incomplete: ${problems.join('; ')}`.slice(0, 500) : null, tr.id),
      // Old per-leg marks no longer match the legs; the monitor posts fresh ones after the fence.
      env.DB.prepare('DELETE FROM agent_state WHERE key = ?').bind(`mark.${tr.id}`),
    ]);
    await sendTelegram(env, `${problems.length ? '🚨' : '🔧'} ${tr.venue} trade restructured by the AI (${tr.action}): ${note}\nNet ${net} · SL ${stop} · target ${target} · worst-case loss/unit ${p.lossBefore} → ${p.lossAfter}${problems.length ? `\nINCOMPLETE: ${problems.join('; ')} — check the broker terminal.` : ''}`).catch(() => {});
    return { closed: closedLegs.length, added: added.length, net, stop, target, lossBefore: p.lossBefore, lossAfter: p.lossAfter, problems };
  } catch (e) {
    await env.DB.prepare("UPDATE paper_trades SET status = 'OPEN' WHERE id = ? AND status = 'CLOSING'").bind(tr.id).run();
    throw e;
  }
}
