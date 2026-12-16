import { describe, expect, it } from 'vitest';
import { neutralCandidates } from '../src/engine/neutral';
import { learningCapState } from '../src/trading/rewards';
import { consensusParticipation, tally, type Vote } from '../src/ai/consensus';
import { validateTicket, type Ticket } from '../src/ai/pipeline';
import { sizeLots } from '../src/trading/sizing';
import type { Limits, Snapshot } from '../src/engine/signals';

const snapshot = (): Snapshot => ({
  live: true, direction: 'NEUTRAL', spot: 24500, sessionDate: '2026-11-17', istTime: '12:30',
  strikeStep: 50, lotSize: 65, dayHigh: 24600, dayLow: 24400, intradayEntryOpen: true,
  blocks: [], debitBlocks: [], score: { baseline: 0 },
  options: { atmStrike: 24500, expiry: '2026-11-17', atmIvPct: 14, quotes: {
    CE24500: 90, PE24500: 90, CE24600: 55, PE24400: 55,
    CE24700: 15, PE24300: 15, CE24800: 4, PE24200: 4,
  } }, risk: { expectedMove: { blended: 150 } },
} as unknown as Snapshot);

describe('neutral scanner through risk validation and paper sizing', () => {
  it('constructs all four income strategies from actual quotes and validates them', () => {
    const s = snapshot();
    const candidates = neutralCandidates(s);
    expect(candidates.map(c => c.action)).toEqual(['IRON_CONDOR', 'IRON_FLY', 'SHORT_STRANGLE', 'SHORT_STRADDLE']);
    for (const c of candidates) {
      expect(c.eligible, c.reason).toBe(true);
      const ticket: Ticket = { action: c.action, direction: 'NEUTRAL', expiry: s.options.expiry!, legs: c.legs,
        entry: c.netPremium!, stop_loss: c.stopLoss!, target: c.target!, lots: 10, confidence: 80, rationale: 'quoted range-bound setup', trade_type: 'INTRADAY' };
      const checks = validateTicket(ticket, s, { cap: 26, ready: true, limits: { square_off_time_ist: '15:15' } as Limits,
        draft: null, refined: false, tier: 0, dailyLossLeft: 100000, consensusDirection: 'NEUTRAL' });
      expect(checks.filter(c => !c.ok), c.action).toEqual([]);
      const sized = sizeLots({ requested: 10, confidence: 80, multiplier: 1, cap: { cap: 26, reasons: [] }, lotSize: 65,
        riskPerUnit: ticket.entry - ticket.stop_loss, legPremiums: c.legs.map(l => l.ltp!), dailyLossLeft: 100000,
        marginPerLot: 5000, availableMargin: null, capital: 2000000, openMargin: 0 });
      expect(sized.ok).toBe(true);
      expect(sized.lots).toBe(10);
      expect(validateTicket({ ...ticket, lots: 27 }, s, { cap: 26, ready: true, limits: { square_off_time_ist: '15:15' } as Limits,
        draft: null, refined: false, tier: 0, dailyLossLeft: 100000 }).some(c => !c.ok)).toBe(true);
    }
  });
  it('reports unavailable quotes without constructing fabricated fills', () => {
    const s = snapshot();
    s.options.quotes.CE24800 = null;
    expect(neutralCandidates(s).find(c => c.action === 'IRON_CONDOR')).toMatchObject({ eligible: false, legs: [], netPremium: null });
    s.spot = null;
    expect(neutralCandidates(s).every(c => !c.eligible)).toBe(true);
  });
});

describe('learning cap policy', () => {
  const at = '2026-11-17T11:15:00.000Z';
  it('requires opt-in and expires after 36 hours even if EOD stops running', () => {
    expect(learningCapState(false, 'true', at, Date.parse(at)).active).toBe(false);
    expect(learningCapState(true, 'true', at, Date.parse(at)).active).toBe(true);
    expect(learningCapState(true, 'true', at, Date.parse(at) + 36 * 3600_000).active).toBe(false);
    expect(learningCapState(true, 'false', at, Date.parse(at)).active).toBe(false);
    expect(learningCapState(true, 'true', 'invalid').active).toBe(false);
  });
});

describe('consensus participation', () => {
  const votes: Vote[] = [
    { voter: 'ai', name: 'AI', kind: 'MODEL', direction: 'NEUTRAL', weight: 0.52 },
    { voter: 'engine', name: 'Engine', kind: 'ENGINE', direction: 'BULLISH', weight: 1 },
  ];
  it('keeps engine advisory in explicitly permitted single-model mode', () => {
    const result = consensusParticipation(votes, 1, 3, 1);
    expect(result).toMatchObject({ allowed: true, reduced: true });
    expect(tally(result.votes).direction).toBe('NEUTRAL');
  });
  it('holds when configured minimum participation is missing', () => {
    expect(consensusParticipation(votes, 1, 3, 2).allowed).toBe(false);
  });
  it('never lets the engine alone outweigh multiple agreeing AI votes', () => {
    const result = consensusParticipation([...votes, { ...votes[0], voter: 'ai2', weight: 0.25 }], 2, 2, 2);
    expect(tally(result.votes).direction).toBe('NEUTRAL');
  });
});
