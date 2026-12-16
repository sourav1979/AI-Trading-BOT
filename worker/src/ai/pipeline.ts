// Phase 4 prediction flow (§6): Readiness (agent 10) → every AI model predicts → weighted consensus (models + engine
// + local models) → Refiner (agent 11) → Validator (agent 5) → AI execution (AUTO) or the user's Execute (MANUAL). Every model works from the same deterministic engine snapshot; the
// validator is deterministic code and checks the ticket against that snapshot and the risk rules.
import type { Env } from '../env';
import { runAgent, type AgentRun } from '../agents/core';
import { randomId } from '../lib/crypto';
import { logOp, logSystemError, nowIso } from '../lib/db';
import { sendTelegram } from '../lib/telegram';
import { computeSnapshot, istDateStr, loadLimits, storeSnapshot, systemTier, type Action, type Direction, type Limits, type Snapshot } from '../engine/signals';
import { lotCap, MIN_LOTS } from '../trading/rewards';
import { agentLessonNote } from '../trading/daily-roi';
import { promptRecallBlock } from './prompt-recall';
import { executeTicket } from '../trading/execute';
import { latestFunds } from '../trading/live';
import { marginEstimate } from '../trading/trades';
import { defaultTrailing, hedgeProblem, preTradeChecks, todaysPnl, tradingMode, type TradeType } from '../trading/trades';
import { compileWorkflow, runWorkflow, saveSpans, type AnalysisNode, type NodeFn, type TracedContext } from './workflow';
import { memoryRetriever, recentHeadlines } from './rag';
import { advisoryForecast } from '../lib/forecast';
import { learningDigest } from './daily-learning';
import { multiTimeframe } from '../engine/chart';
import { economicCalendar, marketSession, mcpSnapshots } from './market-context';
import { candidates, extractJson, route, type Routed } from './router';
import { consensusLocalVote, consensusParticipation, localVote, modelWeights, pickTicket, tally, withDecisionVotes, type Vote } from './consensus';
import { readLocalVotingState } from './local-shadow';
import { askDecision, decisionDirection, decisionModels, decisionStandAside, decisionState, DIRECTION_QUESTIONS, EDGE_LEVELS, proposedTrade, TRADE_QUESTIONS, VETO_THRESHOLD, wouldVeto, type DecisionResult } from './decisions';
import { latestQuotesSql } from '../lib/market-reads';

export interface TicketLeg { side: 'BUY' | 'SELL'; option_type: 'CE' | 'PE'; strike: number }
export interface Ticket {
  direction: Direction; action: Action; expiry: string; legs: TicketLeg[];
  entry: number; stop_loss: number; target: number; lots: number; confidence: number;
  nifty_target?: number | null; nifty_invalidation?: number | null; rationale: string;
  citations?: { field: string; value: number | string | boolean | null }[];
  trailing?: { activate_at: number; trail_by: number } | null;   // AI trailing stop (net-premium units)
  trade_type?: TradeType;                                          // INTRADAY (default) or POSITIONAL (carried to expiry day)
  changes?: string[]; independent_direction?: Direction; agrees_with_draft?: boolean;   // refiner only
  sizing_reason?: string;
}
export interface Check { check: string; ok: boolean; detail: string }

// Neutral (range-bound or volatility) strategies: NEUTRAL direction only. Naked short straddle/strangle are intraday only.
const NEUTRAL_ACTIONS: Action[] = ['SHORT_STRADDLE', 'SHORT_STRANGLE', 'IRON_FLY', 'IRON_CONDOR', 'LONG_STRADDLE', 'LONG_STRANGLE'];
const NEUTRAL_INCOME_ACTIONS: Action[] = ['IRON_CONDOR', 'IRON_FLY', 'SHORT_STRANGLE', 'SHORT_STRADDLE'];
const ACTIONS: Action[] = ['BUY_CE', 'BUY_PE', 'BULL_PUT_SPREAD', 'BEAR_CALL_SPREAD', 'BULL_CALL_SPREAD', 'BEAR_PUT_SPREAD', 'SELL_CE', 'SELL_PE', ...NEUTRAL_ACTIONS, 'NO_TRADE'];
// Each trading day must carry at least one trade from this list while no trade has been taken today (user decision 2026-10-27,
// widened 2026-11-02 to the iron condor, iron fly and naked short strangle/straddle). The neutral entries still need direction NEUTRAL.
const DAILY_TRADE_ACTIONS: Action[] = ['BUY_CE', 'BUY_PE', 'SELL_CE', 'SELL_PE', 'BULL_PUT_SPREAD', 'BULL_CALL_SPREAD', 'BEAR_PUT_SPREAD', 'BEAR_CALL_SPREAD',
  'IRON_CONDOR', 'IRON_FLY', 'SHORT_STRANGLE', 'SHORT_STRADDLE'];
const mins = (hhmm: string | null | undefined) => (hhmm ? Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)) : null);
const fmtMin = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const isExpiryDay = (s: Snapshot) => !!s.options.expiry && s.sessionDate === s.options.expiry;

// Standard normal CDF (Abramowitz–Stegun 7.1.26, |error| < 1.5e-7).
function ncdf(x: number) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}
// Black-Scholes option value (r = 0; at these horizons carry is negligible). tYears ≤ 0 → intrinsic value.
export function bsPrice(spot: number, strike: number, tYears: number, iv: number, type: 'CE' | 'PE') {
  if (tYears <= 0 || iv <= 0) return Math.max(type === 'CE' ? spot - strike : strike - spot, 0);
  const v = iv * Math.sqrt(tYears), d1 = (Math.log(spot / strike) + v * v / 2) / v, d2 = d1 - v;
  return type === 'CE' ? spot * ncdf(d1) - strike * ncdf(d2) : strike * ncdf(-d2) - spot * ncdf(-d1);
}

// Best plausible net premium of an intraday trade at the square-off: Black-Scholes at ATM IV with the time left to
// expiry at the square-off and NIFTY moved favourably by the expected move for the rest of the session (the better
// of up / down). Null when the inputs are missing. A credit target beyond it needs overnight decay intraday can't get.
export function bestNetAtSquareOff(legs: TicketLeg[], s: Snapshot, squareOff: string): number | null {
  const iv = (s.options.atmIvPct ?? s.vix ?? null), now = mins(s.istTime), sq = mins(squareOff), mv = remainingMove(s);
  if (iv === null || s.spot === null || !s.options.expiry || !s.sessionDate || now === null || sq === null || mv === null) return null;
  const expiryMs = Date.parse(`${s.options.expiry}T15:30:00+05:30`);
  const sqMs = Date.parse(`${s.sessionDate}T${fmtMin(sq)}:00+05:30`);
  const t = Math.max(expiryMs - sqMs, 0) / (365 * 86400_000);
  const net = (spot: number) => legs.reduce((a, l) => a + (l.side === 'BUY' ? 1 : -1) * bsPrice(spot, l.strike, t, iv / 100, l.option_type), 0);
  // Range-bound income earns decay when spot stays inside the shorts as well as when it moves.
  return r2(Math.max(net(s.spot), net(s.spot + mv), net(s.spot - mv)));
}
// Expected move for the rest of today's session: the daily blended expected move scaled by √(time left / 375 min).
function remainingMove(s: Snapshot): number | null {
  const em = s.risk?.expectedMove?.blended, now = mins(s.istTime);
  if (!em || now === null) return null;
  return r2(em * Math.sqrt(Math.max(15 * 60 + 30 - now, 0) / 375));
}
const DIRS: Direction[] = ['BULLISH', 'BEARISH', 'NEUTRAL'];
const r2 = (v: number) => Math.round(v * 100) / 100;

export function shouldRequestNeutralTicket(direction: Direction | null, hasTicket: boolean, _mustTrade: boolean, ready: boolean, s: Snapshot) {
  return direction === 'NEUTRAL' && !hasTicket && ready && s.live && s.intradayEntryOpen && !s.blocks.length;
}

const SCHEMA = `{"direction":"BULLISH|BEARISH|NEUTRAL","action":"BUY_CE|BUY_PE|BULL_PUT_SPREAD|BEAR_CALL_SPREAD|BULL_CALL_SPREAD|BEAR_PUT_SPREAD|SELL_CE|SELL_PE|SHORT_STRADDLE|SHORT_STRANGLE|IRON_FLY|IRON_CONDOR|LONG_STRADDLE|LONG_STRANGLE|NO_TRADE","expiry":"YYYY-MM-DD","legs":[{"side":"BUY|SELL","option_type":"CE|PE","strike":24500}],"entry":120.5,"stop_loss":84.3,"target":180.7,"lots":5,"sizing_reason":"why this lot count fits conviction and budget","confidence":0-100,"nifty_target":24650,"nifty_invalidation":24420,"trailing":{"activate_at":150.0,"trail_by":20.0},"trade_type":"INTRADAY|POSITIONAL","rationale":"2-4 sentences","citations":[{"field":"indicators.vwap","value":24512.3}]}`;

function rules(s: Snapshot, limits: Limits, cap: number, mustTrade = false) {
  const half = r2((s.risk?.expectedMove?.blended ?? 0) * 0.5);
  const sq = mins(limits.square_off_time_ist) ?? 15 * 60 + 15;
  const expiryNote = isExpiryDay(s)
    ? `\n- Today (${s.options.expiry}) is the weekly expiry, so time decay is fastest. Credit entries only 09:45–${fmtMin(sq - 60)} IST. With a NEUTRAL engine actively look for IRON_CONDOR or SHORT_STRANGLE with every short strike outside spot ± ${remainingMove(s) ?? '—'} pts (the expected move for the rest of today; enforced). With a directional engine prefer the trend-side credit (BEAR_CALL_SPREAD/SELL_CE when BEARISH, BULL_PUT_SPREAD/SELL_PE when BULLISH).`
    : '';
  return `Rules (a deterministic validator rejects any ticket that breaks them):
- Directional actions: BUY_CE or BUY_PE (one BUY leg, strike within 2 strikes of ATM ${s.options.atmStrike}); BULL_PUT_SPREAD (SELL PE + BUY a lower-strike PE); BEAR_CALL_SPREAD (SELL CE + BUY a higher-strike CE); BULL_CALL_SPREAD (BUY a lower-strike CE + SELL a higher-strike CE) and BEAR_PUT_SPREAD (BUY a higher-strike PE + SELL a lower-strike PE), both debit spreads.
- Trend-side theta (naked, INTRADAY only): SELL_CE (BEARISH: sell one OTM call, strike above ATM within 10 strikes, ideally above the day's high / call OI wall) or SELL_PE (BULLISH: sell one OTM put, strike below ATM within 10 strikes, ideally below the day's low / put OI wall).
- Neutral actions (direction NEUTRAL; strike step ${s.strikeStep}):
  SHORT_STRADDLE: SELL CE + SELL PE at the same strike within 1 strike of ATM. Naked, INTRADAY only.
  SHORT_STRANGLE: SELL an OTM CE (strike >= ATM) + SELL an OTM PE (strike <= ATM), each within 8 strikes of ATM, ideally outside the expected move and beyond the OI walls. Naked, INTRADAY only.
  IRON_FLY: SELL CE + SELL PE at the same strike within 1 strike of ATM, plus BUY a higher-strike CE and a lower-strike PE as wings (at most 10 strikes away).
  IRON_CONDOR: the SHORT_STRANGLE legs plus BUY a higher-strike CE and a lower-strike PE as wings (at most 10 strikes beyond the short strikes).
  LONG_STRADDLE (BUY CE + BUY PE at the same strike within 1 strike of ATM) / LONG_STRANGLE (BUY an OTM CE + an OTM PE within 8 strikes): only when a big move is likely but its direction is unclear (e.g. cheap IV before a high-impact event).
${mustTrade
    ? `- A trade is MANDATORY today (at least one). NO_TRADE is not allowed. Choose one of: BUY_CE, BUY_PE, SELL_CE, SELL_PE (naked sells), BULL_PUT_SPREAD, BULL_CALL_SPREAD, BEAR_PUT_SPREAD, BEAR_CALL_SPREAD, or, when your independent_direction is NEUTRAL, IRON_CONDOR, IRON_FLY, SHORT_STRANGLE or SHORT_STRADDLE (direction NEUTRAL). On a NEUTRAL engine day choose the direction from your own view of NIFTY (independent_direction) and state it; this overrides the direction rule below. Every risk rule still applies: a trade that breaks one is rejected, so pick the trade that passes.`
    : '- NO_TRADE when no strategy has a clear edge with a sound risk/reward.'}
- Expiry must be ${s.options.expiry}. Strikes and premiums must come from options.quotes ("CE24500" = LTP of the 24500 call).
- entry = net premium per unit = sum of BUY LTPs minus sum of SELL LTPs (negative for credit trades: the credit received). stop_loss < entry < target, all in the same net-premium units (a credit trade gains as the net premium rises toward 0).
- Debit trades (incl. long straddle/strangle): risk (entry - stop_loss) at most 50% of entry, reward (target - entry) at least the risk.
- Hedged credit trades (credit spreads, iron fly, iron condor): risk at most the credit, reward at least 40% of the risk, and -stop_loss no more than the widest wing (distance between a SELL strike and its BUY hedge).
- INTRADAY credit targets must be reachable by the ${limits.square_off_time_ist} square-off: the validator estimates the best plausible net premium then (Black-Scholes at ATM IV, time decay until the square-off plus a favourable move of the remaining expected move) and rejects a target beyond it. Before expiry most remaining time value decays overnight and on expiry day, which only a POSITIONAL (hedged) trade collects — choose intraday or positional accordingly.
- Naked credit trades (SELL_CE, SELL_PE, short straddle/strangle): risk at most 50% of the credit (exit when buying back costs 1.5x the credit), reward at least 50% of the risk; prefer a trailing stop.
- trailing: your trailing stop-loss in the same net-premium units — once the net premium reaches activate_at (above entry, at or below target), the stop follows the highest net premium by trail_by. Always set one to protect profit (e.g. activate once a good part of the move to the target is made and trail closely enough to keep most of it); if you return null the system applies a default (activates 40% of the way to the target, trails by 30% of the entry→target distance). The target is a hard exit: the moment the net premium reaches it the trade closes, and the trailing stop cannot carry a trade past it. So when you set a trailing stop, set the target where you expect the move to end, far enough beyond activate_at that the trail has room to protect more profit, not just the nearest support or resistance. You choose the target; keep it within the validator's limits.
- You decide strategy, strikes, lots, stop-loss, target and trailing stop; the user never edits them.
- One open trade per strategy (the same action): do not propose a strategy that is already open. A strategy can be proposed again only after its open trade has closed. When you are confident, put the larger lot size (within the cap) on the new trade rather than splitting the idea into a second trade of the same strategy. Naked SELL_CE, naked SELL_PE, a bull put spread and a bear call spread may each be open at the same time, but never two of the same strategy.
- Strikes: every leg's strike must be a multiple of ${STRIKE_GRID} (e.g. 22600, 22700). Any other strike is rejected by the validator. When momentum gates are active, a credit trade's short PE must be at or below the largest multiple of ${STRIKE_GRID} under the day low${s.dayLow !== null ? ` (${Math.floor(s.dayLow / STRIKE_GRID) * STRIKE_GRID})` : ''}, and its short CE at or above the smallest multiple of ${STRIKE_GRID} over the day high${s.dayHigh !== null ? ` (${Math.ceil(s.dayHigh / STRIKE_GRID) * STRIKE_GRID})` : ''}, each at least half the expected move from spot.
- lots: ${MIN_LOTS} to ${cap}. Lot size ${s.lotSize}. Size by conviction, not by default: the lot count is the risk you take on this trade. Use a count near ${MIN_LOTS} only for weak or uncertain setups; for a high-confidence setup with a clear stop-loss, use a larger count up to ${cap}. The loss at stop must still fit the daily loss limit left today, so size down if it would not.
- trade_type: INTRADAY (squared off at ${limits.square_off_time_ist} IST today) or POSITIONAL (carried overnight; stop-loss/target/trailing stay active; force-closed at ${limits.square_off_time_ist} IST on the expiry day ${s.options.expiry}). ${s.options.expiry && s.options.expiry <= istDateStr() ? 'Today is the expiry day, so POSITIONAL is NOT allowed — use INTRADAY.' : 'For hedged spreads (Bear Call Spread, Bull Put Spread, Iron Condor, Iron Fly) with future expiry, prefer POSITIONAL to capture the full move and theta decay over multiple sessions without intraday square-off constraints.'} POSITIONAL trades must be fully hedged (every SELL leg has a BUY of the same option type and expiry). Naked SELL_CE, SELL_PE, short straddle and short strangle are INTRADAY only; a POSITIONAL ticket with any naked leg is rejected.
- ${s.intradayEntryOpen === false
    ? `It is past the ${s.intradayCutoff} IST intraday cutoff: NO new INTRADAY trades. You may propose a POSITIONAL trade (fully hedged, carried to a later day, its own stop-loss/target/trailing) when the setup supports holding overnight; otherwise NO_TRADE.`
    : `INTRADAY entries are allowed until ${s.intradayCutoff} IST; after that only POSITIONAL trades.`}
- If the snapshot lists blocks, return NO_TRADE. snapshot.debitBlocks are momentum gates (exhaustion, volatility confidence, premium breakeven): they block debit trades only. While any is active a credit trade is still allowed when every SELL strike is beyond the day's range (CE above dayHigh ${s.dayHigh ?? '—'}, PE below dayLow ${s.dayLow ?? '—'}) and at least ${half} pts (half of risk.expectedMove.blended) from spot — prefer such a trend-side credit trade over NO_TRADE when the setup supports it.${expiryNote}
- Give your own direction from the evidence, and propose a ticket in that direction. The engine (${s.direction}) is one vote, not a veto. The weighted majority selects the trade direction; a tie means NO_TRADE. Every data-quality, strategy, sizing, stop-loss and execution rule still applies.
- context.openTrades lists positions already open (managed and adjusted by the review agent). Do not open a duplicate or a contradicting position (e.g. a BULLISH ticket while a bearish trade is open); a ticket that complements them (e.g. a different, non-overlapping strategy) is allowed within the position limits.
- citations: the snapshot fields you relied on, as dot paths with their exact values copied as-is (numbers as numbers, text as text, true/false as booleans). Only cite fields that hold a single value, not objects or lists. Do not cite numbers that are not in the data.
Reply with ONLY one JSON object of this shape: ${SCHEMA}`;
}

function normalize(raw: any): Ticket {
  const num = (v: unknown) => (typeof v === 'number' ? v : Number(v));
  return {
    direction: String(raw?.direction ?? '').toUpperCase() as Direction,
    action: String(raw?.action ?? '').toUpperCase() as Action,
    expiry: String(raw?.expiry ?? ''),
    legs: Array.isArray(raw?.legs) ? raw.legs.map((l: any) => ({ side: String(l.side).toUpperCase(), option_type: String(l.option_type).toUpperCase(), strike: num(l.strike) })) : [],
    entry: num(raw?.entry), stop_loss: num(raw?.stop_loss), target: num(raw?.target), lots: Math.floor(num(raw?.lots)), confidence: num(raw?.confidence),
    nifty_target: raw?.nifty_target == null ? null : num(raw.nifty_target), nifty_invalidation: raw?.nifty_invalidation == null ? null : num(raw.nifty_invalidation),
    rationale: String(raw?.rationale ?? '').slice(0, 2000),
    sizing_reason: String(raw?.sizing_reason ?? '').slice(0, 500),
    trade_type: String(raw?.trade_type ?? '').toUpperCase() === 'POSITIONAL' ? 'POSITIONAL' : 'INTRADAY',
    trailing: raw?.trailing && Number.isFinite(num(raw.trailing.activate_at)) && Number.isFinite(num(raw.trailing.trail_by)) ? { activate_at: num(raw.trailing.activate_at), trail_by: num(raw.trailing.trail_by) } : null,
    // Keep the cited value's own type: models also cite labels (direction) and flags (intradayEntryOpen), which a
    // numeric coercion would turn into NaN / 1 and fail as "not in the snapshot".
    citations: Array.isArray(raw?.citations) ? raw.citations.slice(0, 20).map((c: any) => ({ field: String(c.field), value: typeof c.value === 'string' || typeof c.value === 'boolean' || c.value === null ? c.value : num(c.value) })) : [],
    ...(raw?.changes ? { changes: Array.isArray(raw.changes) ? raw.changes.map(String).slice(0, 10) : [String(raw.changes)] } : {}),
    ...(raw?.independent_direction ? { independent_direction: String(raw.independent_direction).toUpperCase() as Direction } : {}),
    ...(raw?.agrees_with_draft !== undefined ? { agrees_with_draft: !!raw.agrees_with_draft } : {}),
  };
}

// Distance between the SELL leg of one option type and its BUY hedge (0 when that side has no hedged pair).
const wing = (legs: TicketLeg[], ot: 'CE' | 'PE') => {
  const sell = legs.find(l => l.side === 'SELL' && l.option_type === ot), buy = legs.find(l => l.side === 'BUY' && l.option_type === ot);
  return sell && buy ? Math.abs(sell.strike - buy.strike) : 0;
};
const nakedSells = (legs: TicketLeg[]) => legs.some(l => l.side === 'SELL' && !legs.some(b => b.side === 'BUY' && b.option_type === l.option_type));

function neutralShapeOk(action: Action, legs: TicketLeg[], atm: number | null, step: number) {
  if (atm === null) return false;
  const one = (side: 'BUY' | 'SELL', ot: 'CE' | 'PE') => { const m = legs.filter(l => l.side === side && l.option_type === ot); return m.length === 1 ? m[0] : null; };
  const near = (l: TicketLeg | null, n: number) => !!l && Math.abs(l.strike - atm) <= n * step;
  const straddle = (side: 'BUY' | 'SELL') => { const ce = one(side, 'CE'), pe = one(side, 'PE'); return !!ce && !!pe && ce.strike === pe.strike && near(ce, 1); };
  const strangle = (side: 'BUY' | 'SELL') => { const ce = one(side, 'CE'), pe = one(side, 'PE'); return !!ce && !!pe && ce.strike > pe.strike && ce.strike >= atm && pe.strike <= atm && near(ce, 8) && near(pe, 8); };
  const wings = () => {
    const sc = one('SELL', 'CE'), sp = one('SELL', 'PE'), bc = one('BUY', 'CE'), bp = one('BUY', 'PE');
    return !!sc && !!sp && !!bc && !!bp && bc.strike > sc.strike && bp.strike < sp.strike && bc.strike - sc.strike <= 10 * step && sp.strike - bp.strike <= 10 * step;
  };
  switch (action) {
    case 'SHORT_STRADDLE': return legs.length === 2 && straddle('SELL');
    case 'SHORT_STRANGLE': return legs.length === 2 && strangle('SELL');
    case 'LONG_STRADDLE': return legs.length === 2 && straddle('BUY');
    case 'LONG_STRANGLE': return legs.length === 2 && strangle('BUY');
    case 'IRON_FLY': return legs.length === 4 && straddle('SELL') && wings();
    case 'IRON_CONDOR': return legs.length === 4 && strangle('SELL') && wings();
    default: return false;
  }
}

const pathValue = (obj: unknown, path: string) => path.split('.').reduce<any>((o, k) => (o == null ? undefined : o[k]), obj);
// Numbers match within 1% (min 0.05); labels match case-insensitively; flags match exactly. A numeric string is
// compared as a number. Objects/arrays and missing fields never match.
export function citationMatches(actual: unknown, cited: unknown): boolean {
  if (typeof actual === 'number') {
    const c = typeof cited === 'number' ? cited : typeof cited === 'string' && cited.trim() !== '' ? Number(cited) : NaN;
    return Number.isFinite(actual) && Number.isFinite(c) && Math.abs(actual - c) <= Math.max(Math.abs(actual) * 0.01, 0.05);
  }
  if (typeof actual === 'string') return typeof cited === 'string' && actual.trim().toUpperCase() === cited.trim().toUpperCase();
  if (typeof actual === 'boolean') return actual === cited || (typeof cited === 'string' && cited.toLowerCase() === String(actual));
  return false;
}
const legKey = (l: TicketLeg) => `${l.option_type}${l.strike}`;

// The trailing stop is sane when it activates above the entry and at or below the target, trails by a positive distance
// no larger than the reach, and the stop-out point (activation − trail) is not below the stop-loss.
export const trailingOk = (t: Ticket) => {
  const tr = t.trailing;
  return !tr || (tr.activate_at > t.entry && tr.activate_at <= t.target && tr.trail_by > 0 && tr.trail_by <= Math.max(t.target - t.entry, 0) && tr.activate_at - tr.trail_by >= t.stop_loss);
};

// Repairs the representation mistakes a model makes on an otherwise sound ticket, before the validator runs. Each one is
// derived from the snapshot and changes no strike, lot, direction or risk level, and the validator still checks everything:
//  • an empty expiry takes the option chain's expiry;
//  • a credit (net short premium) carries the leg-derived negative sign, which models often write as positive;
//  • a trailing stop that fails its sanity check becomes the standard default instead of rejecting the ticket;
//  • citations with no value (NaN/null) are not claims about the data and are dropped.
export function repairTicket(t: Ticket, s: Snapshot): { ticket: Ticket; fixes: string[] } {
  const fixes: string[] = [];
  const x: Ticket = { ...t };
  if (t.action === 'NO_TRADE') return { ticket: x, fixes };
  if (!x.expiry && s.options.expiry) { x.expiry = s.options.expiry; fixes.push(`expiry set to ${x.expiry} (chain)`); }
  const legs = x.legs ?? [];
  if (legs.length && legs.every(l => s.options.quotes[legKey(l)] != null)) {
    const chainNet = r2(legs.reduce((a, l) => a + (l.side === 'BUY' ? 1 : -1) * (s.options.quotes[legKey(l)] as number), 0));
    const close = Math.abs(Math.abs(x.entry) - Math.abs(chainNet)) <= Math.max(Math.abs(chainNet) * 0.15, 2);
    if (chainNet !== 0 && Math.sign(x.entry) !== Math.sign(chainNet) && close) {
      const onChainSide = (v: number) => (Math.sign(v) === -Math.sign(chainNet) && v !== 0 ? -v : v);
      fixes.push(`premium sign set from the legs: entry ${x.entry} → ${chainNet}`);
      x.entry = chainNet;
      if (chainNet < 0) {
        // Credit: the stop is the costlier buy-back (the larger premium), the target the cheaper one (the smaller).
        const mags = [Math.abs(x.stop_loss), Math.abs(x.target)];
        x.stop_loss = -Math.max(...mags);
        x.target = -Math.min(...mags);
      } else {
        x.stop_loss = onChainSide(x.stop_loss);
        x.target = onChainSide(x.target);
      }
      if (x.trailing) x.trailing = { ...x.trailing, activate_at: onChainSide(x.trailing.activate_at) };
    }
  }
  if (!trailingOk(x)) { x.trailing = defaultTrailing(x.entry, x.target); fixes.push(`trailing stop replaced by the default (${JSON.stringify(x.trailing)})`); }
  const cites = x.citations ?? [];
  const kept = cites.filter(c => c.value !== null && c.value !== undefined && !(typeof c.value === 'string' && /^nan$/i.test(c.value.trim())));
  if (kept.length !== cites.length) { x.citations = kept; fixes.push(`${cites.length - kept.length} citation(s) without a value dropped`); }
  // Multi-day hedged trades with expiry in the future: promote to POSITIONAL so they are carried to expiry
  // rather than killed by the intraday square-off reachability check or intraday entry cutoff.
  if (x.expiry && x.expiry > istDateStr() && x.trade_type !== 'POSITIONAL' && legs.length > 0) {
    const hedge = hedgeProblem(legs.map(l => ({ ...l, expiry: x.expiry })));
    if (!hedge) {
      const best = x.entry < 0 ? bestNetAtSquareOff(legs, s, '15:15') : null;
      const cantReachIntraday = best !== null && x.target > best + 0.05;
      const lateSession = s.intradayEntryOpen === false;
      if (cantReachIntraday || lateSession || x.action.includes('SPREAD') || x.action.includes('CONDOR') || x.action.includes('FLY')) {
        x.trade_type = 'POSITIONAL';
        fixes.push(`trade_type promoted to POSITIONAL for future expiry ${x.expiry} (hedged ${x.action}; allows multi-day carry & theta decay)`);
      }
    }
  }

  return { ticket: x, fixes };
}

// Agent 5 — deterministic checks of the final ticket against the snapshot, the limits and the draft.
// Every leg's strike must sit on this grid (NIFTY lists 50-point strikes; the system trades only the 100-point ones).
export const STRIKE_GRID = 100;

export function validateTicket(t: Ticket, s: Snapshot, ctx: { cap: number; limits: Limits; ready: boolean; draft: Ticket | null; refined: boolean; tier: number; dailyLossLeft: number | null; context?: unknown; mustTrade?: boolean; consensusDirection?: Direction | null }): Check[] {
  const out: Check[] = [];
  const add = (check: string, ok: boolean, detail: string) => out.push({ check, ok, detail });
  const schemaOk = ACTIONS.includes(t.action) && DIRS.includes(t.direction) && Number.isFinite(t.confidence);
  add('Ticket format', schemaOk, schemaOk ? 'all fields present' : `invalid action/direction/confidence (${t.action}, ${t.direction})`);
  const mustTrade = !!ctx.mustTrade;
  if (t.action === 'NO_TRADE') { add('No trade', !mustTrade, mustTrade ? 'a trade is required today: NO_TRADE is not allowed' : 'the model recommends staying out'); return out; }
  const neutral = NEUTRAL_ACTIONS.includes(t.action);
  const bullish = t.action === 'BUY_CE' || t.action === 'BULL_PUT_SPREAD' || t.action === 'BULL_CALL_SPREAD' || t.action === 'SELL_PE';
  add('Action matches direction', t.direction === (neutral ? 'NEUTRAL' : bullish ? 'BULLISH' : 'BEARISH'), `${t.action} with ${t.direction}`);
  if (mustTrade) add('Daily trade is an allowed strategy', DAILY_TRADE_ACTIONS.includes(t.action), `${t.action} (required today: ${DAILY_TRADE_ACTIONS.join(', ')})`);

  const legs = t.legs;
  const offGrid = legs.filter(l => l.strike % STRIKE_GRID !== 0).map(l => l.strike);
  add(`Strikes are multiples of ${STRIKE_GRID}`, !offGrid.length, offGrid.length ? `${offGrid.join(', ')} not a multiple of ${STRIKE_GRID}` : `all strikes are multiples of ${STRIKE_GRID}`);
  const step = s.strikeStep;
  let shapeOk = false;
  if (neutral) {
    shapeOk = neutralShapeOk(t.action, legs, s.options.atmStrike, step);
  } else if (t.action === 'SELL_CE' || t.action === 'SELL_PE') {
    const ot = t.action === 'SELL_CE' ? 'CE' : 'PE', atm = s.options.atmStrike;
    const otm = atm !== null && legs.length === 1 && (ot === 'CE' ? legs[0].strike > atm : legs[0].strike < atm) && Math.abs(legs[0].strike - atm) <= 10 * step;
    shapeOk = otm && legs[0].side === 'SELL' && legs[0].option_type === ot;
  } else if (t.action === 'BUY_CE' || t.action === 'BUY_PE') {
    const ot = t.action === 'BUY_CE' ? 'CE' : 'PE';
    shapeOk = legs.length === 1 && legs[0].side === 'BUY' && legs[0].option_type === ot && s.options.atmStrike !== null && Math.abs(legs[0].strike - s.options.atmStrike) <= 2 * step;
  } else {
    const ot = t.action === 'BULL_PUT_SPREAD' || t.action === 'BEAR_PUT_SPREAD' ? 'PE' : 'CE';
    const buyBelow = t.action === 'BULL_PUT_SPREAD' || t.action === 'BULL_CALL_SPREAD';
    const sell = legs.find(l => l.side === 'SELL'), buy = legs.find(l => l.side === 'BUY');
    shapeOk = legs.length === 2 && !!sell && !!buy && sell.option_type === ot && buy.option_type === ot && (buyBelow ? buy.strike < sell.strike : buy.strike > sell.strike);
  }
  add('Legs match the strategy', shapeOk, legs.map(l => `${l.side} ${legKey(l)}`).join(', ') || 'no legs');
  add('Expiry exists', t.expiry === s.options.expiry, `ticket ${t.expiry}, chain ${s.options.expiry ?? 'none'}`);
  const missing = legs.filter(l => s.options.quotes[legKey(l)] == null).map(legKey);
  add('Strikes exist in the option chain', legs.length > 0 && !missing.length, missing.length ? `no quote for ${missing.join(', ')}` : 'all legs quoted');
  const chainNet = missing.length ? null : r2(legs.reduce((a, l) => a + (l.side === 'BUY' ? 1 : -1) * (s.options.quotes[legKey(l)] as number), 0));
  add('Entry matches market premium', chainNet !== null && Math.abs(t.entry - chainNet) <= Math.max(Math.abs(chainNet) * 0.15, 2), `ticket ${t.entry}, chain ${chainNet ?? '—'}`);

  const risk = t.entry - t.stop_loss, reward = t.target - t.entry;
  const ordered = t.stop_loss < t.entry && t.entry < t.target;
  let riskOk = ordered;
  let riskDetail = `SL ${t.stop_loss} · entry ${t.entry} · target ${t.target}`;
  if (ordered && t.entry > 0) { riskOk = risk <= t.entry * 0.5 && reward >= risk; riskDetail += ` · risk ${r2(risk)}, reward ${r2(reward)}`; }
  if (ordered && t.entry < 0) {
    const credit = -t.entry;
    if (nakedSells(legs)) {
      riskOk = risk <= credit * 0.5 && reward >= 0.5 * risk;
      riskDetail += ` · naked credit ${r2(credit)}, risk ${r2(risk)} (max 50% of credit), reward ${r2(reward)}`;
    } else {
      const width = Math.max(wing(legs, 'CE'), wing(legs, 'PE'));
      riskOk = risk <= credit && reward >= 0.4 * risk && -t.stop_loss <= width;
      riskDetail += ` · credit ${r2(credit)}, risk ${r2(risk)}, wing width ${width}`;
    }
  }
  add('Stop-loss and target are sane', riskOk, riskDetail);
  if (t.entry < 0 && t.trade_type !== 'POSITIONAL') {
    const best = bestNetAtSquareOff(legs, s, ctx.limits.square_off_time_ist);
    if (best !== null) add('Target reachable before square-off (intraday credit)', t.target <= best + 0.05,
      `target ${t.target} vs best plausible net ${best} at ${ctx.limits.square_off_time_ist} (decay to square-off + a favourable move of the remaining expected move, ATM IV ${s.options.atmIvPct ?? s.vix}%)`);
  }
  if (t.trailing) {
    const tr = t.trailing;
    add('Trailing stop is sane', trailingOk(t), `activates at ${tr.activate_at}, trails by ${tr.trail_by} (entry ${t.entry}, target ${t.target})`);
  }
  add('Lots within caps', t.lots >= MIN_LOTS && t.lots <= ctx.cap, `${t.lots} lot(s), allowed ${MIN_LOTS} to ${ctx.cap}`);
  if (t.trade_type === 'POSITIONAL') {
    const hedge = hedgeProblem(legs.map(l => ({ ...l, expiry: t.expiry })));
    const expiryDay = !!t.expiry && t.expiry <= istDateStr();
    add('Positional rules', !hedge && !expiryDay, hedge ?? (expiryDay ? `expiry day (${t.expiry}) — positional not allowed, use intraday` : `carried to ${t.expiry}, hedged`));
  }
  if (ctx.dailyLossLeft !== null && ordered) {
    const lossAtSl = r2(risk * t.lots * s.lotSize);
    add('Loss at stop fits the daily loss limit', lossAtSl <= ctx.dailyLossLeft, `₹${lossAtSl} at stop vs ₹${r2(ctx.dailyLossLeft)} left today`);
  }

  // A mandatory trade on a NEUTRAL engine day may take the model's own direction (user decision 2026-10-27).
  const neutralDay = mustTrade && s.direction === 'NEUTRAL';
  if (ctx.consensusDirection) add('Agrees with weighted majority', t.direction === ctx.consensusDirection, `majority ${ctx.consensusDirection}, engine ${s.direction}, ticket ${t.direction}`);
  else add('Agrees with the engine', s.direction === t.direction || neutralDay, neutralDay ? `engine NEUTRAL: mandatory trade takes the model's ${t.direction} view` : `engine ${s.direction} (score ${s.score.baseline}), ticket ${t.direction}`);
  add('Hard gates pass', !s.blocks.length, s.blocks.length ? s.blocks.join('; ') : 'no blocks');
  if (s.intradayEntryOpen === false && t.trade_type !== 'POSITIONAL') add('Intraday entry window', false, `no new intraday trades after ${s.intradayCutoff} IST (now ${s.istTime}) — only positional`);
  const momentum = s.debitBlocks ?? [];
  const sells = legs.filter(l => l.side === 'SELL');
  if (momentum.length && t.entry > 0) add('Momentum gates (option buying)', false, momentum.join('; '));
  if (momentum.length && t.entry < 0) {
    const half = (s.risk?.expectedMove?.blended ?? 0) * 0.5;
    const beyond = s.spot !== null && s.dayHigh !== null && s.dayLow !== null && sells.every(l => l.option_type === 'CE'
      ? l.strike > s.dayHigh! && l.strike >= s.spot! + half
      : l.strike < s.dayLow! && l.strike <= s.spot! - half);
    add('Short strikes beyond the move (momentum gates active)', beyond,
      `${momentum.join('; ')} — credit allowed only with short CE > day high ${s.dayHigh ?? '—'} and PE < day low ${s.dayLow ?? '—'}, each ≥ ${r2(half)} pts from spot ${s.spot ?? '—'}`);
  }
  if (isExpiryDay(s) && t.entry < 0) {
    const now = mins(s.istTime), last = (mins(ctx.limits.square_off_time_ist) ?? 15 * 60 + 15) - 60;
    add('Expiry-day theta window', now !== null && now >= 9 * 60 + 45 && now <= last, `credit entries on expiry day 09:45–${fmtMin(last)} IST (now ${s.istTime ?? '—'})`);
    if (t.action === 'SHORT_STRANGLE' || t.action === 'IRON_CONDOR') {
      const mv = remainingMove(s);
      const outside = mv !== null && s.spot !== null && sells.every(l => (l.option_type === 'CE' ? l.strike >= s.spot! + mv : l.strike <= s.spot! - mv));
      add('Short strikes outside the expected move (expiry day)', outside, `short strikes ${sells.map(legKey).join(', ')} vs spot ${s.spot ?? '—'} ± ${mv ?? '—'} pts`);
    }
  }
  add('Required data fresh (agent 10)', ctx.ready, ctx.ready ? 'all required inputs fresh' : 'required inputs missing or stale');

  const cites = t.citations ?? [];
  // A citation is checked against the snapshot, then against the context the model was given (with or without the
  // "context." prefix): a correct figure from context is real data, not an invented one.
  // "snapshot." and "context." prefixes are both accepted; an object field (e.g. superTrend) also matches its .value.
  const resolve = (field: string) => {
    const f = field.replace(/^snapshot\./, '');
    const v = pathValue(s, f);
    if (v !== undefined || ctx.context == null) return v;
    return pathValue(ctx.context, f.startsWith('context.') ? f.slice(8) : f);
  };
  const citeOk = (c: { field: string; value: unknown }) => {
    const v = resolve(c.field);
    return citationMatches(v, c.value) || (!!v && typeof v === 'object' && citationMatches((v as { value?: unknown }).value, c.value));
  };
  const bad = cites.filter(c => !citeOk(c));
  add('Quoted figures exist in the data', !bad.length, bad.length ? `not in the snapshot: ${bad.map(b => `${b.field}=${b.value}`).join(', ').slice(0, 300)}` : `${cites.length} citation(s) verified`);

  if (ctx.draft && ctx.refined && ctx.draft.action !== 'NO_TRADE') {
    const draftRisk = ctx.draft.entry - ctx.draft.stop_loss;
    const looser = (draftRisk > 0 && risk > draftRisk * 1.001) || t.lots > ctx.draft.lots;
    add('Refiner did not loosen risk', !looser, `stop distance ${r2(risk)} vs draft ${r2(draftRisk)}; lots ${t.lots} vs draft ${ctx.draft.lots}`);
  }
  if (ctx.tier >= 2) {
    if (!ctx.refined) {
      const agreesWithConsensus = ctx.consensusDirection ? t.direction === ctx.consensusDirection : true;
      add('Tier 2: both models agree on direction and strikes', agreesWithConsensus,
        agreesWithConsensus
          ? 'single operational AI model agreed with consensus & local models (refiner unavailable)'
          : 'no refiner result and ticket conflicts with consensus');
    } else {
      const agree = !!ctx.draft && ctx.refined && ctx.draft.direction === t.direction && ctx.draft.legs.map(legKey).sort().join() === legs.map(legKey).sort().join();
      add('Tier 2: both models agree on direction and strikes', agree, agree ? 'agreed' : 'prediction and refiner differ');
    }
  }
  return out;
}

// The inputs a ticket may not be built or executed without, and how fresh they must be (minutes).
export function requiredInputs(s: Snapshot) {
  const a = s.dataAges;
  return {
    nifty1m: { ok: a.nifty1m !== null && a.nifty1m <= 2, age: a.nifty1m, limit: 2 },
    optionChain: { ok: a.chain !== null && a.chain <= 6, age: a.chain, limit: 6 },   // the live daemon snapshots the near expiry every 5 min
    indiaVix: { ok: a.vix1m !== null && a.vix1m <= 2, age: a.vix1m, limit: 2 },
    indicators: { ok: !!s.indicators.superTrend && !!s.indicators.macd, age: null, limit: null },
  };
}

// Manual mode: the user's Execute re-checks the ticket against a fresh snapshot (prices, gates, time windows, loss
// limit, data freshness). Checks that only describe how the ticket was made (citations, refiner, tier-2 agreement)
// were settled when it was created.
const CREATION_ONLY = new Set(['Quoted figures exist in the data', 'Refiner did not loosen risk', 'Tier 2: both models agree on direction and strikes']);
export async function revalidateForExecute(env: Env, row: { final_json: string; original_json: string; refined_json: string | null; predictor_id: string | null; refiner_id: string | null; consensus_json?: string | null }) {
  const limits = await loadLimits(env);
  const tier = await systemTier(env);
  const snap = await computeSnapshot(env, { limits, tier });
  const final = JSON.parse(row.final_json) as Ticket;
  const cap = (await lotCap(env, limits, [row.predictor_id, row.refiner_id])).cap;
  const lossLeft = limits.capital_inr ? (limits.capital_inr * limits.daily_loss_limit_pct) / 100 + Math.min(0, await todaysPnl(env)) : null;
  const ready = Object.values(requiredInputs(snap)).every(r => r.ok);
  const consensus = row.consensus_json ? JSON.parse(row.consensus_json) as { mustTrade?: boolean; direction?: Direction; sharePct?: number } : null;
  const mustTrade = !!consensus?.mustTrade;
  const consensusDirection = consensus?.direction && DIRS.includes(consensus.direction) && (consensus.sharePct ?? 0) > 50 ? consensus.direction : null;
  const checks = validateTicket(final, snap, { cap, limits, ready, draft: JSON.parse(row.original_json), refined: !!row.refined_json, tier, dailyLossLeft: lossLeft, mustTrade, consensusDirection })
    .filter(c => !CREATION_ONLY.has(c.check));
  return { ok: checks.every(c => c.ok), checks, spot: snap.spot };
}

// Agent 10 — are all prediction inputs present and fresh? Retries 3 × 30 s on scheduled runs.
async function readiness(run: AgentRun, limits: Limits, tier: number, retries: number) {
  let snap = await computeSnapshot(run.env, { limits, tier });
  let attempts = 1;
  const evaluate = (s: Snapshot) => {
    const a = s.dataAges;
    const required = requiredInputs(s);
    const optional = {
      globalQuotes: { ok: a.globalQuotes !== null && a.globalQuotes <= 30, age: a.globalQuotes, limit: 30 },
      dailyCandles: { ok: a.dailyCandle !== null && a.dailyCandle <= 4 * 24 * 60, age: a.dailyCandle, limit: 4 * 24 * 60 },   // last session's candle; spans a weekend
    };
    return { required, optional, ready: Object.values(required).every(r => r.ok) };
  };
  let ev = evaluate(snap);
  while (!ev.ready && attempts <= retries) {
    await new Promise(r => setTimeout(r, 30_000));
    snap = await computeSnapshot(run.env, { limits, tier });
    ev = evaluate(snap);
    attempts++;
  }
  const news = await run.env.DB.prepare('SELECT MAX(fetched_at) AS t FROM macro_news_feed').first<{ t: string | null }>();
  const newsAge = news?.t ? (Date.now() - Date.parse(news.t)) / 60_000 : null;
  const fc = await run.env.DB.prepare('SELECT created_at, valid_until FROM model_predictions ORDER BY id DESC LIMIT 1').first<{ created_at: string; valid_until: string }>().catch(() => null);
  const fcAge = fc ? r2((Date.now() - Date.parse(fc.created_at)) / 60_000) : null;
  const optional = {
    ...ev.optional,
    news: { ok: newsAge !== null && newsAge <= 30, age: newsAge === null ? null : r2(newsAge), limit: 30 },
    localForecast: { ok: !!fc && Date.parse(fc.valid_until) > Date.now(), age: fcAge, limit: null },   // laptop engine; advisory, never required
  };
  run.check('required inputs: 1-min candles, option chain, VIX, indicators', 4);
  run.check('optional inputs: global quotes, news, daily candles, local model forecast', 4);
  run.input({ ages: snap.dataAges, attempts });
  await run.env.DB.prepare('INSERT INTO data_readiness_checks (ready, attempts, required_json, optional_json) VALUES (?, ?, ?, ?)')
    .bind(ev.ready ? 1 : 0, attempts, JSON.stringify(ev.required), JSON.stringify(optional)).run();
  const stale = Object.entries(ev.required).filter(([, v]) => !v.ok).map(([k, v]) => `${k}${v.age !== null ? ` (${v.age} min old)` : ' (missing)'}`);
  if (!ev.ready && snap.live) {
    run.find({ severity: 'WARN', title: 'Prediction skipped: required data missing or stale', detail: stale.join(', ') });
    await logOp(run.env, { table: 'data_readiness_checks', op: 'INSERT', count: 0, status: 'FAILED', source: 'agent.data_readiness', reason: `prediction cycle skipped after ${attempts} attempt(s): ${stale.join(', ')}` });
  }
  const optStale = Object.entries(optional).filter(([, v]) => !v.ok).map(([k]) => k);
  if (snap.live && optStale.length) run.find({ severity: 'INFO', title: 'Optional prediction inputs are stale', detail: optStale.join(', ') });
  return { snap, ready: ev.ready, required: ev.required, optional };
}

async function buildContext(env: Env, s: Snapshot, extraMemory: string[] = []) {
  const headlines = await recentHeadlines(env, 12);
  const memory = await memoryRetriever(env, 6).invoke(`NIFTY outlook ${s.direction} ${s.macro.label}. ${headlines.slice(0, 3).map(h => h.title).join('. ')}`);
  const outcomes = await env.DB.prepare("SELECT action, pnl, result, exit_reason, opened_at FROM paper_trades WHERE status = 'CLOSED' ORDER BY closed_at DESC LIMIT 5").all();
  const accuracy = await env.DB.prepare('SELECT COUNT(*) AS n, SUM(direction_correct) AS ok FROM trade_tickets WHERE direction_correct IS NOT NULL AND created_at >= ?').bind(new Date(Date.now() - 30 * 86400_000).toISOString()).first<{ n: number; ok: number | null }>();
  return {
    headlines: headlines.map(h => `${h.published_at?.slice(0, 16) ?? ''} ${h.title} (${h.source})`),
    // Latest global market quotes (the Global Markets tab), each with its 15-minute slot time so a stale one is visible.
    globalMarkets: (await env.DB.prepare(latestQuotesSql('q.instrument, q.ts, q.price, q.prev_close, q.change_pct, q.source')).all()).results,
    // extraMemory: what the calling agent recalled for this situation (e.g. Trader Neo), shown before the general memory.
    memory: [...extraMemory, ...memory.map(m => `[${m.kind} ${m.date?.slice(0, 10) ?? ''}] ${m.text}`)],
    recentPaperTrades: outcomes.results,
    // Trades already open (the review agent manages them): never duplicate or contradict one with a new ticket.
    openTrades: (await env.DB.prepare("SELECT venue, action, trade_type, legs_json, lots, entry_net, last_mark, stop_loss, target, opened_at FROM paper_trades WHERE status IN ('PENDING', 'OPEN', 'CLOSING')").all<Record<string, any>>())
      .results.map(t => ({ ...t, legs: JSON.parse(t.legs_json).map((l: any) => `${l.side} ${l.strike}${l.option_type}`), legs_json: undefined })),
    directionAccuracy30d: accuracy?.n ? `${accuracy.ok ?? 0}/${accuracy.n}` : 'no judged predictions yet',
    // Advisory only (null when missing or past valid_until); the validator and risk rules ignore it.
    localModelForecast: await advisoryForecast(env),
    // The Live Analysis chart's candles and indicators on every timeframe (5m … 5Y), summarised. Context only.
    multiTimeframeChart: await multiTimeframe(env).catch(() => null),
    // Context only — never citable (citations must be snapshot fields).
    marketSession: await marketSession(env),
    economicCalendar: await economicCalendar(env),
    mcpSnapshots: await mcpSnapshots(env),
    // Last 7 days of the Daily Learning report: each model's accuracy, trade and suggestion outcomes, what improved and
    // the advice. Context only, never citable. Null when the report cannot be built (the run continues without it).
    dailyLearning: await learningDigest(env).catch(() => null),
  };
}

// Runs that cannot produce a tradable ticket are skipped (no tokens): market closed, the gap window, or after the
// intraday cutoff on the expiry day (positional is not allowed on the expiry day either).
const hardBlocked = (s: Snapshot) => !s.live || s.gap.state === 'WAIT_WINDOW' || s.gap.state === 'CONFLICT' || (s.intradayEntryOpen === false && isExpiryDay(s));

// Shadow scoring band for a direction vote (user decision 2026-10-13, unvalidated): a move within ±0.25 × the expected
// move for the rest of the session, computed at vote time, counts as NEUTRAL. Null when the expected move is unknown.
export const voteBand = (s: Snapshot) => { const mv = remainingMove(s); return mv === null ? null : r2(0.25 * mv); };

// Every AI model unavailable (none enabled, or all failed: credits, quota, budget, outage): a prediction-only record
// from the deterministic engine and the laptop's statistical forecast. Never a trade ticket. When the required inputs
// are stale there is no reliable prediction at all.
export function aiUnavailablePrediction(s: Snapshot, forecast: any, ready: boolean, aiErrors: string[], decision: unknown[] = []) {
  const horizon = (h: any) => (h ? {
    outlook: h.outlook ?? null, reliable: !!h.reliable,
    probabilities: h.reliable ? h.probabilities ?? null : null,   // only validated (walk-forward) probabilities are shown as such
    expectedRange: h.expected_range ?? null, reason: h.reason ?? null,
  } : null);
  const warnings = [
    ...(ready ? [] : ['required inputs (1-min candles, option chain, VIX, indicators) are missing or stale']),
    ...(forecast ? [] : ['the laptop statistical forecast is unavailable or expired']),
    ...(forecast && !forecast.today?.reliable && !forecast.nextDay?.reliable ? ['no statistical direction model beat its baseline in walk-forward tests'] : []),
  ];
  return {
    label: 'AI unavailable',
    status: ready ? 'AI_UNAVAILABLE' : 'NO_RELIABLE_PREDICTION',
    note: 'Prediction only — no trade ticket is created while every AI model is unavailable. The engine direction is a rule-based signal, not a calibrated probability.',
    at: s.at, spot: s.spot,
    engine: ready ? { direction: s.direction, baselineScore: s.score.baseline, blocks: s.blocks } : null,
    remainingSessionMovePts: remainingMove(s),
    statistical: forecast ? {
      createdAt: forecast.createdAt ?? null, validUntil: forecast.validUntil ?? null, regime: forecast.regime ?? null,
      today: horizon(forecast.today), nextDay: horizon(forecast.nextDay),
    } : null,
    decisionModels: decision,   // shadow only
    aiErrors, warnings,
  };
}

type OkAnswer = { ok: true; providerId: string; name: string; weight: number; ticket: Ticket; res: Routed };
type Answer = OkAnswer | { ok: false; providerId: string; name: string; weight: number; error: string };

// Settings → AI: MANUAL (tickets wait for the user's Execute) or AUTO (the AI executes). Changed only by the user.
export const executionMode = async (env: Env): Promise<'MANUAL' | 'AUTO'> =>
  ((await env.DB.prepare('SELECT execution_mode FROM ai_system_settings WHERE id = 1').first<{ execution_mode: string }>())?.execution_mode === 'MANUAL' ? 'MANUAL' : 'AUTO');

// One row per model per run (its vote, or why it failed); judged at EOD for the model's accuracy weight.
async function recordVotes(env: Env, runId: string, at: string, answers: Answer[], dir: (a: OkAnswer) => Direction, spot: number | null, band: number | null) {
  if (!answers.length) return;
  await env.DB.batch(answers.map(a => env.DB.prepare(`INSERT INTO ai_model_votes (run_id, provider_id, at, status, direction, action, confidence, weight, ticket_json, error, tokens, spot, band_pts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).bind(runId, a.providerId, at, a.ok ? 'OK' : 'FAILED', a.ok ? dir(a) : null, a.ok ? a.ticket.action : null,
    a.ok && Number.isFinite(a.ticket.confidence) ? a.ticket.confidence : null, a.weight, a.ok ? JSON.stringify(a.ticket) : null, a.ok ? null : a.error,
    a.ok ? (a.res.inputTokens ?? 0) + (a.res.outputTokens ?? 0) : 0, spot, band)));
}

// Decision models' direction votes (or why they failed), judged at EOD like the text models' votes. weight is the
// weight actually applied (0 while the vote is in shadow mode).
async function recordDecisionVotes(env: Env, runId: string, at: string, decided: DecisionResult[], weight: (d: DecisionResult) => number, spot: number | null, band: number | null) {
  if (!decided.length) return;
  await env.DB.batch(decided.map(d => {
    const dir = d.ok ? decisionDirection(d.res) : null;
    return env.DB.prepare(`INSERT INTO ai_model_votes (run_id, provider_id, at, status, direction, action, confidence, weight, ticket_json, error, tokens, spot, band_pts)
      VALUES (?, ?, ?, ?, ?, 'DECISION', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).bind(runId, d.row.id, at, d.ok && dir ? 'OK' : 'FAILED', dir,
      d.ok && d.res.answers.direction?.confidence !== undefined ? Math.round(d.res.answers.direction.confidence * 100) : null, weight(d),
      d.ok ? JSON.stringify(d.res.answers) : null, d.ok ? (dir ? null : 'no valid direction answer') : d.error, d.ok ? d.res.inputTokens + d.res.outputTokens : 0, spot, band);
  }));
}

export interface RunResult { runId: string; status: string; detail: string; ticketId?: string; tradeId?: string }

// One AI call may not hold up a run for longer than this (the router's own retries included). A model that hangs or is
// rate-limited counts as failed, so the run always reaches its saved outcome instead of stalling with no record.
export const AI_CALL_DEADLINE_MS = 120_000;
export const withDeadline = <T,>(call: Promise<T> | ((signal: AbortSignal) => Promise<T>), label: string, ms = AI_CALL_DEADLINE_MS) => new Promise<T>((resolve, reject) => {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const error = new Error(`${label}: no answer within ${ms / 1000} s`);
    reject(error);
    controller.abort(error);
  }, ms);
  try {
    const pending = typeof call === 'function' ? call(controller.signal) : call;
    pending.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  } catch (error) { clearTimeout(timer); reject(error); }
});

// opts.indicated (Trader Neo, user decision 2026-10-26): the direction the AI or local models indicated. The run trades that
// direction instead of the engine's, so the consensus and every model use it. The validator and the risk rules still apply.
// True until a trade has been taken today (IST): the daily minimum of one trade is then mandatory.
async function dailyTradeRequired(env: Env): Promise<boolean> {
  const start = new Date(`${istDateStr()}T00:00:00+05:30`).toISOString();
  return !(await env.DB.prepare("SELECT 1 FROM trade_tickets WHERE status = 'TRADED' AND created_at >= ? LIMIT 1").bind(start).first());
}

// ---- LangGraph analysis workflow (ai/workflow.ts). The stage bodies are the same code as before, run as graph nodes that
// share one run context. The graph decides the order and the routing; tracing records what each node did.
type RunCtx = TracedContext & {
  runId: string; at: string; limits: Limits; tier: number; interval: number; scheduled: boolean;
  opts: { indicated?: Direction; source?: 'AI' | 'TRADER_NEO'; memory?: string[] };
  saveRun: (status: string, detail: string, extra?: { snapshotId?: string; predictor?: string; refiner?: string; tokens?: number; prediction?: unknown }) => Promise<unknown>;
  pastGate: boolean; mustTrade: boolean; scoring?: string; predictReq?: any;
  rd?: Awaited<ReturnType<typeof readiness>>; snap?: Snapshot; snapshotId?: string;
  pred: Routed | null; ref: Routed | null; refined: Ticket | null;
  okAnswers: OkAnswer[]; answers: Answer[];
  original?: Ticket; consensus?: any; reason?: string; context?: any; promptCap?: number;
  final?: Ticket; checks?: Check[]; cap?: number; ticketId?: string; summary?: string; venue?: string;
  auto?: { ok: boolean; failures: string[] };
  unavailable?: { detail: string; prediction: unknown };
  result: RunResult | null;
};

const ANALYSIS_FNS: Record<AnalysisNode, NodeFn<RunCtx>> = {
  readiness: async ctx => {
    const { env, limits, tier, interval, scheduled, opts, runId } = ctx;
    let rd!: Awaited<ReturnType<typeof readiness>>;
    await runAgent(env, 'data_readiness', interval, async run => { rd = await readiness(run, limits, tier, scheduled ? 3 : 0); });
    ctx.rd = rd;
    if (!rd) {
      await ctx.saveRun('ERROR', 'readiness check failed');
      ctx.result = { runId, status: 'ERROR', detail: 'readiness check failed' };
      return { next: 'END', detail: 'readiness check failed' };
    }
    ctx.snap = opts.indicated ? { ...rd.snap, direction: opts.indicated } : rd.snap;
    return { next: 'gate', detail: `ready=${rd.ready}` };
  },
  gate: async ctx => {
    const { env, runId, scheduled } = ctx;
    const rd = ctx.rd!;
    const snap = ctx.snap!;
    ctx.snapshotId = await storeSnapshot(env, snap);
    if (scheduled && !rd.ready) {
      await ctx.saveRun('SKIPPED_NOT_READY', 'required data missing or stale', { snapshotId: ctx.snapshotId });
      ctx.result = { runId, status: 'SKIPPED_NOT_READY', detail: 'required data missing or stale' };
      return { next: 'END', skipped: true, detail: 'required data missing or stale' };
    }
    if (scheduled && hardBlocked(snap)) {
      await ctx.saveRun('BLOCKED', snap.blocks.join('; '), { snapshotId: ctx.snapshotId });
      ctx.result = { runId, status: 'BLOCKED', detail: snap.blocks.join('; ') };
      return { next: 'END', skipped: true, detail: snap.blocks.join('; ') };
    }
    ctx.mustTrade = rd.ready && snap.live && !snap.blocks.length && await dailyTradeRequired(env);
    // Must match ANALYSIS_EDGES: gate → local → predict. Routing straight to 'predict' threw "routed to undeclared step"
    // on every run (2026-11-03: no AI suggestion all day) and left each run row stuck at RUNNING.
    return { next: 'local', detail: `mustTrade=${ctx.mustTrade}` };
  },
  // Orchestration step 2: the local models as a node. Their shadow votes are already recorded from the laptop's publish; this node
  // reports today's shadow count and the voting state in the run trace. Their consensus vote is taken in predict, once eligible.
  local: async ctx => {
    const since = new Date(Date.now() - 86_400_000).toISOString();
    const shadow = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM local_model_votes WHERE at >= ?').bind(since).first<{ n: number }>();
    const state = await readLocalVotingState(ctx.env);
    const n = Number(shadow?.n ?? 0);
    return { next: 'predict', detail: `${n} local shadow vote(s) in the last 24 h; voting ${state?.eligible ? 'eligible (counted in consensus)' : 'not yet eligible (shadow only)'}` };
  },
  predict: async ctx => {
    ctx.pastGate = true;
    const { env, runId, at, limits, tier, interval, scheduled, mustTrade, opts } = ctx;
    const snap = ctx.snap!;
    const rd = ctx.rd!;
    let pred: Routed | null = null;
    const promptPolicy = await lotCap(env, limits, []);
    const promptCap = promptPolicy.cap;
    const scoring = `\nScoring is advisory: an INTRADAY net return above 0.25% of used margin earns a reward. Losses, small profits and days without trades do not reduce multipliers or raise penalty tiers. AI model direction accuracy updates points separately. Choose naked or hedged strategies on their quoted edge and risk budget; no reward justifies bypassing a rule. context.sizingBudget gives the current lot range, available risk and margin. Return sizing_reason explaining the selected lots.`;
    const baseContext = await buildContext(env, snap, opts.memory ?? []);
    const venue = await tradingMode(env);
    const funds = venue === 'LIVE' ? await latestFunds(env) : null;
    const dailyLossLeft = limits.capital_inr ? limits.capital_inr * limits.daily_loss_limit_pct / 100 + Math.min(0, await todaysPnl(env)) : null;
    const openMargin = await env.DB.prepare("SELECT COALESCE(SUM(margin_used), 0) AS m FROM paper_trades WHERE status IN ('PENDING', 'OPEN', 'CLOSING') AND venue = ?").bind(venue).first<{ m: number }>();
    const context = { ...baseContext, sizingBudget: {
      venue, minimumLots: MIN_LOTS, maximumLots: promptCap, capReasons: promptPolicy.reasons, learning: promptPolicy.learning,
      capital: limits.capital_inr, dailyLossLeft, openMargin: openMargin?.m ?? 0,
      availableMargin: venue === 'LIVE' ? funds?.available_margin ?? funds?.net ?? 0 : null,
      candidates: [snap.recommendation, ...(snap.neutralCandidates ?? []).filter(c => c.eligible)].map(c => ({
        action: c.action, marginPerLotEstimate: c.netPremium == null ? null : marginEstimate(c.legs, c.netPremium, snap.lotSize),
        lossAtStopPerLotBeforeCharges: c.netPremium != null && c.stopLoss != null ? r2((c.netPremium - c.stopLoss) * snap.lotSize) : null,
      })),
      instruction: 'Choose lots inside these budgets and give sizing_reason. Include transaction costs and 5% margin buffer. Do not default to minimum for a strong setup; never invent funds or increase lots beyond the cap. Execution rechecks current budgets.',
    } };
    const predictReq = {
      system: `Return compact JSON only: rationale at most 100 words, changes at most 4 short items, and 3-6 citations using actual snapshot fields only. No prose outside JSON. You are the prediction model of an intraday NIFTY index-options system. You get a deterministic indicator snapshot computed from live NSE data, an advisory multi-day forecast from local statistical models (context.localModelForecast; advisory; null when unavailable or stale. Never put it in citations, which must be snapshot fields), the NSE F&O session rule and status (context.marketSession: trading hours, open/closed, holiday, next open), the economic calendar (context.economicCalendar: high-impact releases from 12 h ago to 48 h ahead plus Indian medium-impact ones, IST times; be cautious about fresh entries within 30 minutes before a high-impact INR or USD release and say so in the rationale), NSE option/flow data from MCP tools (context.mcpSnapshots: PCR, max pain, FII/DII; only recent values are included), both context only and never to be put in citations, the NIFTY candlestick chart from the broker feed summarised on every timeframe from 5 minutes to 5 years (context.multiTimeframeChart: per-timeframe trend, EMA20/50, SuperTrend, RSI, MACD, Bollinger %B, range and last candles, plus a consensus count; use it to check that the trade agrees with the higher-timeframe trend and to place targets/invalidation near the timeframe ranges; context only, never in citations), the latest headlines, retrieved memory (similar past news and end-of-day reflections), recent paper-trade outcomes and context.dailyLearning (the last 7 days of the Daily Learning report: each model's accuracy, trade and suggestion results, what improved and the advice; learn from it, and weigh your own call against those recent results, but never let it loosen the risk rules; context only, never in citations). snapshot.intel holds three checks: breadth (the weighted direction of the NIFTY heavyweights HDFC Bank, Reliance, ICICI Bank, Infosys and TCS; a constituent divergence against a directional debit buy already appears in snapshot.debitBlocks), oiVelocity (the 5- and 15-minute change in call and put open interest around the money; BULLISH_SHORT_SQUEEZE means calls are unwinding while puts are being written, BEARISH_CALL_WRITING the mirror image; treat it as evidence, not a trigger) and strategy (snapshot.intel.strategy.allowed is CREDIT_SPREADS when the IV percentile is above 70, so a debit buy is not permitted then). Predict NIFTY's direction for the rest of today's session and propose one trade ticket: a directional trade when your independent view is BULLISH/BEARISH, a neutral strategy when your independent view is NEUTRAL, or NO_TRADE when the edge is unclear. The local model forecast (XGBoost/LightGBM probabilities for the rest of today's session in context.localModelForecast.today and for the next trading day in nextDay, plus 2-10 day horizons) is an input to your own final prediction, not the prediction itself.${scoring}\n${rules(snap, limits, promptCap, mustTrade)}` + `\nYou are one of several AI models asked independently; your answer is a vote in a weighted consensus with the other models, the deterministic engine and the local models. Add "independent_direction" (BULLISH|BEARISH|NEUTRAL): your own view of NIFTY's direction for the rest of the session from all the data, even when it differs from the engine (the ticket must match your independent_direction and follow every risk rule above).`,
      messages: [{ role: 'user' as const, content: JSON.stringify({ snapshot: snap, context }) }],
      maxTokens: 6000,
      singleAttempt: true,
      repairTruncated: true,
      json: true,
      noThinking: true,
    };

    // Every enabled, tested model predicts in parallel. A model that fails (credits/quota used up, daily budget,
    // outage) is skipped; the others, the engine and the local models still decide. With none left the run stores
    // a prediction-only "AI unavailable" record and no ticket (below).
    const models = await candidates(env, 'analysis');
    const weights = await modelWeights(env);
    const band = voteBand(snap);
    // Decision models (Jev) answer direction + stand-aside from a compact state, in parallel with the text models.
    const deciders = await decisionModels(env);
    const jevState = decisionState(snap, context);
    const decisionsP = Promise.all(deciders.map(d => withDeadline(askDecision(env, d, jevState, DIRECTION_QUESTIONS, { runId }), d.name)
      .catch((e): DecisionResult => ({ ok: false, row: d, error: (e as Error).message.slice(0, 500) }))));
    const answers: Answer[] = await Promise.all(models.map(async (m): Promise<Answer> => {
      const weight = weights.get(m.id)?.weight ?? 1;
      try {
        const res = await withDeadline(signal => route(env, 'analysis', 'ANALYSIS', { ...predictReq, signal }, { only: m.id, tag: { runId } }), m.name);
        return { ok: true, providerId: m.id, name: m.name, weight, ticket: normalize(extractJson(res.text)), res };
      } catch (e) {
        return { ok: false, providerId: m.id, name: m.name, weight, error: (e as Error).message.slice(0, 500) };
      }
    }));
    const okAnswers = answers.filter((a): a is OkAnswer => a.ok);
    const voteDir = (a: OkAnswer): Direction => (a.ticket.independent_direction && DIRS.includes(a.ticket.independent_direction) ? a.ticket.independent_direction : a.ticket.direction);
    await recordVotes(env, runId, at, answers, voteDir, snap.spot, band);
    const decided = await decisionsP;
    const wouldWeight = (id: string) => weights.get(id)?.weight ?? 1;
    const appliedWeight = (d: DecisionResult) => (d.row.decision_vote_live ? wouldWeight(d.row.id) : 0);
    await recordDecisionVotes(env, runId, at, decided, appliedWeight, snap.spot, band);
    // Decision models' answers as shown on the ticket / AI-unavailable record (shadow unless the vote is live).
    const decisionView = decided.map(d => d.ok
      ? { providerId: d.row.id, name: d.row.name, direction: decisionDirection(d.res), standAside: decisionStandAside(d.res), voteLive: !!d.row.decision_vote_live }
      : { providerId: d.row.id, name: d.row.name, error: d.error });

    if (!okAnswers.length) {
      const formatErr = (name: string, err: string) => err.startsWith(`${name}: `) ? err : `${name}: ${err}`;
      const errors = models.length ? answers.map(a => a.ok ? `${a.name}: ok` : formatErr(a.name, a.error)) : ['No tested AI model is enabled for analysis (Settings → AI).'];
      const prediction = aiUnavailablePrediction(snap, context.localModelForecast, rd.ready, errors, decisionView);
      const detail = `All AI models unavailable — prediction only, no trade ticket (${prediction.status === 'AI_UNAVAILABLE' ? `engine ${snap.direction}` : 'no reliable prediction'}). ${errors.join(' | ')}`;
        ctx.unavailable = { detail, prediction };
        return { next: 'unavailable', detail: 'no AI model answered' };
      }

    const base: Vote[] = okAnswers.map(a => ({ voter: a.providerId, name: a.name, kind: 'MODEL', direction: voteDir(a), weight: a.weight, detail: `${a.ticket.action.replace(/_/g, ' ')} · confidence ${a.ticket.confidence}%` }));
    base.push({ voter: 'ENGINE', name: 'Engine + agents (deterministic snapshot)', kind: 'ENGINE', direction: snap.direction, weight: 1, detail: `baseline score ${snap.score.baseline}, ${snap.recommendation.action.replace(/_/g, ' ')}` });
    const lv = consensusLocalVote(context.localModelForecast, await readLocalVotingState(env));
    if (lv) base.push(lv);
    const decisionVotes: (Vote & { live: boolean })[] = [];
    for (const d of decided) {
      const dir = d.ok ? decisionDirection(d.res) : null;
      if (!d.ok || !dir) continue;
      const a = d.res.answers.direction;
      decisionVotes.push({ voter: d.row.id, name: `${d.row.name} (decision model)`, kind: 'DECISION', direction: dir, weight: wouldWeight(d.row.id), live: !!d.row.decision_vote_live,
        detail: `${Object.entries(a.probabilities ?? {}).map(([k, v]) => `${k.toLowerCase()} ${Math.round(v * 100)}%`).join(' / ')}${a.confidence !== undefined ? ` · confidence ${Math.round(a.confidence * 100)}%` : ''}` });
    }
    const participation = consensusParticipation(base, okAnswers.length, models.length, limits.consensus_min_models ?? 1);
    const counted = withDecisionVotes(participation.votes, decisionVotes);
    const votes = counted.votes;
    const t = tally(votes);   // shadow votes weigh 0, so they never change the outcome
    const totalsText = DIRS.map(d => `${d} ${t.totals[d]}`).join(' / ');
    const lead = [...okAnswers].sort((a, b) => b.weight * (b.ticket.confidence || 0) - a.weight * (a.ticket.confidence || 0))[0];
    let chosen: OkAnswer | null = null;
    let reason: string;
    if (!participation.allowed) reason = participation.reason;
    else if (!t.direction) reason = `No majority among ${votes.length} votes (${totalsText}) — no trade`;
    else {
      chosen = pickTicket(okAnswers, t.direction);
      // A neutral vote is a market prediction, not a trade ticket. Give a neutral-voting model one
      // chance to construct a quoted, risk-defined setup before recording NO_TRADE.
      let neutralAttempt = '';
      if (shouldRequestNeutralTicket(t.direction, !!chosen, mustTrade, rd.ready, snap)) {
        const neutralLead = [...okAnswers].filter(a => voteDir(a) === 'NEUTRAL')
          .sort((a, b) => b.weight * (b.ticket.confidence || 0) - a.weight * (a.ticket.confidence || 0))[0] ?? lead;
        if (neutralLead) {
          try {
            const proposal = await withDeadline(signal => route(env, 'analysis', 'ANALYSIS', {
              ...predictReq, signal,
              messages: [...predictReq.messages,
                { role: 'assistant' as const, content: JSON.stringify(neutralLead.ticket) },
                { role: 'user' as const, content: 'The weighted majority predicts NEUTRAL and no model supplied a neutral trade ticket. Recheck the live option quotes and propose an IRON_CONDOR or IRON_FLY if a fully hedged setup meets every quoted-price, timing and risk rule. Consider SHORT_STRANGLE or SHORT_STRADDLE only while intraday entry is open and all naked-selling risk rules pass. Keep direction and independent_direction NEUTRAL. If no safe, valid setup exists, return NO_TRADE and explain the specific obstacle. Return the complete ticket JSON.' }],
            }, { only: neutralLead.providerId, tag: { runId } }), 'neutral ticket');
            const ticket = normalize(extractJson(proposal.text));
            if (ticket.direction === 'NEUTRAL' && ticket.independent_direction === 'NEUTRAL' && NEUTRAL_INCOME_ACTIONS.includes(ticket.action)) {
              chosen = { ...neutralLead, ticket, res: proposal };
              neutralAttempt = 'neutral ticket proposed on follow-up';
            } else {
              neutralAttempt = `neutral follow-up returned ${ticket.action}`;
            }
          } catch (e) {
            neutralAttempt = `neutral ticket attempt failed: ${(e as Error).message.slice(0, 200)}`;
          }
        }
      }
      reason = chosen
        ? `Consensus ${t.direction} (${t.sharePct}% of the weight: ${totalsText}); ${chosen.name}'s ticket has the highest weight × confidence${neutralAttempt ? `; ${neutralAttempt}` : ''}${opts.indicated ? ' — Trader Neo run: the models\' indicated direction replaces the engine\'s' : ''}`
        : `Consensus ${t.direction} (${t.sharePct}%), but no model proposed a trade in that direction${neutralAttempt ? `; ${neutralAttempt}` : ''}`;
    }
    pred = (chosen ?? lead).res;
    const original: Ticket = chosen ? chosen.ticket : {
      direction: t.direction ?? snap.direction, action: 'NO_TRADE', expiry: snap.options.expiry ?? '', legs: [], entry: 0, stop_loss: 0, target: 0, lots: 0, confidence: 0,
      rationale: `${reason}. ${lead.name}: ${lead.ticket.rationale}`.slice(0, 2000),
    };
    // Decision models check the chosen trade: a take-trade score (0–1, a typed score — not a probability that the trade
    // succeeds) and its edge (0 none … 3 strong). Advisory input for the refiner and the user; the validator and risk
    // rules are unchanged. A score below VETO_THRESHOLD is only recorded as "would veto" (shadow).
    const tradeCheck = chosen ? await Promise.all(decided.filter(d => d.ok).map(async d => {
      const r = await withDeadline(askDecision(env, d.row, { ...jevState, proposed_trade: proposedTrade(chosen!.ticket) }, TRADE_QUESTIONS, { runId }), d.row.name)
        .catch((e): DecisionResult => ({ ok: false, row: d.row, error: (e as Error).message.slice(0, 500) }));
      if (!r.ok) return { providerId: d.row.id, name: d.row.name, error: r.error };
      const e = r.res.answers.edge;
      const score = r.res.answers.take_trade?.noul ?? null;
      return { providerId: d.row.id, name: d.row.name, takeTradeScore: score, wouldVeto: wouldVeto(score), vetoThreshold: VETO_THRESHOLD, edgeScore: e?.score ?? null, edgeConfidence: e?.confidence ?? null,
        edgeLabel: e?.score !== undefined ? EDGE_LEVELS[Math.max(0, Math.min(3, Math.round(e.score)))] : null };
    })) : [];
    // Shadow record for the 30-day comparison: the outcome with and without Jev's vote, its stand-aside answer, and —
    // with no majority — whether it confirms the NO_TRADE. None of it changes this run's ticket.
    const shadow = {
      withJev: { direction: counted.withJev.direction, sharePct: counted.withJev.sharePct },
      withoutJev: { direction: counted.withoutJev.direction, sharePct: counted.withoutJev.sharePct },
      jevWouldChangeOutcome: decisionVotes.length > 0 && counted.changesOutcome,
      decisionModels: decisionView.map(v => ('error' in v ? v : { ...v, confirmsNoTrade: t.direction ? null : v.standAside === null ? null : v.standAside !== 'TRADE' })),
      bandPts: band,
    };
    const consensus = {
      direction: t.direction, sharePct: t.sharePct, totals: t.totals, engineDirection: snap.direction, reason, chosen: chosen?.providerId ?? null, votes, tradeCheck, shadow, mustTrade,
      participation: { ...participation, votes: undefined }, sizingBudget: context.sizingBudget,
      strategyDecisions: okAnswers.map(a => ({ providerId: a.providerId, action: a.ticket.action, direction: voteDir(a),
        status: a.providerId === chosen?.providerId && a.ticket.action === chosen.ticket.action ? 'SELECTED_FOR_VALIDATION' : a.ticket.action === 'NO_TRADE' ? 'MODEL_STOOD_ASIDE' : !participation.allowed ? 'INSUFFICIENT_MODELS' : a.ticket.direction !== t.direction ? 'DID_NOT_MATCH_CONSENSUS' : 'LOWER_RANKED_TICKET',
        reason: a.ticket.rationale.slice(0, 400) })),
      models: [...answers.map(a => (a.ok
        ? { providerId: a.providerId, name: a.name, ok: true, weight: a.weight, direction: voteDir(a), action: a.ticket.action, confidence: a.ticket.confidence,
            legs: a.ticket.legs.map(l => `${l.side} ${l.strike}${l.option_type}`).join(' / '), entry: a.ticket.entry, stop_loss: a.ticket.stop_loss, target: a.ticket.target, rationale: a.ticket.rationale.slice(0, 400) }
        : { providerId: a.providerId, name: a.name, ok: false, weight: a.weight, error: a.error })),
      ...decided.filter(d => !d.ok).map(d => ({ providerId: d.row.id, name: `${d.row.name} (decision model)`, ok: false, weight: weights.get(d.row.id)?.weight ?? 1, error: d.ok ? '' : d.error }))],
    };
    ctx.pred = pred; ctx.okAnswers = okAnswers; ctx.answers = answers; ctx.original = original; ctx.consensus = consensus; ctx.reason = reason; ctx.context = context; ctx.promptCap = promptCap;
    ctx.scoring = scoring; ctx.predictReq = predictReq;
    return { next: original.action !== 'NO_TRADE' ? 'refine' : 'validate', detail: reason };
  },
  unavailable: async ctx => {
    const u = ctx.unavailable!;
    await ctx.env.DB.prepare("UPDATE trade_tickets SET status = 'EXPIRED' WHERE status = 'OPEN'").run();
    await ctx.saveRun('AI_UNAVAILABLE', u.detail, { snapshotId: ctx.snapshotId, prediction: u.prediction });
    await logSystemError(ctx.env, 'analysis.ai_unavailable', 'WARN', new Error(u.detail.slice(0, 1000)));
    ctx.result = { runId: ctx.runId, status: 'AI_UNAVAILABLE', detail: u.detail };
    return { next: 'END', detail: 'AI unavailable' };
  },
  refine: async ctx => {
    const { env, runId, interval, mustTrade, consensus, context, answers, limits, scoring } = ctx;
    const promptCap = ctx.promptCap!;
    const snap = ctx.snap!;
    const original = ctx.original!;
    const pred = ctx.pred;
    let refined: Ticket | null = null;
    let ref: Routed | null = null;
    if (original.action !== 'NO_TRADE') {
      const lessonNote = await agentLessonNote(env, 'prediction_refiner');
      // Step 4: recalled setups for the refiner prompt. Empty while the 'ai.prompt_recall' flag is off.
      const recallNote = await promptRecallBlock(env, `refine ${original.direction} ${original.action} ${(original.legs ?? []).map((l: any) => `${l.side} ${l.strike}${l.option_type}`).join(' ')}`);
      await runAgent(env, 'prediction_refiner', interval, async run => {
        run.check('review draft ticket against the snapshot');
        run.input({ draft: original, snapshotAt: snap.at });
        try {
          ref = await withDeadline(signal => route(env, 'refiner', 'REFINER', {
            signal,
            system: `Return compact JSON only: rationale at most 100 words, changes at most 4 short items, and 3-6 citations using actual snapshot fields only. No prose outside JSON. You are the Refiner (agent 11) of an intraday NIFTY options system. Review the draft ticket another model produced from the same snapshot. It was chosen by a weighted vote of all the AI models, the engine and the local models (consensus: every model's independent direction view, ticket and weight); use the other models' tickets and rationales to improve it. Adjust strikes, entry, stop_loss, target, lots and confidence where the data supports it. You may give your own independent prediction, including a different direction (then return NO_TRADE or a ticket in your direction). You can NEVER loosen risk: (entry - stop_loss) must not exceed the draft's and lots must not exceed the draft's (${original.lots}). You get the same context as the prediction model: latest headlines, retrieved memory (similar past news and end-of-day reflections), recent trade outcomes, the local model forecast (context.localModelForecast, nextDay = XGBoost/LightGBM next-trading-day probabilities), the market session, the economic calendar (upcoming high-impact releases) NSE flow data from MCP tools (context.mcpSnapshots: PCR, max pain, FII/DII) and the multi-timeframe chart summary (context.multiTimeframeChart, 5 minutes to 5 years). Weigh them as context only; never put them in citations, which must be snapshot fields. Add "changes" (list of what you changed and why), "independent_direction" and "agrees_with_draft".${scoring}${lessonNote}${recallNote}\n${rules(snap, limits, Math.min(promptCap, original.lots || 1), mustTrade)}` + (consensus.tradeCheck.length ? `\nconsensus.decisionModelTradeCheck: a decision model (TypeSafe Jev, typed answers, no text) judged this draft — takeTradeScore (0–1 typed score for "should it be taken now"; not a probability that the trade succeeds) and edgeScore (0 no edge … 3 strong edge). Treat a low probability or weak edge as a reason to tighten risk or return NO_TRADE; it can never justify loosening risk.` : ''),
            // Shadow data (Jev's uncounted vote, stand-aside, "would veto") is left out so it cannot influence the ticket.
            messages: [{ role: 'user', content: JSON.stringify({ draft: original, consensus: { ...consensus, votes: undefined, shadow: undefined, tradeCheck: undefined,
              decisionModelTradeCheck: consensus.tradeCheck.map((x: Record<string, unknown>) => ({ ...x, wouldVeto: undefined, vetoThreshold: undefined })) }, snapshot: snap, context }) }],
            maxTokens: 6000, repairTruncated: true,
            singleAttempt: true,
            json: true,
            noThinking: true,
          }, { avoid: pred!.providerId, exclude: answers.filter(answer => !answer.ok).map(answer => answer.providerId), tag: { runId } }), 'refiner');
          refined = normalize(extractJson(ref.text));
        } catch (e) {
          run.find({ severity: 'WARN', title: 'Refiner could not review the ticket', detail: (e as Error).message.slice(0, 300) });
        }
      });
    }
    ctx.ref = ref; ctx.refined = refined;
    return { next: 'validate', detail: refined ? 'ticket refined' : 'ticket kept' };
  },
  validate: async ctx => {
    const { env, limits, tier, interval, mustTrade, runId, context, consensus, refined, ref, predictReq } = ctx;
    const snap = ctx.snap!;
    const rd = ctx.rd!;
    const original = ctx.original!;
    const pred = ctx.pred!;
    // Every trade carries a trailing stop to protect profit: the AI's own, or the default.
    const picked: Ticket = refined ?? original;
    const withTrail = (t: Ticket): Ticket => t.action !== 'NO_TRADE' && !t.trailing ? { ...t, trailing: defaultTrailing(t.entry, t.target) } : t;
    let final: Ticket = repairTicket(withTrail(picked), snap).ticket;
    const cap = (await lotCap(env, limits, [pred.providerId, (ref as Routed | null)?.providerId])).cap;
    const lossLeft = limits.capital_inr ? (limits.capital_inr * limits.daily_loss_limit_pct) / 100 + Math.min(0, await todaysPnl(env)) : null;
    const draftRepaired = repairTicket(original, snap).ticket;
    const checkTicket = (t: Ticket) => validateTicket(t, snap, { cap, limits, ready: rd.ready, draft: draftRepaired, refined: !!refined, tier, dailyLossLeft: lossLeft, context, mustTrade, consensusDirection: consensus.direction });
    let checks: Check[] = [];
    await runAgent(env, 'prediction_validator', interval, async run => {
      checks = checkTicket(final);
      if (consensus.participation?.allowed === false) checks.push({ check: 'Minimum AI participation', ok: false, detail: consensus.participation.reason });
      // Re-draft: when the ticket breaks a rule, the drafting model gets the broken rules once and drafts again. The new
      // ticket is used only if it passes every check; otherwise the original stays and its failures are recorded.
      if (consensus.participation?.allowed !== false && !checks.every(c => c.ok) && (final.action !== 'NO_TRADE' || mustTrade)) {
        const broken = checks.filter(c => !c.ok).map(c => `- ${c.check}: ${c.detail}`).join('\n');
        try {
          const redo = await withDeadline(signal => route(env, 'analysis', 'ANALYSIS', {
            signal,
            ...predictReq,
            messages: [...predictReq.messages,
              { role: 'assistant' as const, content: JSON.stringify(final) },
              { role: 'user' as const, content: `This ticket breaks these rules:\n${broken}\nDraft a new ticket that follows every rule. Every strike must be a multiple of ${STRIKE_GRID}.` }],
          }, { only: pred!.providerId, tag: { runId } }), 're-draft');
          const again =repairTicket(withTrail(normalize(extractJson(redo.text))), snap).ticket;
          const againChecks = checkTicket(again);
          // A NO_TRADE re-draft passes every check trivially, so it must not replace the rejected trade: the trade stays
          // REJECTED with its broken rules visible, and the NO_TRADE answer is recorded as a note.
          if (again.action === 'NO_TRADE') {
            run.find({ severity: 'INFO', title: 'Re-draft chose NO_TRADE; rejected trade kept', detail: broken.slice(0, 300) });
          } else if (againChecks.every(c => c.ok)) {
            run.find({ severity: 'INFO', title: 'Ticket re-drafted after a rule break', detail: broken.slice(0, 300) });
            final = again;
            checks = againChecks;
          } else {
            run.find({ severity: 'INFO', title: 'Re-draft still broke a rule', detail: againChecks.filter(c => !c.ok).map(c => c.check).join('; ').slice(0, 300) });
          }
        } catch (e) {
          run.find({ severity: 'WARN', title: 'Re-draft could not be made', detail: (e as Error).message.slice(0, 300) });
        }
      }
      run.check('ticket checks', checks.length);
      run.input({ ticket: final, checks });
      const loosened = checks.find(c => c.check === 'Refiner did not loosen risk' && !c.ok);
      if (loosened) run.find({ severity: 'WARN', title: 'Refiner tried to loosen a risk rule', detail: loosened.detail });
      const fake = checks.find(c => c.check === 'Quoted figures exist in the data' && !c.ok);
      if (fake) run.find({ severity: 'WARN', title: 'AI ticket quoted figures that are not in the data', detail: fake.detail });
    });
    consensus.validationResult = { action: final.action, lots: final.lots, valid: checks.every(c => c.ok), failures: checks.filter(c => !c.ok) };
    ctx.final = final; ctx.checks = checks; ctx.cap = cap;
    return { next: 'persist', detail: checks.every(x => x.ok) ? 'checks passed' : 'checks failed' };
  },
  persist: async ctx => {
    const { env, runId, opts, saveRun, snapshotId, consensus, reason, original, okAnswers, answers, ref, refined } = ctx;
    const snap = ctx.snap!;
    const pred = ctx.pred!;
    const final = ctx.final!;
    const checks = ctx.checks!;
    const cap = ctx.cap!;
    const valid = checks.every(c => c.ok);
    const ticketId = randomId('tk');
    const tokens = okAnswers.reduce((a, x) => a + (x.res.inputTokens ?? 0) + (x.res.outputTokens ?? 0), 0) + ((ref as Routed | null)?.inputTokens ?? 0) + ((ref as Routed | null)?.outputTokens ?? 0);
    const status = !valid ? 'REJECTED' : final.action === 'NO_TRADE' ? 'DISMISSED' : 'OPEN';
    // A new run replaces the previous suggestion: a ticket still waiting for a manual Execute expires now.
    await env.DB.prepare("UPDATE trade_tickets SET status = 'EXPIRED' WHERE status = 'OPEN'").run();
    await env.DB.prepare(`INSERT INTO trade_tickets (id, created_at, run_id, snapshot_id, original_json, refined_json, final_json, predictor_id, refiner_id, validation_status, validation_json, status, spot_at_creation, direction, trade_type, source, prediction_id, consensus_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(ticketId, nowIso(), runId, snapshotId, JSON.stringify(original), refined ? JSON.stringify(refined) : null, JSON.stringify(final),
      pred.providerId, (ref as Routed | null)?.providerId ?? null, valid ? 'VALIDATED' : 'REJECTED', JSON.stringify(checks), status, snap.spot, final.direction,
      final.trade_type ?? 'INTRADAY', opts.source ?? 'AI', null, JSON.stringify(consensus)).run();
    const failed = checks.filter(c => !c.ok).map(c => `${c.check}: ${c.detail}`);
    const modelsLine = `${okAnswers.length}/${answers.length} AI models answered${answers.some(a => !a.ok) ? ` (skipped: ${answers.filter(a => !a.ok).map(a => a.name).join(', ')})` : ''}`;
    await saveRun(!valid ? 'TICKET' : final.action === 'NO_TRADE' ? 'NO_TRADE' : 'TICKET', `${modelsLine}. ${!valid ? `rejected — ${failed.join(' | ')}` : final.action === 'NO_TRADE' ? final.rationale : `${final.action} validated — ${reason}`}`,
      { snapshotId, predictor: pred.providerId, refiner: (ref as Routed | null)?.providerId, tokens });

    const result: RunResult = { runId, status: !valid ? 'REJECTED' : final.action === 'NO_TRADE' ? 'NO_TRADE' : 'VALIDATED', detail: `${modelsLine}. ${valid ? final.rationale : failed.join(' | ')}`, ticketId };
    ctx.ticketId = ticketId;
    // Stored on the context so the trade stage and the run's return value see this decision (it was never set, so a
    // trade placed from a ticket left the run marked ERROR and lost the trade id).
    ctx.result = result;
    if (valid && final.action !== 'NO_TRADE') {
      const lots = Math.min(final.lots, cap);
      const venue = await tradingMode(env);
      const summary = `${final.trade_type ?? 'INTRADAY'} ${final.action} ${final.legs.map(l => `${l.side} ${l.strike}${l.option_type}`).join(' / ')} · entry ${final.entry} · SL ${final.stop_loss} · target ${final.target}${final.trailing ? ` · trail ${final.trailing.trail_by} after ${final.trailing.activate_at}` : ''} · ${lots} lot(s) · confidence ${final.confidence}%`;
      if ((await executionMode(env)) === 'MANUAL') {
        // Manual mode: the ticket waits on the AI Suggestion page for the user's Execute until the next run replaces it.
        result.detail = `Manual mode — waiting for your Execute on the AI Suggestion page. ${result.detail}`;
        await sendTelegram(env, `🖐 Manual mode — validated NIFTY ticket waiting for your Execute (${venue}) on the AI Suggestion page. It expires at the next analysis run.\n${summary}\n${reason}\n${final.rationale}`).catch(() => {});
        return { next: 'END', detail: 'manual mode: waiting for Execute' };
      }
      ctx.summary = summary; ctx.venue = venue;
      return { next: 'precheck', detail: `${venue} auto` };
    }
    return { next: 'END', detail: result.status };
  },
  // Trade execution, as three traced stages: the pre-trade checks decide between placing the order and a refusal notice.
  precheck: async ctx => {
    const final = ctx.final!;
    ctx.auto = await preTradeChecks(ctx.env, 'AUTO', final.trade_type ?? 'INTRADAY', final.expiry, final.legs, final.action, ctx.venue === 'PAPER' || ctx.venue === 'LIVE' ? ctx.venue : null);
    return ctx.auto.ok
      ? { next: 'trade', detail: 'pre-trade checks passed' }
      : { next: 'refused', detail: `refused: ${ctx.auto.failures.join('; ') || 'unknown'}` };
  },
  trade: async ctx => {
    const { env } = ctx;
    const venue = ctx.venue!;
    const summary = ctx.summary!;
    const ticketId = ctx.ticketId!;
    const result = ctx.result!;
    // AI auto trade: the Paper/Live switch picks the venue.
    try {
      // Trader Neo trades on paper until the broker balance is confirmed (funds sync reads 0.0000 for every balance).
      // Venue follows the Paper/Live switch on the Trading page for every AI run, Trader Neo included.
      const tr = await executeTicket(env, ticketId, 'AUTO');
      result.tradeId = tr.id;
    } catch (e) {
      await logSystemError(env, `analysis.auto_${venue.toLowerCase()}`, 'ERROR', e);
      await sendTelegram(env, `${venue === 'LIVE' ? '🚨' : '⚠️'} Validated ticket could not be ${venue === 'LIVE' ? 'traded LIVE' : 'paper-traded'}: ${(e as Error).message}\n${summary}`).catch(() => {});
    }
    return { next: 'END', detail: result.tradeId ? `traded ${result.tradeId}` : 'not traded' };
  },
  refused: async ctx => {
    const final = ctx.final!;
    const venue = ctx.venue!;
    const summary = ctx.summary!;
    const auto = ctx.auto!;
    await sendTelegram(ctx.env, `⏸ Validated NIFTY ticket NOT traded (${final.direction}) — ${venue} mode\n${summary}\n${final.rationale}\n\nPre-trade checks refused it: ${auto.failures.join('; ') || 'unknown'}`).catch(() => {});
    return { next: 'END', detail: 'not traded: pre-trade checks refused it' };
  },
};

let analysisGraphCache: ReturnType<typeof compileWorkflow<RunCtx>> | undefined;
const analysisGraph = () => (analysisGraphCache ??= compileWorkflow<RunCtx>(ANALYSIS_FNS));

export async function runAnalysis(env: Env, trigger: 'SCHEDULE' | 'MANUAL' | 'GAP_RECHECK' | 'TRADER_NEO', opts: { indicated?: Direction; source?: 'AI' | 'TRADER_NEO'; memory?: string[] } = {}): Promise<RunResult> {
  const runId = randomId('run');
  const at = nowIso();
  const limits = await loadLimits(env);
  const tier = await systemTier(env);
  const interval = (await env.DB.prepare('SELECT analysis_interval_min AS i FROM ai_system_settings WHERE id = 1').first<{ i: number }>())?.i ?? 60;
  const scheduled = trigger !== 'MANUAL';
  // The run is recorded as RUNNING before any model is called: an overlapping cron tick sees it (jobs/analysis.ts) and a
  // run that stalls is visible on the page. saveRun writes the outcome into that same row.
  await env.DB.prepare("INSERT INTO ai_analysis_runs (id, at, trigger, status, detail) VALUES (?, ?, ?, 'RUNNING', 'in progress')").bind(runId, at, trigger).run();
  const saveRun = (status: string, detail: string, extra: { snapshotId?: string; predictor?: string; refiner?: string; tokens?: number; prediction?: unknown } = {}) =>
    env.DB.prepare('UPDATE ai_analysis_runs SET snapshot_id = ?, status = ?, detail = ?, predictor_id = ?, refiner_id = ?, tokens = ?, prediction_json = ?, finished_at = ? WHERE id = ?')
      .bind(extra.snapshotId ?? null, status, detail.slice(0, 2000), extra.predictor ?? null, extra.refiner ?? null, extra.tokens ?? 0,
        extra.prediction === undefined ? null : JSON.stringify(extra.prediction), nowIso(), runId).run();

  const ctx: RunCtx = { env, spans: [], runId, at, limits, tier, interval, scheduled, opts, saveRun, pastGate: false, mustTrade: false,
    pred: null, ref: null, refined: null, okAnswers: [], answers: [], result: null };
  try {
    await runWorkflow(analysisGraph(), ctx);
  } catch (e) {
    // Readiness and the gate ran outside the original try block; their errors still propagate unchanged.
    // Failures before the gate are recorded too, so no run row is left at RUNNING (a stuck RUNNING row blocks the next runs).
    const msg = (e as Error).message.slice(0, 1000);
    await saveRun('ERROR', msg, { snapshotId: ctx.snapshotId, predictor: ctx.pred?.providerId, refiner: ctx.ref?.providerId }).catch(() => {});
    await logSystemError(env, 'analysis.run', 'ERROR', e);
    ctx.result = { runId, status: 'ERROR', detail: msg };
    if (!ctx.pastGate) throw e;
  } finally {
    // Monitoring only: a failed trace write never changes the run's outcome.
    await saveSpans(env, runId, ctx.spans).catch(() => {});
  }
  return ctx.result ?? { runId, status: 'ERROR', detail: 'workflow ended without a result' };
}
