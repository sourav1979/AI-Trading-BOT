import { describe, expect, it } from 'vitest';
import { hedgeProblem, productType, squareOffDue } from '../src/trading/trades';
import { scoreResult } from '../src/trading/rewards';

describe('intraday 0.25% of margin scoring', () => {
  it('rewards only more than 0.25% of margin; small profits are punished', () => {
    expect(scoreResult(217, 385028, 'INTRADAY')).toBe('UNDER_MIN_RETURN');   // 12 Oct SELL 22700CE: 0.06% of margin
    expect(scoreResult(963, 385028, 'INTRADAY')).toBe('WIN');                // just above 0.25%
    expect(scoreResult(962.5, 385028, 'INTRADAY')).toBe('UNDER_MIN_RETURN'); // just below 0.25%
    expect(scoreResult(1925.14, 385028, 'INTRADAY')).toBe('WIN');            // 0.5% is above the new line
    expect(scoreResult(-50, 385028, 'INTRADAY')).toBe('LOSS');
    expect(scoreResult(0, 385028, 'INTRADAY')).toBe('UNDER_MIN_RETURN');
  });
  it('positional trades and unknown margin keep win/loss by sign', () => {
    expect(scoreResult(217, 385028, 'POSITIONAL')).toBe('WIN');
    expect(scoreResult(217, null, 'INTRADAY')).toBe('WIN');
  });
});

// IST wall clock expressed in UTC fields, as istNowDate() returns it.
const ist = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00Z`);
const SQ = 15 * 60 + 15;
const openedIst = (date: string, hhmm: string) => new Date(Date.parse(`${date}T${hhmm}:00+05:30`)).toISOString();

describe('square-off rules', () => {
  const intraday = { trade_type: 'INTRADAY' as const, expiry: '2026-10-20', opened_at: openedIst('2026-10-13', '10:00') };
  const positional = { trade_type: 'POSITIONAL' as const, expiry: '2026-10-20', opened_at: openedIst('2026-10-13', '10:00') };

  it('intraday squares off at the square-off time on its entry day', () => {
    expect(squareOffDue(intraday, SQ, ist('2026-10-13', '15:14'))).toBe(false);
    expect(squareOffDue(intraday, SQ, ist('2026-10-13', '15:15'))).toBe(true);
  });
  it('an intraday trade that survived past its entry day is due at once', () => {
    expect(squareOffDue(intraday, SQ, ist('2026-10-14', '09:16'))).toBe(true);
  });
  it('positional is carried past 15:15 on days before expiry', () => {
    expect(squareOffDue(positional, SQ, ist('2026-10-13', '15:30'))).toBe(false);
    expect(squareOffDue(positional, SQ, ist('2026-10-16', '15:30'))).toBe(false);
  });
  it('positional squares off at the square-off time on its expiry day, and any time after expiry', () => {
    expect(squareOffDue(positional, SQ, ist('2026-10-20', '15:14'))).toBe(false);
    expect(squareOffDue(positional, SQ, ist('2026-10-20', '15:15'))).toBe(true);
    expect(squareOffDue(positional, SQ, ist('2026-10-21', '09:15'))).toBe(true);
  });
  it('positional without an expiry falls back to the intraday rule', () => {
    expect(squareOffDue({ ...positional, expiry: null }, SQ, ist('2026-10-13', '15:15'))).toBe(true);
  });
});

describe('hedge rule and product type', () => {
  const e = '2026-10-20';
  it('accepts long options and hedged spreads', () => {
    expect(hedgeProblem([{ side: 'BUY', option_type: 'CE', strike: 25000, expiry: e }])).toBeNull();
    expect(hedgeProblem([{ side: 'SELL', option_type: 'PE', strike: 25000, expiry: e }, { side: 'BUY', option_type: 'PE', strike: 24800, expiry: e }])).toBeNull();
  });
  it('rejects naked or mismatched short legs', () => {
    expect(hedgeProblem([{ side: 'SELL', option_type: 'CE', strike: 25200, expiry: e }])).toMatch(/unhedged: SELL 25200CE/);
    expect(hedgeProblem([{ side: 'SELL', option_type: 'CE', strike: 25200, expiry: e }, { side: 'BUY', option_type: 'PE', strike: 24800, expiry: e }])).toMatch(/unhedged/);
    expect(hedgeProblem([{ side: 'SELL', option_type: 'CE', strike: 25200, expiry: e }, { side: 'BUY', option_type: 'CE', strike: 25400, expiry: '2026-10-27' }])).toMatch(/unhedged/);
  });
  it('maps positional to CARRYFORWARD (NRML) and intraday to INTRADAY (MIS)', () => {
    expect(productType('POSITIONAL')).toBe('CARRYFORWARD');
    expect(productType('INTRADAY')).toBe('INTRADAY');
  });
});
