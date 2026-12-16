// §7 reward and punishment: confidence multipliers, streaks and penalty tiers for the prediction model, the
// refiner model and the whole system. Only a profitable closed trade is rewarded — an INTRADAY trade only when it
// made more than 0.25% of the margin it used (scoreResult); suggesting or executing a trade earns nothing. Losses and
// intraday results at or below 0.25% are punished (-0.1). A trading day with no executed trade is punished (-1.0) for the
// system and each model that answered that day (user decision 2026-10-15, replaces the 2026-10-13 no-penalty rule).
import type { Env } from '../env';
import { requestApproval } from '../agents/core';
import { adjustTrust } from '../agents/coordinator';
import { logSystemError, nowIso } from '../lib/db';
import type { Limits } from '../engine/signals';

export interface Regime { party: string; multiplier: number; status: 'TRUSTED' | 'PUNISHED'; win_streak: number; loss_streak: number; tier: number; recovery_requested_at: string | null; points?: number }

const r2 = (v: number) => Math.round(v * 100) / 100;

export async function regime(env: Env, party: string): Promise<Regime> {
  const r = await env.DB.prepare('SELECT * FROM regime_state WHERE party = ?').bind(party).first<Regime>();
  return r ?? { party, multiplier: 1, status: 'TRUSTED', win_streak: 0, loss_streak: 0, tier: 0, recovery_requested_at: null, points: 1 };
}

// AI model points (user decision 2026-11-02): a model's multiplier stays 1.00. Its points start at 1.00 and move by
// +0.05 per correct direction call and −0.05 per wrong one, within 0–1. Below 0.20 the model is NOT TRUSTED (status PUNISHED).
export const MODEL_POINT_STEP = 0.05;
export const MODEL_TRUST_MIN_POINTS = 0.2;

// Once per IST day (the agent_state marker keeps an EOD retry from counting twice). `since` is the day's start.
export async function updateModelPoints(env: Env, date: string, since: string) {
  const key = `model.points.${date}`;
  if (await env.DB.prepare('SELECT 1 FROM agent_state WHERE key = ?').bind(key).first()) return;
  const rows = (await env.DB.prepare(`SELECT provider_id AS id, SUM(CASE WHEN direction_correct = 1 THEN 1 ELSE 0 END) AS right_calls,
      SUM(CASE WHEN direction_correct = 0 THEN 1 ELSE 0 END) AS wrong_calls
    FROM ai_model_votes WHERE at >= ? AND status = 'OK' AND direction_correct IS NOT NULL GROUP BY provider_id`)
    .bind(since).all<{ id: string; right_calls: number; wrong_calls: number }>()).results;
  const at = nowIso();
  const stmts = rows.map(r => env.DB.prepare(`INSERT INTO regime_state (party, multiplier, status, win_streak, loss_streak, tier, recovery_requested_at, updated_at, points)
      VALUES (?1, 1, CASE WHEN MAX(0, MIN(1, 1 + ?2)) < ?3 THEN 'PUNISHED' ELSE 'TRUSTED' END, 0, 0, 0, NULL, ?4, MAX(0, MIN(1, 1 + ?2)))
      ON CONFLICT(party) DO UPDATE SET points = MAX(0, MIN(1, regime_state.points + ?2)),
        status = CASE WHEN MAX(0, MIN(1, regime_state.points + ?2)) < ?3 THEN 'PUNISHED' ELSE 'TRUSTED' END, updated_at = ?4`)
    .bind(r.id, r2((r.right_calls - r.wrong_calls) * MODEL_POINT_STEP), MODEL_TRUST_MIN_POINTS, at));
  stmts.push(env.DB.prepare("INSERT OR IGNORE INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)").bind(key, JSON.stringify({ models: rows.length }), at));
  if (stmts.length) await env.DB.batch(stmts);
}

// Lots per trade (AI_TRADING_AGENTS.md §3, confirmed by the user 2026-10-26): at least MIN_LOTS, at most HARD_MAX_LOTS
// and never more than the Limits Panel allows.
export const MIN_LOTS = 5;
export const HARD_MAX_LOTS = 50;

export function learningCapState(enabled: boolean, value: string | null, updatedAt: string | null, now = Date.now()) {
  // A missed EOD job must not leave an old learning restriction in force indefinitely.
  const expiresAt = updatedAt && Number.isFinite(Date.parse(updatedAt)) ? new Date(Date.parse(updatedAt) + 36 * 3600_000).toISOString() : null;
  return { enabled, active: enabled && value === 'true' && !!expiresAt && Date.parse(expiresAt) > now,
    expiresAt, reason: 'No measured improvement in trade suggestions or execution' };
}

// Lots for an order: the requested count, never above the cap. Throws when the cap is below the minimum, so a trade is
// never sized below MIN_LOTS and never resized up from a smaller ticket.
export function orderLots(requested: number, cap: number): number {
  if (cap < MIN_LOTS) throw new Error(`lot cap ${cap} is below the minimum of ${MIN_LOTS} lots`);
  const lots = Math.min(Math.floor(requested), cap);
  if (lots < MIN_LOTS) throw new Error(`${requested} lot(s) is below the minimum of ${MIN_LOTS} lots`);
  return lots;
}

// Lot cap for the next trade: the lowest multiplier and the highest tier among the parties govern.
export async function lotCap(env: Env, limits: Limits, parties: (string | null | undefined)[]) {
  const states = await Promise.all(['SYSTEM', 'LOCAL', ...parties.filter((p): p is string => !!p)].map(p => regime(env, p)));
  const mult = Math.min(...states.map(s => s.multiplier));
  const tier = Math.max(...states.map(s => s.tier));
  let cap = Math.min(limits.max_lots, HARD_MAX_LOTS);
  const reasons = [`Limits Panel max ${limits.max_lots}, ceiling ${HARD_MAX_LOTS}, minimum ${MIN_LOTS}`];
  if (mult < limits.muzzle_multiplier_threshold) { cap = Math.min(cap, limits.muzzle_lots); reasons.push(`muzzle: multiplier ${mult} < ${limits.muzzle_multiplier_threshold}`); }
  if (tier === 1) { cap = Math.min(cap, 10); reasons.push('Tier 1: cap 10'); }
  if (tier === 2) { cap = Math.min(cap, 10); reasons.push('Tier 2: cap 10'); }
  if (tier >= 3) { cap = Math.min(cap, 5); reasons.push(`Tier ${tier}: cap 5`); }
  // Daily Learning: three or more losing trades in a row (SYSTEM) → at most 2 lots until a winning trade breaks the streak.
  const sys = states.find(s => s.party === 'SYSTEM');
  if (sys && sys.loss_streak >= 3) { cap = Math.min(cap, MIN_LOTS); reasons.push(`${sys.loss_streak} losses in a row: cap ${MIN_LOTS}`); }
  // Improvement check: the last evaluated day had a component with no logged change or measured gain → cap at the minimum.
  const improvementCap = await env.DB.prepare("SELECT value_json, updated_at FROM agent_state WHERE key = 'learning.lot_cap'").first<{ value_json: string; updated_at: string }>();
  const learning = learningCapState(limits.learning_lot_cap_enabled === 1, improvementCap?.value_json ?? null, improvementCap?.updated_at ?? null);
  if (learning.active) { cap = Math.min(cap, MIN_LOTS); reasons.push(`no measured improvement yesterday: cap ${MIN_LOTS}, expires ${learning.expiresAt}`); }
  return { cap, multiplier: mult, tier, reasons, learning };
}

export const INTRADAY_MIN_RETURN = 0.0025;   // 0.25% of the trade's margin (reward line and miss line are the same)
export type ScoreResult = 'WIN' | 'LOSS' | 'SCRATCH' | 'UNDER_MIN_RETURN';

// How a closed trade is scored. INTRADAY with a known margin: more than 0.25% of the margin → WIN; a loss → LOSS;
// anything else (a small profit or flat) → UNDER_MIN_RETURN, punished like a loss. Positional: by the sign of the P&L.
export function scoreResult(pnl: number, margin: number | null | undefined, tradeType: string | null | undefined): ScoreResult {
  if (tradeType !== 'POSITIONAL' && margin && margin > 0) return pnl > margin * INTRADAY_MIN_RETURN ? 'WIN' : pnl < 0 ? 'LOSS' : 'UNDER_MIN_RETURN';
  return pnl > 0 ? 'WIN' : pnl < 0 ? 'LOSS' : 'SCRATCH';
}

// Severe penalty for a trading day with no executed trade (the system and each model that answered that day).
export const NO_TRADE_DAY_PENALTY = 1.0;
// Disabled (user decision 2026-11-02): a day with no executed trade no longer punishes the system or the AI models.
// Kept as a named no-op so the EOD job's call site and the ledger history stay unchanged.
export async function applyNoTradeDayPenalty(_env: Env, _date: string, _partyIds: string[]) {
  return;
}

// Applies one closed trade to every scored party and escalates tiers. Returns the system state afterwards.
export async function applyResult(env: Env, t: { id: string; pnl: number; result: ScoreResult; predictorId: string | null; refinerId: string | null; capital: number | null; dailyLossBreached: boolean }) {
  // The local models' forecast feeds every trade, so they are scored with it like the system.
  const parties: [string, string][] = [['SYSTEM', 'SYSTEM'], ['LOCAL', 'LOCAL']];
  if (t.predictorId && t.predictorId === t.refinerId) parties.push([t.predictorId, 'BOTH']);
  else {
    if (t.predictorId) parties.push([t.predictorId, 'PREDICTOR']);
    if (t.refinerId) parties.push([t.refinerId, 'REFINER']);
  }
  // User decision 2026-11-02: the system, the local models and the AI models take no punishment for a losing or small
  // trade (no multiplier cut, no PUNISHED status, no penalty tier). A win still raises the multiplier. Trade agents are
  // penalised through trust instead (trading/daily-roi.ts).
  let system: Regime | null = null;
  for (const [party, role] of parties) {
    const s = await regime(env, party);
    const before = s.multiplier;
    if (t.result === 'WIN') { s.multiplier = r2(Math.min(1, s.multiplier + 0.05)); s.status = (s.points ?? 1) >= MODEL_TRUST_MIN_POINTS ? 'TRUSTED' : s.status; s.win_streak++; s.loss_streak = 0; }
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO regime_state (party, multiplier, status, win_streak, loss_streak, tier, recovery_requested_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        ON CONFLICT(party) DO UPDATE SET multiplier = ?2, status = ?3, win_streak = ?4, loss_streak = ?5, tier = ?6, recovery_requested_at = ?7, updated_at = ?8`)
        .bind(party, s.multiplier, s.status, s.win_streak, s.loss_streak, s.tier, s.recovery_requested_at, nowIso()),
      env.DB.prepare('INSERT INTO reward_ledger (party, role, trade_id, result, pnl, multiplier_before, multiplier_after, tier_after) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(party, role, t.id, t.result, t.pnl, before, s.multiplier, s.tier),
    ]);
    if (party === 'SYSTEM') system = s;
    await maybeRequestRecovery(env, s);
  }
  return system!;
}

// Tier 1/2 recover after 2 wins in a row, Tier 3/4 after 5 paper wins in a row — each plus the user's Proceed.
async function maybeRequestRecovery(env: Env, s: Regime) {
  const needed = s.tier >= 3 ? 5 : 2;
  if (s.tier === 0 || s.win_streak < needed || s.recovery_requested_at) return;
  try {
    await requestApproval(env, {
      kind: 'TIER_RECOVERY', expiresMin: 24 * 60, payload: { party: s.party, tier: s.tier },
      text: `🟢 Recovery: ${s.party === 'SYSTEM' ? 'the system' : `model ${s.party}`} has ${s.win_streak} wins in a row in Tier ${s.tier}.\nProceed = lift the penalty tier (multiplier stays ${s.multiplier}). Hold = keep the tier.`,
    });
    await env.DB.prepare('UPDATE regime_state SET recovery_requested_at = ? WHERE party = ?').bind(nowIso(), s.party).run();
  } catch (e) {
    await logSystemError(env, 'rewards.recovery', 'WARN', e);
  }
}

// Applies Proceed decisions on recovery requests (called by the analysis cron).
export async function applyRecoveryDecisions(env: Env) {
  await env.DB.prepare("UPDATE telegram_approvals SET status = 'PROCEED', decided_at = ? WHERE kind = 'TIER_RECOVERY' AND status = 'PENDING'").bind(nowIso()).run();
  const rows = await env.DB.prepare("SELECT id, status, payload_json FROM telegram_approvals WHERE kind = 'TIER_RECOVERY' AND status IN ('PROCEED', 'HOLD', 'EXPIRED') AND applied_at IS NULL").all<{ id: string; status: string; payload_json: string }>();
  for (const r of rows.results) {
    const { party } = JSON.parse(r.payload_json ?? '{}');
    if (party && r.status === 'PROCEED') await env.DB.prepare("UPDATE regime_state SET tier = 0, status = 'TRUSTED', recovery_requested_at = NULL, updated_at = ? WHERE party = ? AND tier > 0 AND win_streak >= CASE WHEN tier >= 3 THEN 5 ELSE 2 END").bind(nowIso(), party).run();
    // Hold / no reply: the tier stays; a new request is made after the next qualifying win.
    if (party && r.status !== 'PROCEED') await env.DB.prepare('UPDATE regime_state SET recovery_requested_at = NULL WHERE party = ?').bind(party).run();
    if (party && r.status === 'PROCEED') await env.DB.prepare('UPDATE regime_state SET recovery_requested_at = NULL WHERE party = ?').bind(party).run();
    await env.DB.prepare('UPDATE telegram_approvals SET applied_at = ? WHERE id = ?').bind(nowIso(), r.id).run();
  }
}

// Agent reward (user decision 2026-10-28): every agent is rewarded for each profitable closed trade by its return on the
// margin it used. 0.5% to 1%: 5 trust points; above 1%: 10; above 3%: 15; above 5%: 20, then +5 for each further 2%.
export function agentTradeReward(returnPct: number): number {
  if (!(returnPct >= 0.5)) return 0;
  if (returnPct <= 1) return 5;
  if (returnPct <= 3) return 10;
  if (returnPct <= 5) return 15;
  return 20 + 5 * (Math.ceil((returnPct - 5) / 2) - 1);
}

export async function rewardAllAgents(env: Env, tradeId: string, pnl: number, margin: number | null | undefined): Promise<number> {
  if (!margin || margin <= 0) return 0;
  const returnPct = Math.round((pnl / margin) * 10000) / 100;
  const points = agentTradeReward(returnPct);
  if (!points) return 0;
  const at = nowIso();
  // Through adjustTrust, so each agent's version and state follow its new trust and an upgrade is announced.
  const agents = (await env.DB.prepare('SELECT agent FROM agent_scorecards').all<{ agent: string }>()).results;
  for (const { agent } of agents) await adjustTrust(env, agent, points, 'rewards');
  const history = await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'agent.reward_history'").first<{ value_json: string }>();
  const entries = [...(history ? JSON.parse(history.value_json) as object[] : []), { at, tradeId, returnPct, points }].slice(-50);
  await env.DB.prepare("INSERT INTO agent_state (key, value_json, updated_at) VALUES ('agent.reward_history', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
    .bind(JSON.stringify(entries), at).run();
  return points;
}
