import { describe, expect, it } from 'vitest';
import { accuracyWeight, localVote, pickTicket, tally, type Vote } from '../src/ai/consensus';
import { shouldRequestNeutralTicket, type Ticket } from '../src/ai/pipeline';

const v = (direction: Vote['direction'], weight = 1, kind: Vote['kind'] = 'MODEL'): Vote => ({ voter: `${kind}-${direction}-${weight}`, name: 'x', kind, direction, weight });
const ticket = (direction: Ticket['direction'], action: Ticket['action'], confidence: number): Ticket =>
  ({ direction, action, confidence, expiry: '2026-10-13', legs: [], entry: 100, stop_loss: 60, target: 160, lots: 1, rationale: '' });

describe('consensus', () => {
  it('needs more than half of the total weight', () => {
    expect(tally([v('BULLISH'), v('BULLISH'), v('BEARISH')]).direction).toBe('BULLISH');
    expect(tally([v('BULLISH'), v('BEARISH')]).direction).toBeNull();                 // 50% is not a majority
    expect(tally([v('BULLISH'), v('BEARISH'), v('NEUTRAL')]).direction).toBeNull();  // plurality without majority
    expect(tally([]).direction).toBeNull();
  });

  it('weights votes by accuracy', () => {
    const t = tally([v('BEARISH', 1.4), v('BULLISH', 0.6), v('BULLISH', 0.6)]);
    expect(t.direction).toBe('BEARISH');
    expect(t.totals).toEqual({ BULLISH: 1.2, BEARISH: 1.4, NEUTRAL: 0 });
    expect(t.sharePct).toBeCloseTo(53.85, 1);
  });

  it('accuracy weight runs from 0.5 to 1.5 and starts at 1', () => {
    expect(accuracyWeight(0, 0)).toBe(1);
    expect(accuracyWeight(18, 18)).toBe(1.45);
    expect(accuracyWeight(18, 0)).toBe(0.55);
  });

  it('local models vote only with a reliable outlook, today first', () => {
    expect(localVote(null)).toBeNull();
    expect(localVote({ today: { reliable: false, outlook: 'NO_RELIABLE_PREDICTION' }, nextDay: { reliable: false, outlook: 'NO_RELIABLE_PREDICTION' } })).toBeNull();
    expect(localVote({ today: { reliable: true, outlook: 'SIDEWAYS', probabilities: {} } })?.direction).toBe('NEUTRAL');
    expect(localVote({ today: { reliable: false }, nextDay: { reliable: true, outlook: 'BEARISH', probabilities: {} } })?.direction).toBe('BEARISH');
  });

  it('picks the trade in the consensus direction with the best weight × confidence', () => {
    const answers = [
      { providerId: 'a', weight: 1.0, ticket: ticket('BULLISH', 'BUY_CE', 70) },
      { providerId: 'b', weight: 1.3, ticket: ticket('BULLISH', 'BULL_PUT_SPREAD', 60) },   // 78 > 70
      { providerId: 'c', weight: 1.5, ticket: ticket('BULLISH', 'NO_TRADE', 90) },
      { providerId: 'd', weight: 1.5, ticket: ticket('BEARISH', 'BUY_PE', 95) },
    ];
    expect(pickTicket(answers, 'BULLISH')?.providerId).toBe('b');
    expect(pickTicket(answers, 'NEUTRAL')).toBeNull();
  });

  it('asks for a neutral setup only when a live, ready neutral majority lacks a ticket', () => {
    const snap = { live: true, intradayEntryOpen: true, blocks: [] } as any;
    expect(shouldRequestNeutralTicket('NEUTRAL', false, true, true, snap)).toBe(true);
    expect(shouldRequestNeutralTicket('NEUTRAL', false, false, true, snap)).toBe(true);
    expect(shouldRequestNeutralTicket('NEUTRAL', true, true, true, snap)).toBe(false);
    expect(shouldRequestNeutralTicket(null, false, true, true, snap)).toBe(false);
    expect(shouldRequestNeutralTicket('NEUTRAL', false, true, true, { ...snap, live: false })).toBe(false);
    expect(shouldRequestNeutralTicket('NEUTRAL', false, true, true, { ...snap, intradayEntryOpen: false })).toBe(false);
    expect(shouldRequestNeutralTicket('NEUTRAL', false, true, true, { ...snap, blocks: ['stale chain'] })).toBe(false);
    expect(shouldRequestNeutralTicket('NEUTRAL', false, true, false, snap)).toBe(false);
  });
});
