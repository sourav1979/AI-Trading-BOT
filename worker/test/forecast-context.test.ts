import { describe, expect, it } from 'vitest';
import { advisoryForecast } from '../src/lib/forecast';
import type { Env } from '../src/env';

describe('local forecast prompt context', () => {
  it('keeps complete session/next-day forecasts without duplicating them in longer horizons', async () => {
    const today = { reliable: true, outlook: 'BEARISH', probabilities: { bearish: 0.7 }, expected_range: [22400, 22600] };
    const next = { reliable: false, outlook: 'BULLISH' };
    const longer = { reliable: true, outlook: 'SIDEWAYS' };
    const row = { valid_until: new Date(Date.now() + 60_000).toISOString(), horizons_json: JSON.stringify({ 0: today, 1: next, 2: longer }), models_json: '{}', volatility_json: '{}', data_json: '{}' };
    const env = { DB: { prepare: () => ({ first: async () => row }) } } as unknown as Env;
    const forecast = await advisoryForecast(env);
    expect(forecast?.today).toEqual(today);
    expect(forecast?.nextDay).toEqual(next);
    expect(forecast?.horizons).toEqual({ 2: longer });
  });
});
