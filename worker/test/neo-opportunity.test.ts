import { describe, expect, it } from 'vitest';
import { neoOpportunity } from '../src/agents/trader-neo';
import type { Snapshot } from '../src/engine/signals';

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    live: true, spot: 22500, sessionDate: '2026-10-28', direction: 'BEARISH', blocks: [],
    recommendation: { action: 'BEAR_CALL_SPREAD' }, gap: { state: 'NORMAL' },
    options: { chainAt: new Date().toISOString(), ivPercentile: 79 }, ...overrides,
  } as Snapshot;
}

describe('Neo opportunity eligibility', () => {
  it('finds a fresh eligible setup without old AI votes or a reliable local model', () => {
    expect(neoOpportunity(snapshot(), null)).not.toBeNull();
  });
  it('rejects stale, absent, invalid and future chain timestamps', () => {
    for (const chainAt of [null, 'invalid', new Date(Date.now() - 240_000).toISOString(), new Date(Date.now() + 120_000).toISOString()]) {
      const snap = snapshot();
      snap.options.chainAt = chainAt;
      expect(neoOpportunity(snap, null)).toBeNull();
    }
  });
  it('never overrides hard blocks or offline data', () => {
    expect(neoOpportunity(snapshot({ live: false }), null)).toBeNull();
    expect(neoOpportunity(snapshot({ blocks: ['daily loss limit'] }), null)).toBeNull();
  });
  it('waits on reliable conflicting local evidence', () => {
    expect(neoOpportunity(snapshot(), 'BULLISH')).toBeNull();
    expect(neoOpportunity(snapshot(), 'BEARISH')).not.toBeNull();
  });
  it('deduplicates timestamp-only updates but detects material movement', () => {
    const first = neoOpportunity(snapshot(), null);
    const next = snapshot();
    next.options.chainAt = new Date(Date.now() - 10_000).toISOString();
    expect(neoOpportunity(next, null)).toBe(first);
    expect(neoOpportunity(snapshot({ spot: 22450 }), null)).not.toBe(first);
  });
  it('waits on no-trade but evaluates quoted neutral opportunities', () => {
    const snap = snapshot();
    snap.recommendation.action = 'NO_TRADE';
    expect(neoOpportunity(snap, null)).toBeNull();
    expect(neoOpportunity(snapshot({ direction: 'NEUTRAL', recommendation: { action: 'IRON_CONDOR' } as Snapshot['recommendation'] }), null)).not.toBeNull();
    expect(neoOpportunity(snapshot({ direction: 'NEUTRAL', intradayEntryOpen: false }), null)).toBeNull();
  });
});
