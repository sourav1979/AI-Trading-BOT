// Local models as shadow voters (orchestration step 2) and the voting-eligibility check for step 6.
// A local model's direction call is recorded with the prediction it came from, judged against the day's close, and kept
// out of the consensus. Voting becomes eligible only after SHADOW_DAYS of shadow data, with enough judged calls and an
// accuracy at or above ACCURACY_FLOOR. Eligibility is reported only; it does not change any trade.
import type { Env } from '../env';
import { nowIso } from '../lib/db';
import { sendTelegram } from '../lib/telegram';

export const SHADOW_DAYS = 30;
export const ACCURACY_FLOOR = 0.5;
export const MIN_JUDGED = 30;
const HORIZONS = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const MODEL = /^[a-z_]{2,30}$/;
const DAY = 86_400_000;

export interface ShadowVote { model: string; horizon: number; bullish: number; bearish: number; sideways: number }

// The direction with the highest probability. Ties and "no clear winner" resolve to SIDEWAYS.
export function directionOf(p: { bullish: number; bearish: number; sideways: number }): 'BULLISH' | 'BEARISH' | 'SIDEWAYS' {
  if (p.bullish > p.bearish && p.bullish > p.sideways) return 'BULLISH';
  if (p.bearish > p.bullish && p.bearish > p.sideways) return 'BEARISH';
  return 'SIDEWAYS';
}

// 1 when a BULLISH/BEARISH call matched the move from the prediction's spot to the close, 0 when it did not, null when it
// cannot be judged (a SIDEWAYS call, or no spot or close).
export function shadowCorrect(direction: string, spot: number | null, close: number | null): number | null {
  if (spot === null || close === null || !Number.isFinite(spot) || !Number.isFinite(close)) return null;
  if (direction === 'BULLISH') return close > spot ? 1 : 0;
  if (direction === 'BEARISH') return close < spot ? 1 : 0;
  return null;
}

const finite01 = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

// Stores the valid votes of one published prediction. Invalid entries are skipped, never stored.
export async function recordShadowVotes(env: Env, predictionId: string, at: string, spot: number | null, votes: unknown): Promise<number> {
  if (!Array.isArray(votes)) return 0;
  const rows = (votes as any[]).filter(v => v && MODEL.test(v.model) && HORIZONS.has(v.horizon) && finite01(v.bullish) && finite01(v.bearish) && finite01(v.sideways))
    .map(v => ({ ...v, direction: directionOf(v) }));
  if (!rows.length) return 0;
  const stmts = rows.map(v => env.DB.prepare(`INSERT OR IGNORE INTO local_model_votes (prediction_id, model, horizon, at, spot, bullish, bearish, sideways, direction)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(predictionId, v.model, v.horizon, at, spot, v.bullish, v.bearish, v.sideways, v.direction));
  const results = await env.DB.batch(stmts);
  return results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}

// End of day: judge the same-day (horizon 0) shadow calls made since `since` against the day's close.
export async function judgeShadowVotes(env: Env, since: string, until: string, close: number | null): Promise<number> {
  if (close === null) return 0;
  const rows = (await env.DB.prepare("SELECT prediction_id, model, horizon, direction, spot FROM local_model_votes WHERE judged IS NULL AND horizon = 0 AND at >= ? AND at < ?")
    .bind(since, until).all<{ prediction_id: string; model: string; horizon: number; direction: string; spot: number | null }>()).results;
  const stmts = rows.map(r => {
    const c = shadowCorrect(r.direction, r.spot, close);
    return env.DB.prepare('UPDATE local_model_votes SET judged = ?, correct = ? WHERE prediction_id = ? AND model = ? AND horizon = ?')
      .bind(c === null ? 0 : 1, c, r.prediction_id, r.model, r.horizon);
  });
  if (stmts.length) await env.DB.batch(stmts);
  return rows.length;
}

// The stored eligibility, for the consensus. Null when the EOD job has not written it yet.
export async function readLocalVotingState(env: Env): Promise<{ eligible: boolean; judged: number; correct: number; accuracy: number | null } | null> {
  const r = await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'local.voting'").first<{ value_json: string }>();
  if (!r) return null;
  const v = JSON.parse(r.value_json);
  return { eligible: v.eligible === true, judged: Number(v.judged ?? 0), correct: Number(v.correct ?? 0), accuracy: v.accuracy ?? null };
}

export interface VotingStatus { eligible: boolean; since: string | null; days: number; judged: number; correct: number; accuracy: number | null; checkedAt: string }

// Pure: eligible once the shadow period has run, with enough judged calls and an accuracy at or above the floor.
export function votingEligibility(p: { firstAt: string | null; now: number; judged: number; correct: number }): Omit<VotingStatus, 'checkedAt'> {
  const days = p.firstAt ? (p.now - Date.parse(p.firstAt)) / DAY : 0;
  const accuracy = p.judged ? p.correct / p.judged : null;
  const eligible = days >= SHADOW_DAYS && p.judged >= MIN_JUDGED && accuracy !== null && accuracy >= ACCURACY_FLOOR;
  return { eligible, since: p.firstAt, days: Math.floor(days), judged: p.judged, correct: p.correct, accuracy };
}

export async function votingStatus(env: Env, now = Date.now()): Promise<Omit<VotingStatus, 'checkedAt'>> {
  const first = await env.DB.prepare('SELECT MIN(at) AS first FROM local_model_votes').first<{ first: string | null }>();
  const since = new Date(now - SHADOW_DAYS * DAY).toISOString();
  const acc = await env.DB.prepare('SELECT COUNT(*) AS judged, COALESCE(SUM(correct), 0) AS correct FROM local_model_votes WHERE judged = 1 AND at >= ?')
    .bind(since).first<{ judged: number; correct: number }>();
  return votingEligibility({ firstAt: first?.first ?? null, now, judged: Number(acc?.judged ?? 0), correct: Number(acc?.correct ?? 0) });
}

// Runs at the end of day: judges the day's shadow calls, then records eligibility. Sends one alert when it first becomes eligible.
export async function shadowEndOfDay(env: Env, since: string, until: string, close: number | null, now = Date.now()) {
  await judgeShadowVotes(env, since, until, close);
  const status = await votingStatus(env, now);
  const prev = await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'local.voting'").first<{ value_json: string }>();
  const wasEligible = prev ? !!JSON.parse(prev.value_json).eligible : false;
  const at = nowIso();
  await env.DB.prepare(`INSERT INTO agent_state (key, value_json, updated_at) VALUES ('local.voting', ?1, ?2)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
    .bind(JSON.stringify({ ...status, checkedAt: at }), at).run();
  if (status.eligible && !wasEligible) {
    await sendTelegram(env, `🗳️ Local models are eligible to vote: ${status.judged} judged shadow calls over ${status.days} days, ${((status.accuracy ?? 0) * 100).toFixed(1)}% correct. Voting is not switched on until you approve it.`).catch(() => 0);
  }
  return status;
}
