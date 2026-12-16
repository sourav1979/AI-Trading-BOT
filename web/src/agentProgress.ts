export interface AgentPoint { date: string; agent: string; trust_score: number; rewards: number; punishments: number; generation: number }
export interface TrustEvent { agent: string; trust_before: number; trust_after: number; at: string }
export interface TrustPoint { time: number; score: number }
export type TrendStatus = 'IMPROVING' | 'DECLINING' | 'STEADY' | 'NO_HISTORY';
export interface AgentTrend { agent: string; latest: number; change: number | null; upgrades: number; warnings: number; kills: number; status: TrendStatus }

// Daily snapshots are written at 16:45 IST; lifecycle events carry their own timestamp.
const snapshotTime = (date: string) => Date.parse(`${date}T16:45:00+05:30`) / 1000;

// One timeline per selection, in UNIX seconds, sorted, with one value per moment (the last one wins).
// A single agent shows its own values. "ALL" shows the average trust of every agent, and only at moments
// where every agent has a known value, so the average never reads as a partial group.
export function trustSeries(history: AgentPoint[], events: TrustEvent[], agent: string): TrustPoint[] {
  const roster = new Set([...history.map(p => p.agent), ...events.map(e => e.agent)]);
  const timeline = [
    ...history.map(p => ({ time: snapshotTime(p.date), agent: p.agent, score: p.trust_score })),
    ...events.map(e => ({ time: Date.parse(e.at) / 1000, agent: e.agent, score: e.trust_after })),
  ].filter(p => Number.isFinite(p.time)).sort((a, b) => a.time - b.time);

  // An agent's first recorded change says what its trust was before it, so that value is known from the start.
  const latest = new Map<string, number>();
  for (const e of [...events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) if (!latest.has(e.agent)) latest.set(e.agent, e.trust_before);

  const out = new Map<number, number>();
  for (const p of timeline) {
    latest.set(p.agent, p.score);
    if (agent !== 'ALL') {
      if (p.agent === agent) out.set(p.time, p.score);
      continue;
    }
    if (latest.size < roster.size) continue;
    const values = [...latest.values()];
    out.set(p.time, values.reduce((a, b) => a + b, 0) / values.length);
  }
  return [...out].sort(([a], [b]) => a - b).map(([time, score]) => ({ time, score }));
}
