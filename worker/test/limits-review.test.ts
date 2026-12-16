import { describe, expect, it } from 'vitest';
import { checkSuggestion, parseSuggestions } from '../src/ai/limits-review';

describe('AI limit suggestions', () => {
  it('allows a small change inside the range', () => {
    expect(checkSuggestion('exhaustion_cutoff_pct', 75, 80)).toBeNull();
  });

  it('refuses a change larger than 20% of the current value', () => {
    expect(checkSuggestion('exhaustion_cutoff_pct', 50, 80)).toMatch(/larger than 20%/);
  });

  it('refuses values outside the Limits Panel range', () => {
    expect(checkSuggestion('exhaustion_cutoff_pct', 5, 6)).toMatch(/outside/);
    expect(checkSuggestion('max_lots', 60, 50)).toMatch(/outside/);
  });

  it('refuses fields the AI may not touch (capital, square-off, trade counts, gap weights)', () => {
    expect(checkSuggestion('capital_inr', 500000, 400000)).toMatch(/not a field/);
    expect(checkSuggestion('square_off_time_ist', 15, 15)).toMatch(/not a field/);
    expect(checkSuggestion('max_open_positions', 2, 3)).toMatch(/not a field/);
    expect(checkSuggestion('gap_weight_global', 30, 25)).toMatch(/not a field/);
  });

  it('refuses a no-op suggestion', () => {
    expect(checkSuggestion('max_lots', 5, 5)).toBe('no change');
  });

  it('keeps only valid suggestions from a model reply, even inside prose or fences', () => {
    const current = { exhaustion_cutoff_pct: 80, max_lots: 5, capital_inr: 400000 };
    const reply = 'Here is my review:\n```json\n' + JSON.stringify({ suggestions: [
      { field: 'exhaustion_cutoff_pct', value: 75, reason: 'three stretched runs blocked' },
      { field: 'capital_inr', value: 1, reason: 'not allowed' },
      { field: 'max_lots', value: 9, reason: 'too big a jump' },
      { field: 'max_lots', value: 4, reason: 'two losses in a row' },
    ] }) + '\n```';
    const out = parseSuggestions(reply, current);
    expect(out).toEqual([
      { field: 'exhaustion_cutoff_pct', value: 75, reason: 'three stretched runs blocked' },
      { field: 'max_lots', value: 4, reason: 'two losses in a row' },
    ]);
  });

  it('returns nothing for a reply that is not JSON', () => {
    expect(parseSuggestions('no changes needed', { max_lots: 5 })).toEqual([]);
  });
});
