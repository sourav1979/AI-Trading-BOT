// AI orchestration plan, steps 3 and 5: the daily report's recalled context (read-only RAG) and the local retrain trigger.
import { describe, expect, it, vi } from 'vitest';
import { retrainDecision, MIN_GAP_DAYS } from '../src/jobs/local-retrain';

const DAY = 86_400_000;
const base = { istWeekday: 3, lastRequestAt: null, pending: false, now: Date.parse('2026-11-04T10:00:00Z'), accuracy: [] };

describe('local retrain rules (step 5)', () => {
  it('does nothing on an ordinary day with healthy accuracy', () => {
    expect(retrainDecision({ ...base, accuracy: [{ model: 'xgboost', horizon: 1, accuracy: 0.62, n: 80 }] })).toEqual({ request: false, reason: null });
  });

  it('requests a weekly retrain on Sunday', () => {
    const d = retrainDecision({ ...base, istWeekday: 0 });
    expect(d.request).toBe(true);
    expect(d.reason).toContain('weekly scheduled retrain');
  });

  it('requests a retrain when a model is below 50% over 30 days with enough calls', () => {
    const d = retrainDecision({ ...base, accuracy: [{ model: 'lightgbm', horizon: 1, accuracy: 0.47, n: 60 }] });
    expect(d.request).toBe(true);
    expect(d.reason).toContain('lightgbm');
    expect(d.reason).toContain('47.0%');
  });

  it('ignores a weak accuracy with too few judged calls', () => {
    expect(retrainDecision({ ...base, accuracy: [{ model: 'egarch', horizon: 1, accuracy: 0.2, n: 10 }] }).request).toBe(false);
  });

  it('never stacks requests: none while one is pending, and none within the six-day gap', () => {
    const weak = [{ model: 'hmm', horizon: 1, accuracy: 0.3, n: 90 }];
    expect(retrainDecision({ ...base, pending: true, accuracy: weak }).request).toBe(false);
    const recent = new Date(base.now - (MIN_GAP_DAYS - 1) * DAY).toISOString();
    expect(retrainDecision({ ...base, lastRequestAt: recent, istWeekday: 0, accuracy: weak }).request).toBe(false);
    const old = new Date(base.now - (MIN_GAP_DAYS + 1) * DAY).toISOString();
    expect(retrainDecision({ ...base, lastRequestAt: old, accuracy: weak }).request).toBe(true);
  });
});

vi.mock('../src/ai/rag', () => ({ retrieve: vi.fn() }));
import { retrieve } from '../src/ai/rag';
import { recalledContextLines } from '../src/agents/daily-report';

describe('report recall (step 3)', () => {
  it('adds the recalled memories, one line each, with the date and a short text', async () => {
    vi.mocked(retrieve).mockResolvedValueOnce([
      { kind: 'CLOSED_TRADE', date: '2026-10-30', text: 'BULL_PUT_SPREAD lost   on a gap down', score: 0.9 },
      { kind: 'REFLECTION', date: null, text: 'Lesson: wait for the open range.', score: 0.8 },
    ]);
    const lines = await recalledContextLines({}, '2026-11-02');
    expect(lines[0]).toBe('Recalled from memory (similar past days and lessons):');
    expect(lines[1]).toBe('• 2026-10-30: BULL_PUT_SPREAD lost on a gap down');
    expect(lines[2]).toBe('• REFLECTION: Lesson: wait for the open range.');
  });

  it('returns nothing when there are no memories', async () => {
    vi.mocked(retrieve).mockResolvedValueOnce([]);
    expect(await recalledContextLines({}, '2026-11-02')).toEqual([]);
  });

  it('drops the section, without failing the report, when retrieval fails', async () => {
    vi.mocked(retrieve).mockRejectedValueOnce(new Error('vectorize unavailable'));
    expect(await recalledContextLines({}, '2026-11-02')).toEqual([]);
  });
});
