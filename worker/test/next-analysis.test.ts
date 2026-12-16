import { describe, expect, it } from 'vitest';
import { nextAnalysisTime } from '../src/lib/market';

const ist = (s: string) => new Date(`${s}+05:30`);
const all = () => true;
const at = (d: Date | null) => d?.toISOString() ?? null;

describe('next scheduled AI analysis', () => {
  it('is the first 5-minute tick after the interval since the last run (30 s slack)', () => {
    // Tue 13 Oct 2026; last run 12:10:58 IST, 15-min interval → due from 12:25:28 → 12:30 tick
    expect(at(nextAnalysisTime(ist('2026-10-13T12:20:00'), ist('2026-10-13T12:10:58').toISOString(), 15, all))).toBe(ist('2026-10-13T12:30:00').toISOString());
    // last run exactly on a tick → the tick one interval later
    expect(at(nextAnalysisTime(ist('2026-10-13T12:01:00'), ist('2026-10-13T12:00:10').toISOString(), 15, all))).toBe(ist('2026-10-13T12:15:00').toISOString());
  });
  it('is the next tick when no run has happened today', () => {
    expect(at(nextAnalysisTime(ist('2026-10-13T11:02:10'), ist('2026-10-12T15:30:00').toISOString(), 15, all))).toBe(ist('2026-10-13T11:05:00').toISOString());
    expect(at(nextAnalysisTime(ist('2026-10-13T08:00:00'), null, 15, all))).toBe(ist('2026-10-13T09:15:00').toISOString());
  });
  it('stops at 14:00: a run due after 14:00 waits for the next trading day', () => {
    // Tue 13 Oct; last run finished 13:35 IST, 30-min interval → due 14:05 → past the 14:00 stop → Wed 14 Oct 09:15
    expect(at(nextAnalysisTime(ist('2026-10-13T13:55:00'), ist('2026-10-13T13:35:00').toISOString(), 30, all))).toBe(ist('2026-10-14T09:15:00').toISOString());
    // due at 13:50 → still inside the window
    expect(at(nextAnalysisTime(ist('2026-10-13T13:20:00'), ist('2026-10-13T13:19:00').toISOString(), 30, all))).toBe(ist('2026-10-13T13:50:00').toISOString());
  });
  it('is not scheduled while a trade limit is reached', () => {
    const held = { held: true, lastTradeClosedAt: null };
    expect(nextAnalysisTime(ist('2026-10-13T10:00:00'), ist('2026-10-13T09:40:00').toISOString(), 30, all, held)).toBeNull();
    expect(nextAnalysisTime(ist('2026-10-13T08:00:00'), null, 30, all, held)).toBeNull();
  });
  it('runs straight after a trade closes, without waiting out the interval', () => {
    // last run finished 09:40; a trade closed 09:50 (after it) → the next tick at once (09:55), not 10:10
    const closed = { held: false, lastTradeClosedAt: ist('2026-10-13T09:50:00').toISOString() };
    expect(at(nextAnalysisTime(ist('2026-10-13T09:52:00'), ist('2026-10-13T09:40:00').toISOString(), 30, all, closed))).toBe(ist('2026-10-13T09:55:00').toISOString());
    // a trade that closed before the last run does not shorten the gap
    const older = { held: false, lastTradeClosedAt: ist('2026-10-13T09:20:00').toISOString() };
    expect(at(nextAnalysisTime(ist('2026-10-13T09:55:00'), ist('2026-10-13T09:40:00').toISOString(), 30, all, older))).toBe(ist('2026-10-13T10:10:00').toISOString());
  });
  it('skips weekends and holidays when a trade has closed', () => {
    // Fri 16 Oct 15:00 with Mon 19 a holiday → Tue 20 Oct 09:15
    expect(at(nextAnalysisTime(ist('2026-10-16T15:00:00'), null, 30, d => d !== '2026-10-19'))).toBe(ist('2026-10-20T09:15:00').toISOString());
  });
  it('moves to 09:15 on the next trading day after the window, skipping weekends and holidays', () => {
    expect(at(nextAnalysisTime(ist('2026-10-13T15:25:00'), ist('2026-10-13T15:20:00').toISOString(), 15, all))).toBe(ist('2026-10-14T09:15:00').toISOString());
    // Fri 16 Oct after close → Mon 19 Oct; with Mon a holiday → Tue 20 Oct
    expect(at(nextAnalysisTime(ist('2026-10-16T16:00:00'), null, 15, all))).toBe(ist('2026-10-19T09:15:00').toISOString());
    expect(at(nextAnalysisTime(ist('2026-10-16T16:00:00'), null, 15, d => d !== '2026-10-19'))).toBe(ist('2026-10-20T09:15:00').toISOString());
  });
});
