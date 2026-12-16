import { describe, expect, it } from 'vitest';
import { accuracyImproved, COMPONENTS, lotCapApplies, PRIORITY, rateImproved, unimprovedComponents } from '../src/ai/improvement';

describe('trade priority', () => {
  it('checks trade suggestions and trade execution first', () => {
    expect(COMPONENTS.slice(0, 2)).toEqual([...PRIORITY]);
  });

  it('needs enough samples on both sides for a trade rate', () => {
    expect(rateImproved({ n: 2, ok: 2 }, { n: 5, ok: 2 }, 2, 5)).toBe(true);
    expect(rateImproved({ n: 1, ok: 1 }, { n: 5, ok: 2 }, 2, 5)).toBe(false);
    expect(rateImproved({ n: 2, ok: 1 }, { n: 4, ok: 1 }, 2, 5)).toBe(false);
  });
});

describe('daily improvement check', () => {
  it('lists every component with neither a logged change nor a measured gain', () => {
    const missing = unimprovedComponents(new Set(['security']), new Set(['ai_models']));
    expect(missing).not.toContain('security');
    expect(missing).not.toContain('ai_models');
    expect(missing).toContain('ai_agents');
    expect(missing.length).toBe(COMPONENTS.length - 2);
  });

  it('counts no component as improved when nothing was logged or measured', () => {
    expect(unimprovedComponents(new Set(), new Set())).toEqual([...COMPONENTS]);
  });

  it('measures AI accuracy against the prior 7 days only with enough judged votes', () => {
    expect(accuracyImproved({ judged: 4, correct: 3 }, { judged: 20, correct: 10 })).toBe(true);   // 75% > 50%
    expect(accuracyImproved({ judged: 4, correct: 2 }, { judged: 20, correct: 10 })).toBe(false);  // 50% not > 50%
    expect(accuracyImproved({ judged: 2, correct: 2 }, { judged: 20, correct: 10 })).toBe(false);  // too few today
    expect(accuracyImproved({ judged: 4, correct: 4 }, { judged: 3, correct: 1 })).toBe(false);    // too little history
  });
});

describe('improvement lot cap (user decision 2026-11-14: trade components only)', () => {
  it('applies when trade_suggestions or trade_execution was not improved', () => {
    expect(lotCapApplies(['trade_suggestions', 'security'])).toBe(true);
    expect(lotCapApplies(['trade_execution'])).toBe(true);
  });
  it('does not apply for non-trade components alone', () => {
    expect(lotCapApplies(['security', 'pipeline', 'db', 'data_fetching', 'news_fetching', 'live_analysis', 'local_models', 'ai_models', 'ai_agents'])).toBe(false);
    expect(lotCapApplies([])).toBe(false);
  });
});
