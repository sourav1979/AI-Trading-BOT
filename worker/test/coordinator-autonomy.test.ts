import { describe, expect, it, vi } from 'vitest';
import { actionAllowed, reviewDecision } from '../src/agents/autonomy';
import { reportDue } from '../src/agents/daily-report';
import { trustSeries } from '../../web/src/agentProgress';
import type { Env } from '../src/env';

describe('autonomous coordinator decisions', () => {
  it('rewards verified catches, penalises missed work, and avoids duplicate or speculative penalties', () => {
    expect(reviewDecision('praise', 'Caught a real problem')).toBe('REWARD');
    expect(reviewDecision('misbehaving', 'Missed its schedule')).toBe('PUNISH');
    expect(reviewDecision('misbehaving', 'Already punished −15 trust')).toBe('IGNORE');
    expect(reviewDecision('misbehaving', 'Missed a canary — trust −10')).toBe('IGNORE');
    expect(reviewDecision('misbehaving', '100% approved — possible rubber-stamping')).toBe('IGNORE');
  });
  it('blocks disruptive maintenance with live exposure and defers reboot outside maintenance hours', async () => {
    const env = (n: number) => ({ DB: { prepare: () => ({ first: async () => ({ n }) }) } }) as unknown as Env;
    expect(await actionAllowed(env(1), 'vps.reboot', new Date('2026-10-30T14:00:00Z'))).toBe(false);
    expect(await actionAllowed(env(0), 'vps.reboot', new Date('2026-10-30T05:00:00Z'))).toBe(false);
    expect(await actionAllowed(env(0), 'vps.reboot', new Date('2026-10-30T14:00:00Z'))).toBe(true);
    expect(await actionAllowed(env(1), 'vps.restart:atb-broker-gateway')).toBe(false);
  });
  it('starts the consolidated report at 16:45 IST, never in the morning', () => {
    expect(reportDue(Date.parse('2026-10-30T11:14:59Z'))).toBe(false);
    expect(reportDue(Date.parse('2026-10-30T11:15:00Z'))).toBe(true);
    expect(reportDue(Date.parse('2026-10-30T02:35:00Z'))).toBe(false);
  });
});

describe('measured agent improvement series', () => {
  const history = [
    { date: '2026-10-30', agent: 'a', trust_score: 100, rewards: 0, punishments: 0, generation: 1 },
    { date: '2026-10-30', agent: 'b', trust_score: 80, rewards: 0, punishments: 1, generation: 1 },
    { date: '2026-10-31', agent: 'a', trust_score: 105, rewards: 1, punishments: 0, generation: 2 },
  ];
  it('plots measured values on their real timestamps without filling nonexistent days', () => {
    const t1 = Date.parse('2026-10-30T16:45:00+05:30') / 1000;
    const t2 = Date.parse('2026-10-31T16:45:00+05:30') / 1000;
    const event = { agent: 'a', trust_before: 100, trust_after: 95, at: '2026-10-31T06:00:00.000Z' };
    const t3 = Date.parse(event.at) / 1000;
    // ALL: each moment averages every agent's latest known trust (a=100, b=80 on day one; a drops to 95 mid-day).
    expect(trustSeries(history, [event], 'ALL')).toEqual([{ time: t1, score: 90 }, { time: t3, score: 87.5 }, { time: t2, score: 92.5 }]);
    expect(trustSeries(history, [event], 'a')).toEqual([{ time: t1, score: 100 }, { time: t3, score: 95 }, { time: t2, score: 105 }]);
    expect(trustSeries(history, [event], 'b')).toEqual([{ time: t1, score: 80 }]);
    expect(trustSeries([], [], 'ALL')).toEqual([]);
  });
});
