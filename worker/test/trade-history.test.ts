import { describe, expect, it } from 'vitest';
import { dailySeries, historyReturnPct, historyStats, istDay, istDayEnd, istDayStart, type HistoryTrade } from '../src/trading/history';

const trade = (over: Partial<HistoryTrade>): HistoryTrade => ({
  id: 't', trade_no: null, venue: 'PAPER', trade_type: 'INTRADAY', opened_at: '2026-10-26T04:00:00.000Z', closed_at: '2026-10-26T06:00:00.000Z',
  pnl: 0, charges: 0, result: 'SCRATCH', exit_reason: null, ...over,
});

describe('IST day bucketing', () => {
  it('puts a trade closed just after IST midnight on the next IST day', () => {
    expect(istDay('2026-10-25T18:40:00.000Z')).toBe('2026-10-26'); // 00:10 IST on 26 Oct
    expect(istDay('2026-10-25T18:20:00.000Z')).toBe('2026-10-25'); // 23:50 IST on 25 Oct
  });

  it('builds inclusive IST day bounds', () => {
    expect(istDayStart('2026-10-26')).toBe('2026-10-25T18:30:00.000Z');
    expect(istDayEnd('2026-10-26')).toBe('2026-10-26T18:30:00.000Z');
  });
});

describe('historyStats', () => {
  it('calculates signed net returns on margin, including break-even', () => {
    expect(historyReturnPct(1200, 20000)).toBe(6);
    expect(historyReturnPct(-800, 20000)).toBe(-4);
    expect(historyReturnPct(0, 20000)).toBe(0);
    expect(historyReturnPct(123.45, 10000)).toBe(1.23);
    for (const margin of [null, undefined, 0, -100, NaN, Infinity]) {
      expect(historyReturnPct(100, margin)).toBeNull();
    }
    expect(historyReturnPct(NaN, 10000)).toBeNull();
  });

  it('weights the period return by total margin and uses P&L already net of charges', () => {
    const s = historyStats([
      trade({ pnl: 1000, charges: 100, margin_used: 10000 }),
      trade({ pnl: -500, charges: 50, margin_used: 40000 }),
    ]);
    expect(s.netPnlPct).toBe(1); // 500 / 50000, rather than averaging trade percentages.
    expect(historyStats([trade({ pnl: -500, margin_used: 10000 })]).netPnlPct).toBe(-5);
    expect(historyStats([trade({ margin_used: 10000 })]).netPnlPct).toBe(0);
  });

  it('leaves period return unavailable if any trade lacks valid margin', () => {
    expect(historyStats([]).netPnlPct).toBeNull();
    for (const margin_used of [null, undefined, 0, -100]) {
      expect(historyStats([trade({ pnl: 100, margin_used: 10000 }), trade({ pnl: -50, margin_used })]).netPnlPct).toBeNull();
    }
  });

  const trades = [
    trade({ id: 'a', pnl: 1200, charges: 100, result: 'WIN', closed_at: '2026-10-26T05:00:00.000Z', opened_at: '2026-10-26T04:00:00.000Z' }),
    trade({ id: 'b', pnl: -800, charges: 100, result: 'LOSS', closed_at: '2026-10-26T06:00:00.000Z', opened_at: '2026-10-26T05:30:00.000Z' }),
    trade({ id: 'c', pnl: -300, charges: 50, result: 'LOSS', closed_at: '2026-10-26T07:00:00.000Z', opened_at: '2026-10-26T06:30:00.000Z' }),
    trade({ id: 'd', pnl: 2000, charges: 100, result: 'WIN', closed_at: '2026-10-27T05:00:00.000Z', opened_at: '2026-10-27T04:00:00.000Z' }),
  ];
  const s = historyStats(trades);

  it('counts wins, losses and win rate', () => {
    expect([s.trades, s.wins, s.losses, s.scratches]).toEqual([4, 2, 2, 0]);
    expect(s.winRate).toBe(50);
  });

  it('gives the profit and loss extremes and averages', () => {
    expect(s.maxProfit).toBe(2000);
    expect(s.maxLoss).toBe(-800);
    expect(s.avgProfit).toBe(1600);
    expect(s.avgLoss).toBe(-550);
  });

  it('gives net, gross, charges, profit factor, expectancy and drawdown', () => {
    expect(s.netPnl).toBe(2100);
    expect(s.charges).toBe(350);
    expect(s.grossPnl).toBe(2450);
    expect(s.profitFactor).toBe(2.91); // 3200 won ÷ 1100 lost
    expect(s.expectancy).toBe(525);
    expect(s.maxDrawdown).toBe(1100); // 1200 peak, then down to 100
  });

  it('gives streaks, days, best and worst day and hold time', () => {
    expect(s.longestWinStreak).toBe(1);
    expect(s.longestLossStreak).toBe(2);
    expect(s.tradingDays).toBe(2);
    expect(s.avgTradesPerDay).toBe(2);
    expect(s.bestDay).toEqual({ day: '2026-10-27', pnl: 2000 });
    expect(s.worstDay).toEqual({ day: '2026-10-26', pnl: 100 });
    expect(s.avgHoldMinutes).toBe(45); // (60 + 30 + 30 + 60) ÷ 4
  });

  it('returns empty figures for no trades', () => {
    const e = historyStats([]);
    expect([e.trades, e.winRate, e.maxProfit, e.maxLoss, e.avgProfit, e.profitFactor, e.bestDay]).toEqual([0, null, null, null, null, null, null]);
  });
});

describe('dailySeries', () => {
  it('groups by IST day with a running total, oldest first', () => {
    const days = dailySeries([
      trade({ id: 'b', pnl: -200, result: 'LOSS', closed_at: '2026-10-27T05:00:00.000Z' }),
      trade({ id: 'a', pnl: 500, result: 'WIN', closed_at: '2026-10-26T05:00:00.000Z' }),
      trade({ id: 'c', pnl: 300, result: 'WIN', closed_at: '2026-10-26T06:00:00.000Z' }),
    ]);
    expect(days).toEqual([
      { day: '2026-10-26', trades: 2, wins: 2, losses: 0, pnl: 800, cumulative: 800 },
      { day: '2026-10-27', trades: 1, wins: 0, losses: 1, pnl: -200, cumulative: 600 },
    ]);
  });
});
