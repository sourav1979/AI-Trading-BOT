// Decision models (TypeSafe Jev, `typesafe/jev-1.13` / `~typesafe/jev-latest` on OpenRouter) take part in the
// prediction and trade suggestion as typed helpers ("Decision helper" in Settings → AI), never as text generators:
//  1. direction + stand-aside — one call: a `choice` BULLISH / BEARISH / NEUTRAL and a `choice` TRADE / WAIT /
//     NO_TRADE_TODAY over a compact market state. The direction vote is judged at EOD like the other models' but weighs
//     0 (shadow) until the user turns decision_vote_live on (allowed after 30 judged trading days). Stand-aside is
//     recorded only; with no majority it is recorded as confirming (or not) the NO_TRADE — it never creates a trade.
//  2. trade check — once the consensus has chosen a ticket: a `noul` take-trade score (0–1; a typed score, NOT a
//     probability that the trade succeeds) and a `score` (edge 0–3), given to the refiner and shown on the ticket.
//     A score below VETO_THRESHOLD is recorded as "would veto" (shadow, user decision 2026-10-13); nothing is blocked.
import type { Env } from '../env';
import type { Direction, Snapshot } from '../engine/signals';
import { nowIso } from '../lib/db';
import { callDecisions, isDecisionModel, type DecisionQuestion, type DecisionResponse } from '../providers/ai';
import { providerConfig } from '../routes/ai';
import { classify, clearExhausted, markExhausted } from './exhaustion';
import { withinBudget, type UsageTag } from './router';
import type { Ticket } from './pipeline';
import { sharedLearningContext } from './learning-access';

type Row = Parameters<typeof providerConfig>[1] & { id: string; name: string; daily_call_budget: number | null; daily_token_budget: number | null; exhausted_kind: string | null; next_check_at: string | null; decision_vote_live: number };

// Enabled decision models that passed their Test and have the Decision helper switch on.
export async function decisionModels(env: Env): Promise<Row[]> {
  const rows = (await env.DB.prepare("SELECT * FROM ai_providers WHERE enabled = 1 AND last_test_status = 'PASS' AND use_decision = 1 ORDER BY priority, created_at").all<Row>()).results;
  return rows.filter(r => isDecisionModel(r.model));
}

export type DecisionResult = { ok: true; row: Row; res: DecisionResponse } | { ok: false; row: Row; error: string };

// One Decisions API call with the same budget, exhaustion and usage-log handling as the text models' router.
export async function askDecision(env: Env, row: Row, state: unknown, questions: Record<string, DecisionQuestion>, tag: UsageTag = {}, purpose = 'DECISION'): Promise<DecisionResult> {
  if (row.exhausted_kind && row.next_check_at && row.next_check_at > nowIso()) return { ok: false, row, error: `${row.exhausted_kind.toLowerCase()} exhausted — re-checked at ${row.next_check_at}` };
  if (!(await withinBudget(env, row))) {
    await markExhausted(env, row.id, row.provider_type, 'BUDGET', `daily ${row.daily_token_budget ? `token budget ${row.daily_token_budget}` : `call budget ${row.daily_call_budget}`} used up`);
    return { ok: false, row, error: 'daily budget used up' };
  }
  const t = Date.now();
  try {
    const learning = await sharedLearningContext(env, 'NIFTY options direction volatility risk management model_metrics').catch(() => ({ unavailable: true }));
    const enrichedState = state && typeof state === 'object' && !Array.isArray(state)
      ? { ...state, sharedLearningReference: learning } : { state, sharedLearningReference: learning };
    const res = await callDecisions(await providerConfig(env, row), enrichedState, questions);
    await logDecision(env, row.id, purpose, res, Date.now() - t, null, tag);
    if (row.exhausted_kind) await clearExhausted(env, row.id);
    return { ok: true, row, res };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 500);
    await logDecision(env, row.id, purpose, null, Date.now() - t, msg, tag);
    const kind = classify(msg, row.provider_type);
    if (kind) await markExhausted(env, row.id, row.provider_type, kind, msg);
    return { ok: false, row, error: msg };
  }
}

export const logDecision = (env: Env, id: string, purpose: string, res: DecisionResponse | null, ms: number, error: string | null, tag: UsageTag = {}) =>
  env.DB.prepare('INSERT INTO ai_usage_log (provider_id, purpose, input_tokens, output_tokens, latency_ms, status, error, run_id, trade_id, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, purpose, res?.inputTokens ?? null, res?.outputTokens ?? null, ms, error ? 'ERROR' : 'OK', error, tag.runId ?? null, tag.tradeId ?? null, res?.costUsd ?? null).run();

// Compact market state for the decision model (well inside its 32k-token context).
export function decisionState(s: Snapshot, ctx: { localModelForecast?: any; multiTimeframeChart?: any; headlines?: string[]; economicCalendar?: any[] }) {
  const pick = (h: any) => (h ? { outlook: h.outlook, reliable: h.reliable, probabilities: h.probabilities } : null);
  return {
    instrument: 'NIFTY 50 index (NSE), intraday options trading', time_ist: s.istTime, market_live: s.live,
    price: { spot: s.spot, change_pct: s.changePct, prev_close: s.prevClose, day_open: s.dayOpen, day_high: s.dayHigh, day_low: s.dayLow, futures_basis: s.basis, india_vix: s.vix },
    indicators_5min: s.indicators,
    options: { expiry: s.options.expiry, days_to_expiry: s.options.daysToExpiry, pcr: s.options.pcr, atm_iv_pct: s.options.atmIvPct, iv_percentile: s.options.ivPercentile, oi_walls: s.options.walls, atm_straddle: s.options.straddle },
    risk: s.risk, gap: { gap_pct: s.gap.gapPct, state: s.gap.state }, macro: s.macro,
    engine: { direction: s.direction, baseline_score: s.score.baseline, components: s.score.components, blocks: s.blocks, debit_blocks: s.debitBlocks ?? [] },
    timeframes: (ctx.multiTimeframeChart?.frames ?? []).map((f: any) => ({ tf: f.tf, trend: f.trend, change_pct: f.changePct, rsi14: f.rsi14, macd_hist: f.macdHist, bollinger_pct_b: f.bollingerPctB, supertrend: f.superTrend?.direction ?? null })),
    local_models: ctx.localModelForecast ? { today: pick(ctx.localModelForecast.today), next_day: pick(ctx.localModelForecast.nextDay), regime: ctx.localModelForecast.regime } : null,
    headlines: (ctx.headlines ?? []).slice(0, 10),
    upcoming_events: (ctx.economicCalendar ?? []).slice(0, 8).map((e: any) => `${e.time_ist} ${e.country ?? ''} ${e.title} (${e.importance})`),
  };
}

export const DIRECTION_QUESTIONS: Record<string, DecisionQuestion> = {
  direction: {
    type: 'choice',
    instructions: "Given this market state, which way is the NIFTY 50 index most likely to move over the rest of today's trading session (until 15:30 IST)?",
    criteria: {
      BULLISH: 'NIFTY is likely to close the session meaningfully higher than the current spot.',
      BEARISH: 'NIFTY is likely to close the session meaningfully lower than the current spot.',
      NEUTRAL: 'NIFTY is likely to stay range-bound near the current spot without a clear directional move.',
    },
  },
  stand_aside: {
    type: 'choice',
    instructions: 'Given this market state (engine direction and blocks, India VIX, the opening gap, upcoming events, the higher-timeframe trend and whether local_models are reliable), should an intraday NIFTY options trader act now, wait for a later check, or stand aside for the rest of today?',
    criteria: {
      TRADE: 'The evidence is consistent and clear enough that a new trade now is reasonable.',
      WAIT: 'The evidence is mixed, or a near-term event or move may clarify it; check again at the next run.',
      NO_TRADE_TODAY: 'Conditions are too uncertain, conflicting or risky for a new trade for the rest of today.',
    },
  },
};

export type StandAside = 'TRADE' | 'WAIT' | 'NO_TRADE_TODAY';
export const decisionStandAside = (r: DecisionResponse): StandAside | null => {
  const c = r.answers.stand_aside?.choice;
  return c === 'TRADE' || c === 'WAIT' || c === 'NO_TRADE_TODAY' ? c : null;
};

// Shadow gatekeeper (unvalidated starting threshold, user decision 2026-10-13): a take-trade score below this is
// recorded as "would veto". Nothing is blocked until the user approves it after comparing results.
export const VETO_THRESHOLD = 0.4;
export const wouldVeto = (takeTradeScore: number | null | undefined) => typeof takeTradeScore === 'number' && takeTradeScore < VETO_THRESHOLD;

export const EDGE_LEVELS = ['No edge', 'Weak edge', 'Moderate edge', 'Strong edge'];
export const TRADE_QUESTIONS: Record<string, DecisionQuestion> = {
  take_trade: {
    type: 'noul',
    instructions: 'Should the proposed NIFTY options trade (proposed_trade) be taken now, given the market state?',
    criteria: {
      true: 'The trade direction and strategy fit the market state and higher-timeframe trend, the stop-loss and target give a sound risk/reward, and the timing suits the session.',
      false: 'The trade fights the market state or trend, its risk/reward is poor, or the timing is wrong (blocks, events, late in the session).',
    },
  },
  edge: {
    type: 'score',
    instructions: 'How strong is the edge of the proposed NIFTY options trade (proposed_trade) in this market state?',
    criteria: EDGE_LEVELS,
  },
};

export const proposedTrade = (t: Ticket) => ({
  direction: t.direction, action: t.action, trade_type: t.trade_type ?? 'INTRADAY', expiry: t.expiry,
  legs: t.legs.map(l => `${l.side} ${l.strike} ${l.option_type}`), net_premium_entry: t.entry, stop_loss: t.stop_loss, target: t.target,
  nifty_target: t.nifty_target ?? null, nifty_invalidation: t.nifty_invalidation ?? null, lots: t.lots, model_confidence_pct: t.confidence,
});

const DIRS: Direction[] = ['BULLISH', 'BEARISH', 'NEUTRAL'];
export const decisionDirection = (r: DecisionResponse): Direction | null => {
  const c = r.answers.direction?.choice;
  return c && DIRS.includes(c as Direction) ? (c as Direction) : null;
};
