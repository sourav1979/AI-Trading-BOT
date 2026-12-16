import { describe, expect, it } from 'vitest';
import { dailyRoi, DAILY_MIN_ROI, isBadDay, parseLesson, ROI_AGENTS } from '../src/trading/daily-roi';

describe('daily ROI rule', () => {
  it('uses net P&L over the margin the closed trades used', () => {
    // The first trade in the closed-trades table: ₹326 on ₹1,95,865 margin.
    const r = dailyRoi([{ pnl: 326, margin: 195865 }, { pnl: -1842, margin: 5135 }]);
    expect(r?.trades).toBe(2);
    expect(r?.roi).toBeCloseTo((326 - 1842) / (195865 + 5135), 10);
  });

  it('ignores trades without a P&L or a margin', () => {
    expect(dailyRoi([{ pnl: null, margin: 1000 }, { pnl: 50, margin: null }, { pnl: 50, margin: 0 }])).toBeNull();
    expect(dailyRoi([])).toBeNull();
    expect(dailyRoi([{ pnl: 50, margin: 1000 }, { pnl: null, margin: 1000 }])?.trades).toBe(1);
  });

  it('treats under 0.5% as bad and exactly 0.5% as not bad', () => {
    expect(DAILY_MIN_ROI).toBe(0.005);
    expect(isBadDay(0.0049)).toBe(true);
    expect(isBadDay(-0.02)).toBe(true);
    expect(isBadDay(0.005)).toBe(false);
    expect(isBadDay(0.012)).toBe(false);
  });

  it('punishes the trade agents that touch prediction and execution', () => {
    expect(ROI_AGENTS).toEqual(['prediction_validator', 'prediction_refiner', 'execution_guardian']);
  });
});

describe('agent lesson parsing', () => {
  it('reads a plain JSON reply', () => {
    expect(parseLesson('{"lesson": "Chased entries after the open", "change": "Wait for the first 15-minute close"}'))
      .toEqual({ lesson: 'Chased entries after the open', change: 'Wait for the first 15-minute close' });
  });

  it('reads JSON inside a fenced block', () => {
    expect(parseLesson('Here you go:\n```json\n{"lesson": "Stops too tight", "change": ""}\n```')?.lesson).toBe('Stops too tight');
  });

  it('rejects replies without a lesson', () => {
    expect(parseLesson('{"change": "something"}')).toBeNull();
    expect(parseLesson('not json at all')).toBeNull();
  });

  it('caps long text', () => {
    expect(parseLesson(JSON.stringify({ lesson: 'x'.repeat(900) }))?.lesson.length).toBe(400);
  });
});
