import { describe, expect, it } from 'vitest';
import { agentTrends } from '../src/lib/agent-trends';

const now = Date.parse('2026-10-31T12:00:00+05:30');
const day = (d: number) => `2026-10-${String(d).padStart(2, '0')}`;

describe('agent trends (deterministic, no tokens)', () => {
  it('reports change over the last 7 days and the lifecycle events inside that window', () => {
    const history = [
      { date: day(20), agent: 'a', trust_score: 100 }, // before the window: the base
      { date: day(31), agent: 'a', trust_score: 108 },
      { date: day(31), agent: 'b', trust_score: 80 },
      { date: day(20), agent: 'c', trust_score: 100 },
    ];
    const events = [
      { agent: 'a', event: 'UPGRADED', trust_before: 100, trust_after: 108, at: '2026-10-29T10:30:00.000Z' },
      { agent: 'b', event: 'WARNED', trust_before: 80, trust_after: 80, at: '2026-10-19T10:30:00.000Z' }, // outside the window
    ];
    const byAgent = Object.fromEntries(agentTrends(history, events, now).map(t => [t.agent, t]));
    expect(byAgent.a).toMatchObject({ latest: 108, change: 8, upgrades: 1, warnings: 0, status: 'IMPROVING' });
    expect(byAgent.b).toMatchObject({ latest: 80, change: 0, warnings: 0, status: 'STEADY' });
    expect(byAgent.c).toMatchObject({ change: null, status: 'NO_HISTORY' }); // one value only: nothing to compare
  });

  it('marks a clear drop as DECLINING and small moves as STEADY', () => {
    const history = [
      { date: day(20), agent: 'x', trust_score: 100 },
      { date: day(31), agent: 'x', trust_score: 92 },
      { date: day(20), agent: 'y', trust_score: 100 },
      { date: day(31), agent: 'y', trust_score: 103 },
    ];
    const byAgent = Object.fromEntries(agentTrends(history, [], now).map(t => [t.agent, t]));
    expect(byAgent.x).toMatchObject({ change: -8, status: 'DECLINING' });
    expect(byAgent.y).toMatchObject({ change: 3, status: 'STEADY' });
  });

  it('counts kills and warnings inside the window and starts from the first event\'s trust_before', () => {
    const events = [
      { agent: 'z', event: 'WARNED', trust_before: 90, trust_after: 50, at: '2026-10-29T10:00:00.000Z' },
      { agent: 'z', event: 'KILLED', trust_before: 50, trust_after: 0, at: '2026-10-30T10:00:00.000Z' },
    ];
    expect(agentTrends([], events, now)[0]).toMatchObject({ agent: 'z', kills: 1, warnings: 1, latest: 0, change: -90, status: 'DECLINING' });
  });
});
