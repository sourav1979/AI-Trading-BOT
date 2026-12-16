// AI review of the Limits Panel (advisory only). After each scheduled analysis run and each closed trade, one AI model
// looks at the recent suggestions and results and proposes at most a few value changes. Each proposal is stored as a
// PENDING suggestion with its reason; nothing changes until the user applies it (settings routes).
import type { Env } from '../env';
import { logSystemError, nowIso } from '../lib/db';
import { randomId } from '../lib/crypto';
import { loadLimits } from '../engine/signals';
import { LIMIT_RULES } from '../routes/settings';
import { extractJson, route } from './router';

// The fields the AI may suggest. Gap weights are left out: they must add up to 100, so one change alone is invalid.
export const TUNABLE_FIELDS: Record<string, string> = {
  exhaustion_cutoff_pct: 'Momentum exhaustion cutoff',
  breakeven_safety_factor: 'Premium breakeven factor',
  min_vol_confidence_pct: 'Min volatility confidence',
  tier2_min_vol_confidence_pct: 'Tier 2: min volatility confidence',
  tier2_exhaustion_cutoff_pct: 'Tier 2: exhaustion cutoff',
  gap_deadband_pct: 'Gap dead-band',
  gap_backing_pass_score: 'Backing pass score',
  oi_wall_proximity_pts: 'OI wall "testing" distance',
  oi_fresh_writing_pct: 'Fresh writing OI increase',
  daily_loss_limit_pct: 'Daily loss limit',
  max_lots: 'Max lots per order',
};

// A single suggestion may move a value by at most this share of its current value.
export const MAX_STEP_SHARE = 0.2;
export const MAX_SUGGESTIONS = 3;

export interface Suggestion { field: string; value: number; reason: string }

// Returns why a suggested value is refused, or null when it is allowed.
export function checkSuggestion(field: string, value: number, current: number): string | null {
  if (!(field in TUNABLE_FIELDS)) return `${field} is not a field the AI may suggest`;
  if (!Number.isFinite(value)) return 'value is not a number';
  const rule = LIMIT_RULES[field];
  if (rule && (value < rule[0] || value > rule[1])) return `${value} is outside ${rule[0]}–${rule[1]}`;
  if (Math.abs(value - current) > Math.abs(current) * MAX_STEP_SHARE + 1e-9) return `change larger than ${MAX_STEP_SHARE * 100}% of the current value ${current}`;
  if (value === current) return 'no change';
  return null;
}

// Reads the model's reply: tolerant of prose or fences around the JSON. Invalid entries are dropped, never trusted.
export function parseSuggestions(text: string, current: Record<string, number>): Suggestion[] {
  let parsed: any;
  try { parsed = extractJson<any>(text); } catch { return []; }
  const list: unknown[] = Array.isArray(parsed?.suggestions) ? parsed.suggestions : [];
  const out: Suggestion[] = [];
  // Check every entry first, then keep up to MAX_SUGGESTIONS valid ones.
  for (const s of list) {
    if (out.length >= MAX_SUGGESTIONS) break;
    const x = s as { field?: unknown; value?: unknown; reason?: unknown };
    if (typeof x.field !== 'string' || typeof x.reason !== 'string') continue;
    const value = Number(x.value);
    const cur = current[x.field];
    if (typeof cur !== 'number' || checkSuggestion(x.field, value, cur)) continue;
    out.push({ field: x.field, value, reason: x.reason.slice(0, 300) });
  }
  return out;
}

const SYSTEM = `You review the risk and entry settings of an NIFTY options trading system. You get the current values, the allowed range of each, and the recent analysis runs and closed trades with their results.
Suggest at most ${MAX_SUGGESTIONS} value changes, only for the listed fields, each within the allowed range and at most ${MAX_STEP_SHARE * 100}% away from the current value.
Suggest a change only when the recent evidence supports it. With few closed trades or no clear pattern, return an empty list.
Reply with one JSON object only: {"suggestions":[{"field":"<field name>","value":<number>,"reason":"<one sentence citing the evidence>"}]}`;

// One review: never throws, so it cannot break an analysis run or a trade close.
export async function reviewLimits(env: Env, trigger: 'RUN' | 'TRADE_CLOSED') {
  try {
    const limits = (await loadLimits(env)) as unknown as Record<string, number>;
    const current: Record<string, number> = {};
    for (const f of Object.keys(TUNABLE_FIELDS)) if (typeof limits[f] === 'number') current[f] = limits[f];

    const [trades, runs] = await Promise.all([
      env.DB.prepare("SELECT trade_type, mode, result, pnl, exit_reason, closed_at FROM paper_trades WHERE status = 'CLOSED' ORDER BY closed_at DESC LIMIT 10").all(),
      env.DB.prepare("SELECT at, trigger, status, substr(detail, 1, 240) AS detail FROM ai_analysis_runs WHERE trigger != 'GAP_RECHECK' ORDER BY at DESC LIMIT 10").all(),
    ]);
    const ranges = Object.fromEntries(Object.keys(current).map(f => [f, LIMIT_RULES[f]]));
    const data = { now: nowIso(), trigger, current, allowedRanges: ranges, recentTrades: trades.results, recentRuns: runs.results };

    const res = await route(env, 'analysis', 'REVIEW', {
      system: SYSTEM,
      messages: [{ role: 'user', content: JSON.stringify(data) }],
      maxTokens: 1200,
      json: true,
    });
    const suggestions = parseSuggestions(res.text, current);
    if (!suggestions.length) return;

    const stmts = [];
    for (const s of suggestions) {
      // A newer suggestion for the same field replaces the older pending one.
      stmts.push(env.DB.prepare("UPDATE limit_suggestions SET status = 'SUPERSEDED', decided_at = ? WHERE field = ? AND status = 'PENDING'").bind(nowIso(), s.field));
      stmts.push(env.DB.prepare('INSERT INTO limit_suggestions (id, at, trigger, field, current_value, suggested_value, reason, evidence_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(randomId('lsg'), nowIso(), trigger, s.field, current[s.field], s.value, s.reason, JSON.stringify({ trades: trades.results.length, runs: runs.results.length, model: res.providerName })));
    }
    await env.DB.batch(stmts);
  } catch (e) {
    await logSystemError(env, 'ai.limits_review', 'WARN', e, { trigger });
  }
}
