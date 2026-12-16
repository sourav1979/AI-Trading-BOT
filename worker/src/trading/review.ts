// AI trade monitoring: intraday every 5 min, positional every 15 min, events checked every minute.
// Deterministic broker protection runs independently, without waiting for these reviews. The model reviews each open
// trade — paper and live — against the latest snapshot and may HOLD, ADJUST (tighten the stop, move the target,
// tighten the trailing rule), RESTRUCTURE (risk-reducing leg changes, see trading/adjust.ts) or EXIT. Deterministic
// code applies the decision and can only reduce risk.
import type { Env } from '../env';
import { logSystemError, nowIso, write } from '../lib/db';
import { reviewReason, type ReviewState } from './review-schedule';
import { computeSnapshot } from '../engine/signals';
import { multiTimeframe } from '../engine/chart';
import { extractJson, route } from '../ai/router';
import { closeTrade } from './execute';
import { MAX_ADJUSTMENTS, remainingMaxLoss, restructureTrade, type LegRef } from './adjust';
import { chainQuotes, r2, type TradeLeg, type TradeRow } from './trades';
import { indexDocumentSafe } from '../ai/rag';
import { reviewDocument } from '../ai/rag-documents';

interface Decision {
  decision: 'HOLD' | 'ADJUST' | 'RESTRUCTURE' | 'EXIT'; stop_loss?: number | null; target?: number | null;
  trailing?: { activate_at: number; trail_by: number } | null; close_legs?: LegRef[]; add_legs?: LegRef[]; reason: string;
}

const legRefs = (v: unknown): LegRef[] => (Array.isArray(v) ? v : []).map((l: any): LegRef => ({
  side: String(l?.side).toUpperCase() === 'SELL' ? 'SELL' : 'BUY', option_type: String(l?.option_type).toUpperCase() === 'PE' ? 'PE' : 'CE', strike: Number(l?.strike),
})).filter(l => Number.isFinite(l.strike));

export async function reviewOpenTrades(env: Env) {
  const open = (await env.DB.prepare("SELECT * FROM paper_trades WHERE status = 'OPEN'").all<TradeRow & { ai_note: string | null; adjustments: number }>()).results;
  if (!open.length) return 0;
  const snap = await computeSnapshot(env);
  if (!snap.live || snap.spot === null || Math.min(snap.dataAges.liveTick ?? Infinity, snap.dataAges.nifty1m ?? Infinity) > 2 || (snap.dataAges.chain ?? Infinity) > 2) return 0;
  const freshVix = (snap.dataAges.vix1m ?? Infinity) <= 2 ? snap.vix : null;
  let chart: Awaited<ReturnType<typeof multiTimeframe>> | null = null;
  let chartLoaded = false;
  let n = 0;
  for (const tr of open) {
    try {
      const previous = await env.DB.prepare('SELECT attempted_at, spot, vix FROM trade_review_schedule WHERE trade_id = ?').bind(tr.id).first<ReviewState>();
      const attempted = nowIso();
      const reason = reviewReason(tr.trade_type, previous, Date.parse(attempted), snap.spot, freshVix);
      if (!reason) continue;
      // Atomic claim prevents duplicate calls from overlapping cron invocations; failures retain the cooldown.
      const [claim] = await write(env, { table: 'trade_review_schedule', op: 'UPSERT', source: 'trades.ai_review_schedule' }, env.DB.prepare(
        `INSERT INTO trade_review_schedule (trade_id, attempted_at, spot, vix, reason) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(trade_id) DO UPDATE SET attempted_at = excluded.attempted_at, spot = excluded.spot, vix = excluded.vix, reason = excluded.reason
         WHERE trade_review_schedule.attempted_at = ?`).bind(tr.id, attempted, snap.spot, freshVix, reason, previous?.attempted_at ?? ''));
      if (!claim.meta.changes) continue;
      if (!chartLoaded) { chart = await multiTimeframe(env).catch(() => null); chartLoaded = true; }
      if (!(await env.DB.prepare("SELECT 1 FROM paper_trades WHERE id = ? AND status = 'OPEN'").bind(tr.id).first())) continue;
      const mark = tr.last_mark ?? tr.entry_net;
      const legs = JSON.parse(tr.legs_json) as TradeLeg[];
      const q = await chainQuotes(env, legs);
      const worst = q ? remainingMaxLoss(legs, q.ltps) : null;
      // The thesis the trade was opened on: the final ticket's rationale and NIFTY levels.
      const tk = await env.DB.prepare('SELECT final_json FROM trade_tickets WHERE id = ?').bind(tr.ticket_id).first<{ final_json: string }>();
      const ticket = tk ? JSON.parse(tk.final_json) : null;
      const credit = tr.entry_net < 0;
      const shorts = legs.filter(l => l.side === 'SELL').map(l => ({ strike: l.strike, option_type: l.option_type, distancePts: snap.spot !== null ? r2(l.option_type === 'CE' ? l.strike - snap.spot : snap.spot - l.strike) : null }));
      const thesis = { direction: ticket?.direction ?? null, rationale: ticket?.rationale ?? null, niftyInvalidation: ticket?.nifty_invalidation ?? null, niftyTarget: ticket?.nifty_target ?? null,
        kind: `${credit ? 'credit (theta / short premium)' : 'debit (long premium)'}${legs.some(l => l.side === 'SELL' && !legs.some(b => b.side === 'BUY' && b.option_type === l.option_type)) ? ', naked short' : ''}`, shortStrikes: shorts };
      const res = await route(env, 'analysis', 'REVIEW', {
        system: `You monitor an open ${tr.trade_type === 'POSITIONAL' ? `POSITIONAL NIFTY options trade (carried overnight; force-closed on its expiry day ${tr.expiry}; judge it on its multi-day thesis, not today's session alone)` : 'intraday NIFTY options trade (squared off this afternoon)'} for an automated system. Decide from the live snapshot whether to HOLD, ADJUST, RESTRUCTURE or EXIT. multiTimeframeChart is the NIFTY chart (broker feed, up to the latest tick) summarised on every timeframe from 5 minutes to 5 years — use it to judge whether the move against or for the trade is noise on a short timeframe or a trend change on the higher ones.
- Prices are net premium per unit (sum of BUY leg prices minus SELL leg prices); the position profits when the net premium rises (a credit trade's net is negative and gains as it rises toward 0).
- ADJUST may raise stop_loss (never lower it), move target (it must stay above the current net premium), or set/tighten a trailing rule {activate_at, trail_by}. Protect profit: once the trade is well in profit, tighten the trailing stop (smaller trail_by) or raise the stop to lock in gains rather than exiting while the move is still working.
- RESTRUCTURE changes legs to reduce risk (at most ${MAX_ADJUSTMENTS} per trade; ${tr.adjustments ?? 0} used): add a BUY hedge further OTM than a short of the same type (naked short → spread, strangle → iron condor); close legs (e.g. the threatened short side, or a short together with its hedge); or roll a threatened short further OTM (close it and add a SELL of the same type further out). Never add a new short except as such a roll, never leave a short without its hedge, keep the same expiry and lots, and use strikes from snapshot.options.quotes. The worst-case loss from now must not increase (now ${worst === null ? 'unknown' : worst === Infinity ? 'unlimited' : `${worst} per unit`}). Give stop_loss and target for the NEW structure's net premium: stop_loss < new net < target, and the new stop may not risk more per unit than the current one (current net ${q ? r2(q.ltps.reduce((a, p, i) => a + (legs[i].side === 'BUY' ? p : -p), 0)) : mark}, stop ${tr.stop_loss}).
- EXIT only when the thesis the trade was opened on (thesis: rationale, NIFTY invalidation/target levels) no longer holds and a restructure would not fix it.
${credit
  ? `- This is a CREDIT (theta) trade: it profits from time decay while NIFTY stays away from the short strike(s). Valid exit reasons: NIFTY breaches the invalidation level (${thesis.niftyInvalidation ?? 'not set'}) or moves decisively toward a short strike (thesis.shortStrikes[].distancePts shrinking fast), a sharp IV spike, or a hard block in snapshot.blocks other than the no-fresh-entries window. NOT exit reasons: snapshot.debitBlocks (exhaustion, volatility confidence, premium breakeven — they gate option BUYING and were often the reason this trade was chosen), a single indicator flip (e.g. one MACD cross) while price has not moved against the position, or a small mark-to-market wobble. Stop-loss, target and trailing stop are enforced automatically, so do not exit just to take a profit that is still growing.`
  : `- This is a DEBIT trade: it needs the move to continue. Exit when momentum is gone (direction flipped, exhaustion near the target, NIFTY past the invalidation level ${thesis.niftyInvalidation ?? 'not set'}) or time is running out near square-off.`}
Reply with ONLY JSON: {"decision":"HOLD|ADJUST|RESTRUCTURE|EXIT","stop_loss":number|null,"target":number|null,"trailing":{"activate_at":number,"trail_by":number}|null,"close_legs":[{"side":"BUY|SELL","option_type":"CE|PE","strike":24500}],"add_legs":[{"side":"BUY|SELL","option_type":"CE|PE","strike":24800}],"reason":"one or two sentences"}`,
        messages: [{ role: 'user', content: JSON.stringify({ trade: { venue: tr.venue, action: tr.action, legs: legs.map((l, i) => ({ side: l.side, option_type: l.option_type, strike: l.strike, entry: l.entry, ltp: q?.ltps[i] ?? null })), lots: tr.lots, entry: tr.entry_net, currentNet: mark, stop_loss: tr.stop_loss, target: tr.target, trailing: tr.trail_activate !== null ? { activate_at: tr.trail_activate, trail_by: tr.trail_by } : null, peak: tr.peak_net, openedAt: tr.opened_at, tradeType: tr.trade_type, expiry: tr.expiry, restructuresUsed: tr.adjustments ?? 0, worstCaseLossPerUnit: worst === Infinity ? 'unlimited' : worst }, thesis, snapshot: snap, multiTimeframeChart: chart }) }],
        maxTokens: 2000,
        json: true,
      }, { tag: { tradeId: tr.id } });
      const d = extractJson<Decision>(res.text);
      const applied: Record<string, unknown> = {};
      let note = `${d.decision}: ${String(d.reason).slice(0, 300)}`;
      if (d.decision === 'EXIT') {
        await env.DB.prepare('UPDATE paper_trades SET ai_note = ?, ai_reviewed_at = ? WHERE id = ?').bind(`EXIT: ${String(d.reason).slice(0, 300)}`, nowIso(), tr.id).run();
        await closeTrade(env, tr.id, 'AI_EXIT');
        applied.exit = true;
      } else if (d.decision === 'RESTRUCTURE') {
        try {
          const r = await restructureTrade(env, tr, { close_legs: legRefs(d.close_legs), add_legs: legRefs(d.add_legs), stop_loss: Number(d.stop_loss), target: Number(d.target), trailing: d.trailing ?? null }, String(d.reason ?? ''));
          Object.assign(applied, { restructure: r });
          note = '';   // restructureTrade wrote the note
        } catch (e) {
          applied.rejected = (e as Error).message.slice(0, 500);
          note = `RESTRUCTURE rejected (${applied.rejected}): ${String(d.reason).slice(0, 200)}`;
        }
      } else if (d.decision === 'ADJUST') {
        // Only risk-reducing changes are applied.
        if (Number.isFinite(d.stop_loss) && d.stop_loss! > tr.stop_loss && d.stop_loss! < mark) applied.stop_loss = r2(d.stop_loss!);
        if (Number.isFinite(d.target) && d.target! > mark) applied.target = r2(d.target!);
        const t = d.trailing;
        if (t && Number.isFinite(t.activate_at) && Number.isFinite(t.trail_by) && t.trail_by > 0) {
          const tighter = tr.trail_by === null || (t.trail_by <= tr.trail_by && t.activate_at <= (tr.trail_activate ?? Infinity));
          if (tighter) { applied.trail_activate = r2(t.activate_at); applied.trail_by = r2(t.trail_by); }
        }
        const sets = Object.keys(applied);
        if (sets.length) await env.DB.prepare(`UPDATE paper_trades SET ${sets.map(k => `${k} = ?`).join(', ')} WHERE id = ? AND status = 'OPEN'`).bind(...Object.values(applied), tr.id).run();
      }
      if (d.decision !== 'EXIT' && note) await env.DB.prepare('UPDATE paper_trades SET ai_note = ?, ai_reviewed_at = ? WHERE id = ?').bind(note, nowIso(), tr.id).run();
      const revRes = await env.DB.prepare('INSERT INTO trade_reviews (trade_id, provider_id, decision, applied_json, reason) VALUES (?, ?, ?, ?, ?)')
        .bind(tr.id, res.providerId, d.decision, JSON.stringify(applied), String(d.reason ?? '').slice(0, 1000)).run();
      const reviewId = (revRes as any)?.meta?.last_row_id;
      if (reviewId) {
        await indexDocumentSafe(env, reviewDocument({
          id: reviewId,
          trade_id: tr.id,
          decision: d.decision,
          reason: String(d.reason ?? ''),
          applied_json: JSON.stringify(applied),
          at: nowIso(),
          model: res.model,
        }));
      }
      n++;
    } catch (e) {
      // Shown on the trade's AI monitor, so a missed review says why instead of "not reviewed yet" (the deterministic
      // stop, trail and target keep protecting the trade meanwhile).
      const why = (e as Error).message.slice(0, 260);
      await env.DB.prepare('UPDATE paper_trades SET ai_note = ? WHERE id = ? AND status = ?').bind(`Review unavailable: ${why}`, tr.id, 'OPEN').run().catch(() => {});
      await logSystemError(env, 'trades.ai_review', 'WARN', e, { trade: tr.id });
    }
  }
  return n;
}
