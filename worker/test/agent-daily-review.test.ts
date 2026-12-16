import { describe, expect, it } from 'vitest';
import { cleanDay, lowScoreStep } from '../src/agents/coordinator';

const ok = { ran: true, lastError: false, zeroCheckRuns: 0, missedCanaries: 0, flagged: 0 };

describe('daily agent review', () => {
  it('rewards only a clean, active day', () => {
    expect(cleanDay(ok)).toBe(true);
    expect(cleanDay({ ...ok, ran: false })).toBe(false);
    expect(cleanDay({ ...ok, lastError: true })).toBe(false);
    expect(cleanDay({ ...ok, zeroCheckRuns: 1 })).toBe(false);
    expect(cleanDay({ ...ok, missedCanaries: 1 })).toBe(false);
    expect(cleanDay({ ...ok, flagged: 1 })).toBe(false);
  });
  it('punishes an agent below 85 for more than 5 days, then restarts the clock', () => {
    const now = new Date('2026-10-20T11:00:00Z');
    expect(lowScoreStep(85, '2026-10-01T00:00:00Z', now)).toEqual({ punish: false, lowSince: null });
    expect(lowScoreStep(80, null, now)).toEqual({ punish: false, lowSince: now.toISOString() });
    expect(lowScoreStep(80, '2026-10-16T11:00:00Z', now)).toEqual({ punish: false, lowSince: '2026-10-16T11:00:00Z' });
    expect(lowScoreStep(80, '2026-10-15T10:00:00Z', now)).toEqual({ punish: true, lowSince: now.toISOString() });
  });
});

describe('idle agents', () => {
  it('punishes idle scheduled agents always, analysis-only agents only when analyses ran on a trading day', async () => {
    const { idlePunishable } = await import('../src/agents/coordinator');
    expect(idlePunishable(true, true, true, true)).toBe(false);
    expect(idlePunishable(false, true, false, false)).toBe(true);    // scheduled agent idle, even on a weekend
    expect(idlePunishable(false, false, false, false)).toBe(false);  // validator idle on a holiday/weekend
    expect(idlePunishable(false, false, true, false)).toBe(false);   // trading day but no analysis ran (stopped)
    expect(idlePunishable(false, false, true, true)).toBe(true);     // analyses ran but this agent did not
  });
});
