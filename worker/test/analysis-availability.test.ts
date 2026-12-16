import { describe, expect, it } from 'vitest';
import { latestPredictionOutage } from '../../web/src/analysisState';
import { analysisIntervalMinutes } from '../src/lib/market';

describe('analysis availability recovery', () => {
  const outage = { status: 'AI_UNAVAILABLE', prediction_json: '{}' };
  it('does not keep showing an old outage after a newer prediction', () => {
    expect(latestPredictionOutage([{ status: 'TICKET', prediction_json: null }, outage])).toBeUndefined();
    expect(latestPredictionOutage([{ status: 'NO_TRADE', prediction_json: null }, outage])).toBeUndefined();
  });
  it('keeps the latest outage visible while a retry is running or gap-blocked', () => {
    expect(latestPredictionOutage([{ status: 'RUNNING', prediction_json: null }, outage])).toBe(outage);
    expect(latestPredictionOutage([{ status: 'BLOCKED', prediction_json: null }, outage])).toBe(outage);
    expect(latestPredictionOutage([])).toBeUndefined();
  });
  it('retries failed cycles sooner without speeding up successful cycles', () => {
    expect(analysisIntervalMinutes('AI_UNAVAILABLE', 30)).toBe(5);
    expect(analysisIntervalMinutes('ERROR', 15)).toBe(5);
    expect(analysisIntervalMinutes('AI_UNAVAILABLE', 3)).toBe(3);
    expect(analysisIntervalMinutes('TICKET', 30)).toBe(30);
    expect(analysisIntervalMinutes('NO_TRADE', 30)).toBe(30);
  });
});
