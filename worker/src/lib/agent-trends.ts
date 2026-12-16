// Deterministic trend per agent from the Learning Graph's own data: trust over the last 7 days and the lifecycle events
// in that window. No AI tokens (AI_TRADING_AGENTS.md §5). It describes the trend; it never changes trust.

export type TrendStatus = 'IMPROVING' | 'DECLINING' | 'STEADY' | 'NO_HISTORY';
export interface AgentTrend { agent: string; latest: number; change: number | null; upgrades: number; warnings: number; kills: number; status: TrendStatus }
export interface HistoryRow { date: string; agent: string; trust_score: number }
export interface EventRow { agent: string; event: string; trust_before: number; trust_after: number; at: string }

export const TREND_WINDOW_MS = 7 * 86_400_000;
export const TREND_MOVE = 5; // trust points over the window that count as a clear move

// Daily snapshots are written at 16:45 IST.
const snapshotMs = (date: string) => Date.parse(`${date}T16:45:00+05:30`);

export function agentTrends(history: HistoryRow[], events: EventRow[], nowMs: number): AgentTrend[] {
  const windowStart = nowMs - TREND_WINDOW_MS;
  const agents = [...new Set([...history.map(h => h.agent), ...events.map(e => e.agent)])].sort();
  return agents.map(agent => {
    const points = [
      ...history.filter(h => h.agent === agent).map(h => ({ t: snapshotMs(h.date), score: h.trust_score })),
      ...events.filter(e => e.agent === agent).map(e => ({ t: Date.parse(e.at), score: e.trust_after })),
    ].filter(p => Number.isFinite(p.t)).sort((a, b) => a.t - b.t);
    const latest = points.at(-1)?.score ?? 0;
    const inWindow = events.filter(e => e.agent === agent && Date.parse(e.at) >= windowStart).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    // Base for the change: the last value before the window; else the trust an event started from; else the first snapshot.
    const before = points.filter(p => p.t < windowStart).at(-1);
    const base = before ?? (inWindow[0] ? { score: inWindow[0].trust_before } : points.find(p => p.t >= windowStart));
    const change = points.length >= 2 && base ? Math.round((latest - base.score) * 10) / 10 : null;
    const count = (name: string) => inWindow.filter(e => e.event === name).length;
    const status: TrendStatus = change === null ? 'NO_HISTORY' : change >= TREND_MOVE ? 'IMPROVING' : change <= -TREND_MOVE ? 'DECLINING' : 'STEADY';
    return { agent, latest, change, upgrades: count('UPGRADED'), warnings: count('WARNED'), kills: count('KILLED'), status };
  });
}
