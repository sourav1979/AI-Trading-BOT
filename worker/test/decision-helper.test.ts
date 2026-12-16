// Decision helper (Jev) in shadow mode and the "AI unavailable" fallback (user decisions 2026-10-13).
import { describe, expect, it } from 'vitest';
import { tally, withDecisionVotes, type Vote } from '../src/ai/consensus';
import { decisionStandAside, DIRECTION_QUESTIONS, VETO_THRESHOLD, wouldVeto } from '../src/ai/decisions';
import { aiUnavailablePrediction, voteBand } from '../src/ai/pipeline';
import type { DecisionResponse } from '../src/providers/ai';
import type { Snapshot } from '../src/engine/signals';

const v = (direction: Vote['direction'], weight = 1, kind: Vote['kind'] = 'MODEL'): Vote => ({ voter: `${kind}-${direction}-${weight}`, name: 'x', kind, direction, weight });
const jev = (direction: Vote['direction'], live: boolean, weight = 1.4) => ({ ...v(direction, weight, 'DECISION'), voter: 'jev', live });

describe('Jev direction vote in shadow mode', () => {
  it('weighs 0 until its vote is live, so it never changes the outcome', () => {
    const base = [v('BULLISH'), v('BEARISH')];   // no majority without Jev
    const r = withDecisionVotes(base, [jev('BULLISH', false)]);
    expect(tally(r.votes).direction).toBeNull();
    expect(r.votes.find(x => x.voter === 'jev')).toMatchObject({ weight: 0, kind: 'DECISION' });
    expect(r.votes.find(x => x.voter === 'jev')!.detail).toMatch(/^shadow/);
    // ...but the shadow tally shows it would have tipped the result.
    expect(r.withJev.direction).toBe('BULLISH');
    expect(r.withoutJev.direction).toBeNull();
    expect(r.changesOutcome).toBe(true);
  });

  it('counts at its accuracy weight once the user turned the vote live', () => {
    const r = withDecisionVotes([v('BULLISH'), v('BEARISH')], [jev('BEARISH', true)]);
    expect(tally(r.votes).direction).toBe('BEARISH');
    expect(r.votes.find(x => x.voter === 'jev')!.weight).toBe(1.4);
  });

  it('records no change when Jev agrees or is absent', () => {
    expect(withDecisionVotes([v('BULLISH'), v('BULLISH')], [jev('BULLISH', false)]).changesOutcome).toBe(false);
    expect(withDecisionVotes([v('BULLISH')], []).changesOutcome).toBe(false);
  });
});

describe('stand-aside and shadow gatekeeper', () => {
  const res = (choice: string): DecisionResponse => ({ answers: { stand_aside: { type: 'choice', choice } }, model: 'm', inputTokens: 1, outputTokens: 1, costUsd: null });

  it('asks stand-aside in the same call as the direction', () => {
    const q = DIRECTION_QUESTIONS.stand_aside;
    expect(q.type === 'choice' && Object.keys(q.criteria)).toEqual(['TRADE', 'WAIT', 'NO_TRADE_TODAY']);
    expect(Object.keys(DIRECTION_QUESTIONS)).toEqual(['direction', 'stand_aside']);
  });

  it('reads only the known stand-aside answers', () => {
    expect(decisionStandAside(res('WAIT'))).toBe('WAIT');
    expect(decisionStandAside(res('NO_TRADE_TODAY'))).toBe('NO_TRADE_TODAY');
    expect(decisionStandAside(res('maybe'))).toBeNull();
  });

  it('marks a take-trade score below 0.4 as "would veto" (record only)', () => {
    expect(VETO_THRESHOLD).toBe(0.4);
    expect(wouldVeto(0.39)).toBe(true);
    expect(wouldVeto(0.4)).toBe(false);
    expect(wouldVeto(null)).toBe(false);
    expect(wouldVeto(undefined)).toBe(false);
  });
});

describe('AI unavailable fallback', () => {
  const snap = {
    at: '2026-10-13T05:00:00Z', spot: 25000, direction: 'BEARISH', score: { baseline: -32 }, blocks: [], istTime: '11:00',
    risk: { expectedMove: { blended: 200 } },
  } as unknown as Snapshot;
  const forecast = {
    createdAt: '2026-10-13T04:45:00Z', validUntil: '2026-10-13T05:15:00Z', regime: 'SIDEWAYS',
    today: { outlook: 'NO_RELIABLE_PREDICTION', reliable: false, model_probabilities: { xgboost: { bullish: 0.5 } }, reason: 'no directional model beat the naive baseline', expected_range: { range68: [24900, 25100] } },
    nextDay: { outlook: 'BULLISH', reliable: true, probabilities: { bearish: 0.3, sideways: 0.3, bullish: 0.4 }, expected_range: { range68: [24800, 25200] } },
  };

  it('is a prediction only: engine direction, ranges and validated probabilities — never a ticket', () => {
    const p = aiUnavailablePrediction(snap, forecast, true, ['Gemini: quota exhausted']);
    expect(p.status).toBe('AI_UNAVAILABLE');
    expect(p).not.toHaveProperty('ticket');
    expect(p.engine).toEqual({ direction: 'BEARISH', baselineScore: -32, blocks: [] });
    expect(p.statistical!.today).toMatchObject({ reliable: false, probabilities: null, expectedRange: { range68: [24900, 25100] } });   // unvalidated probabilities are not shown
    expect(p.statistical!.nextDay!.probabilities).toEqual({ bearish: 0.3, sideways: 0.3, bullish: 0.4 });
    expect(p.aiErrors).toEqual(['Gemini: quota exhausted']);
    expect(p.warnings).toEqual([]);
  });

  it('says there is no reliable prediction when the required inputs are stale', () => {
    const p = aiUnavailablePrediction(snap, null, false, ['No tested AI model is enabled for analysis (Settings → AI).']);
    expect(p.status).toBe('NO_RELIABLE_PREDICTION');
    expect(p.engine).toBeNull();
    expect(p.statistical).toBeNull();
    expect(p.warnings).toHaveLength(2);
  });

  it('warns when no statistical direction model is validated', () => {
    const p = aiUnavailablePrediction(snap, { ...forecast, nextDay: { ...forecast.today } }, true, []);
    expect(p.warnings).toEqual(['no statistical direction model beat its baseline in walk-forward tests']);
  });
});

describe('shadow scoring band', () => {
  it('is 0.25 × the expected move for the rest of the session', () => {
    // 11:00 IST → 270 of 375 session minutes left: 200 × √(270/375) ≈ 169.71 → band ≈ 42.43
    const s = { istTime: '11:00', risk: { expectedMove: { blended: 200 } } } as unknown as Snapshot;
    expect(voteBand(s)).toBeCloseTo(42.43, 1);
    expect(voteBand({ istTime: '11:00', risk: null } as unknown as Snapshot)).toBeNull();
  });
});
