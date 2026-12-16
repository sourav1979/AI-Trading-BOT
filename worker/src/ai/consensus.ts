// Multi-model consensus (user decision 2026-10-12): every enabled, tested AI model predicts on every run; each casts
// a vote with its own independent direction view, weighted by its 30-day direction accuracy. The deterministic engine
// (the agents' snapshot) and the local-model forecast vote too. The direction with more than half of the total
// weight wins; without such a majority the run is NO_TRADE. Pure functions here; the run lives in pipeline.ts.
import type { Env } from '../env';
import type { Direction } from '../engine/signals';
import type { Ticket } from './pipeline';

export interface Vote { voter: string; name: string; kind: 'MODEL' | 'ENGINE' | 'LOCAL' | 'DECISION'; direction: Direction; weight: number; detail?: string }
export interface Tally { totals: Record<Direction, number>; total: number; direction: Direction | null; sharePct: number }

const r2 = (v: number) => Math.round(v * 100) / 100;
export const DIRECTIONS: Direction[] = ['BULLISH', 'BEARISH', 'NEUTRAL'];

export function tally(votes: Vote[]): Tally {
  const totals: Record<Direction, number> = { BULLISH: 0, BEARISH: 0, NEUTRAL: 0 };
  for (const v of votes) if (DIRECTIONS.includes(v.direction) && v.weight > 0) totals[v.direction] += v.weight;
  const total = DIRECTIONS.reduce((a, d) => a + totals[d], 0);
  const best = DIRECTIONS.reduce((a, d) => (totals[d] > totals[a] ? d : a), 'BULLISH' as Direction);
  const share = total > 0 ? totals[best] / total : 0;
  return { totals: { BULLISH: r2(totals.BULLISH), BEARISH: r2(totals.BEARISH), NEUTRAL: r2(totals.NEUTRAL) }, total: r2(total), direction: share > 0.5 ? best : null, sharePct: r2(share * 100) };
}

// Weight from a model's judged votes: 0.5 + Laplace-smoothed accuracy, so 0.5 (always wrong) … 1.5 (always right);
// an unjudged model starts at 1.0.
export const accuracyWeight = (judged: number, correct: number) => r2(0.5 + (correct + 1) / (judged + 2));

// Recent-form factor from the last 7 days (Daily Learning): a model below 45% with at least 5 judged calls weighs half,
// one at 65% or more gets +20%. Fewer judged calls keep the 30-day weight unchanged.
export function recentFactor(judged7: number, correct7: number) {
  if (judged7 < 5) return 1;
  const acc = correct7 / judged7;
  if (acc < 0.45) return 0.5;
  if (acc >= 0.65) return 1.2;
  return 1;
}

export async function modelWeights(env: Env): Promise<Map<string, { weight: number; judged: number; correct: number }>> {
  const since30 = new Date(Date.now() - 30 * 86400_000).toISOString();
  const since7 = new Date(Date.now() - 7 * 86400_000).toISOString();
  const [rows, recent] = await Promise.all([
    env.DB.prepare(`SELECT provider_id, COUNT(*) AS n, COALESCE(SUM(direction_correct), 0) AS ok FROM ai_model_votes
      WHERE at >= ? AND direction_correct IS NOT NULL GROUP BY provider_id`).bind(since30).all<{ provider_id: string; n: number; ok: number }>(),
    env.DB.prepare(`SELECT provider_id, COUNT(*) AS n, COALESCE(SUM(direction_correct), 0) AS ok FROM ai_model_votes
      WHERE at >= ? AND direction_correct IS NOT NULL GROUP BY provider_id`).bind(since7).all<{ provider_id: string; n: number; ok: number }>(),
  ]);
  const last7 = new Map(recent.results.map(r => [r.provider_id, r]));
  return new Map(rows.results.map(r => {
    const f = last7.get(r.provider_id);
    const factor = recentFactor(f?.n ?? 0, f?.ok ?? 0);
    return [r.provider_id, { weight: r2(Math.min(1.8, Math.max(0.25, accuracyWeight(r.n, r.ok) * factor))), judged: r.n, correct: r.ok }];
  }));
}

// The local engine's vote: today's (0d) outlook while the session runs, else the next trading day's. Reliable
// horizons (a model beat the naive baseline in walk-forward tests) weigh 1, others are not counted.
export function localVote(forecast: { today?: any; nextDay?: any } | null): Vote | null {
  for (const [key, label] of [['today', 'rest of today'], ['nextDay', 'next trading day']] as const) {
    const h = forecast?.[key];
    const o = String(h?.outlook ?? '');
    if (!h?.reliable || !['BULLISH', 'BEARISH', 'SIDEWAYS'].includes(o)) continue;
    const p = h.probabilities ?? {};
    return { voter: 'LOCAL', name: 'Local models (XGBoost/LightGBM)', kind: 'LOCAL', direction: o === 'SIDEWAYS' ? 'NEUTRAL' : (o as Direction), weight: 1,
      detail: `${label}: bullish ${p.bullish ?? '—'} / sideways ${p.sideways ?? '—'} / bearish ${p.bearish ?? '—'}` };
  }
  return null;
}

export interface LocalVotingState { eligible: boolean; judged: number; correct: number; accuracy: number | null }

// The local models' consensus vote, under the voting rule decided on 2026-11-02: it counts only after the 30-day shadow check
// has passed (agent_state 'local.voting'), and its weight comes from the shadow accuracy, like the AI models. Trader Neo's
// retrain check still uses localVote() directly.
export function consensusLocalVote(forecast: { today?: any; nextDay?: any } | null, state: LocalVotingState | null): Vote | null {
  if (!state?.eligible || !(state.judged > 0)) return null;
  const v = localVote(forecast);
  if (!v) return null;
  const weight = r2(Math.min(1.8, Math.max(0.25, accuracyWeight(state.judged, state.correct))));
  return { ...v, weight, detail: `${v.detail} · shadow accuracy ${((state.accuracy ?? 0) * 100).toFixed(1)}% over ${state.judged} calls` };
}

// Decision models (Jev) in shadow mode: each vote is counted only when the user switched its vote live; otherwise it
// weighs 0. The tally with Jev at its would-be (accuracy) weight and the tally without Jev are both kept, so the
// 30-day comparison can show whether Jev would have changed the outcome.
export function withDecisionVotes(base: Vote[], decision: (Vote & { live: boolean })[]) {
  const strip = ({ live: _live, ...v }: Vote & { live: boolean }): Vote => v;
  const counted = decision.map(v => ({ ...strip(v), weight: v.live ? v.weight : 0, detail: `${v.live ? '' : 'shadow — not counted · '}${v.detail ?? ''}` }));
  const withJev = tally([...base, ...decision.map(strip)]);
  const withoutJev = tally(base);
  return { votes: [...base, ...counted], withJev, withoutJev, changesOutcome: withJev.direction !== withoutJev.direction };
}

// The ticket to refine: among the models whose ticket trades in the consensus direction, the highest weight × confidence.
export function consensusParticipation(base: Vote[], successful: number, configured: number, minimum = 1) {
  const required = Math.max(1, Math.floor(minimum));
  const allowed = successful >= required;
  const reduced = successful < 2 || successful < configured;
  const modelWeight = base.filter(v => v.kind === 'MODEL').reduce((sum, v) => sum + v.weight, 0);
  const advisoryWeight = base.filter(v => v.kind !== 'MODEL').reduce((sum, v) => sum + v.weight, 0);
  // With one text model the deterministic inputs remain context, never a competing majority.
  const scale = successful < 2 ? 0 : advisoryWeight > 0 ? Math.min(1, modelWeight * 0.5 / advisoryWeight) : 0;
  return { successful, configured, required, allowed, reduced,
    reason: !allowed ? `Consensus held: ${successful} successful AI model(s), minimum ${required}`
      : successful < 2 ? 'Reduced consensus: one AI model; engine and local votes are advisory only'
      : reduced ? `Reduced consensus: ${successful}/${configured} AI models answered; deterministic weight limited` : 'Multi-model consensus; deterministic weight limited',
    votes: base.map(v => v.kind === 'MODEL' ? v : { ...v, weight: r2(v.weight * scale), detail: `${v.detail ?? ''} · ${scale === 0 ? 'advisory only' : 'weight limited to half the combined AI weight'}` }) };
}

export function pickTicket<T extends { providerId: string; ticket: Ticket; weight: number }>(answers: T[], direction: Direction): T | null {
  const fit = answers.filter(a => a.ticket.action !== 'NO_TRADE' && a.ticket.direction === direction);
  return fit.sort((a, b) => b.weight * (b.ticket.confidence || 0) - a.weight * (a.ticket.confidence || 0))[0] ?? null;
}
