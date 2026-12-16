import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { payoffStats, premiumDisplay, riskLevels, strategyName, TradeDetail, tradeLevel, WholeTradeRisk } from '../../web/src/components/TradeDetail';

describe('credit and debit premium display', () => {
  it('shows credits positive, debits negative, and unavailable values without inventing prices', () => {
    expect(premiumDisplay(-21.7)).toBe('+₹21.70');
    expect(premiumDisplay(21.7)).toBe('−₹21.70');
    expect(premiumDisplay(0)).toBe('₹0.00');
    expect(premiumDisplay(null)).toBe('—');
  });
  it('reverses displayed prices while retaining the actual credit-spread loss and target profit', () => {
    const html = renderToStaticMarkup(createElement(WholeTradeRisk, { entry: -21.7, quantity: 325, mark: -24.4, stop: -43.4, target: -8.68, trailingActive: false }));
    for (const expected of ['+₹21.70', '+₹24.40', '+₹43.40', '+₹8.68', '₹-877.50', '4,231.50', '-12.44%']) expect(html).toContain(expected);
  });
});

describe('whole-trade risk amounts and percentages', () => {
  it('calculates a credit spread loss and target from signed entry prices', () => {
    expect(tradeLevel(-21.7, 325, -43.4)).toEqual({ ltp: -43.4, amount: -7052.5, percent: -100 });
    const target = tradeLevel(-21.7, 325, -8.68)!;
    expect(target.amount).toBeCloseTo(4231.5);
    expect(target.percent).toBeCloseTo(60);
    expect(tradeLevel(-21.7, 325, -24.4)!.amount).toBeCloseTo(-877.5);
  });
  it('handles debit entries, zero entry and unavailable marks', () => {
    expect(tradeLevel(20, 65, 15)).toEqual({ ltp: 15, amount: -325, percent: -25 });
    expect(tradeLevel(0, 65, 5)).toEqual({ ltp: 5, amount: 325, percent: null });
    expect(tradeLevel(-20, 65, null)).toBeNull();
  });
  it('distinguishes a pending trail from an active trail without fabricating a trigger', () => {
    const props = { entry: -20, quantity: 65, mark: -16, stop: -18, initialStop: -40, target: -8, trailing: { activate_at: -15, trail_by: 3 } };
    const waiting = renderToStaticMarkup(createElement(WholeTradeRisk, { ...props, trailingActive: false }));
    const active = renderToStaticMarkup(createElement(WholeTradeRisk, { ...props, trailingActive: true }));
    expect(waiting).toContain('Trailing stop-loss (waiting)');
    expect(waiting).toContain('has not activated');
    expect(active).toContain('Trailing stop-loss (active)');
    expect(active).toContain('current stop includes the active trail');
    expect(active).toContain('P&amp;L % of entry premium');
    expect(active).toContain('195.00');
  });
});

describe('trade detail presentation', () => {
  const legs = [
    { side: 'SELL', strike: 22700, option_type: 'CE', entry: 122.05 },
    { side: 'BUY', strike: 22750, option_type: 'CE', entry: 111.8 },
  ];
  it('separates short and hedge fills and labels signed strategy prices', () => {
    const html = renderToStaticMarkup(createElement(TradeDetail, { legs, expiry: '2026-11-03', entry: -10.25, quantity: 325, stop: -45, target: -5 }));
    expect(html).toContain('short legs');
    expect(html).toContain('long / hedge legs');
    expect(html).toContain('122.05');
    expect(html).toContain('111.80');
    expect(html).toContain('Credit received');
    expect(html).toContain('Latest LTP');
    expect(html).toContain('325 units per leg');
    expect(html).toContain('Delayed / unavailable');
    expect(html).toContain('Expiry payoff');
    expect(html).toContain('Option leg positions');
    expect(html).toContain('Max profit');
    expect(html).toContain('Breakeven at expiry');
    expect(html).not.toContain('NaN');
  });
  it('shows risk thresholds without inventing spot trigger prices', () => {
    const html = renderToStaticMarkup(createElement(TradeDetail, { legs, expiry: '2026-11-03', entry: -10.25, quantity: 325, stop: -45, target: -5, trailing: { activate_at: -8, trail_by: 2 } }));
    for (const label of ['NIFTY spot', 'Maximum profit', 'Maximum loss', 'Current stop', 'Trail activation', 'Trailing distance', 'not predicted NIFTY trigger prices']) expect(html).toContain(label);
    expect(html).toContain('-325');
    expect(html).not.toContain('Stop ?');
  });
  it('converts signed premium thresholds to position P&L correctly', () => {
    const levels = riskLevels(-39.7, 325, -77.85, -16.81, { activate_at: -26.55, trail_by: 5 });
    expect(levels[0].pnl).toBeCloseTo(-12398.75);
    expect(levels[1].pnl).toBeCloseTo(7439.25);
    expect(levels[2].pnl).toBeCloseTo(4273.75);
  });
  it('does not label missing proposal leg prices as fills', () => {
    const html = renderToStaticMarkup(createElement(TradeDetail, { legs: legs.map(({ entry, ...leg }) => leg), expiry: '2026-11-03', entry: -10.25 }));
    expect(html).toContain('Proposed entry');
    expect(html).not.toContain('Avg. entry fill');
    expect(html).toContain('Suggestion prices are not executed fills');
    expect(html).toContain('INR / unit');
  });
  it('shows exit fills instead of current quotes for closed positions', () => {
    const html = renderToStaticMarkup(createElement(TradeDetail, { legs: legs.map(leg => ({ ...leg, exit: 10 })), entry: -10.25, closed: true }));
    expect(html).toContain('Recorded fills');
    expect(html).toContain('Exit fill');
    expect(html).not.toContain('Latest LTP');
  });
  it('does not draw a single-expiry payoff for a calendar spread', () => {
    const html = renderToStaticMarkup(createElement(TradeDetail, { legs: legs.map((leg, index) => ({ ...leg, expiry: index ? '2026-11-10' : '2026-11-03' })), entry: -10.25 }));
    expect(html).not.toContain('Expiry payoff');
  });
  it('calculates spread risk, reward and breakeven rather than using chart bounds', () => {
    const stats = payoffStats(legs, -10.25, 325);
    expect(stats.maxProfit).toBeCloseTo(3331.25);
    expect(stats.maxLoss).toBeCloseTo(12918.75);
    expect(stats.breakevens).toEqual([22710.25]);
    expect(stats.payoff(22710.25)).toBeCloseTo(0);
    expect(strategyName(legs)).toBe('Bear call spread');
  });
  it('does not invent finite risk for a naked short call', () => {
    const stats = payoffStats([legs[0]], -122.05);
    expect(stats.maxProfit).toBeCloseTo(122.05);
    expect(stats.maxLoss).toBeNull();
    expect(stats.breakevens[0]).toBeCloseTo(22822.05);
  });
  it('limits put payoff to the nonnegative settlement-price domain', () => {
    const stats = payoffStats([{ side: 'BUY', strike: 100, option_type: 'PE' }], 10);
    expect(stats.maxProfit).toBe(90);
    expect(stats.maxLoss).toBe(10);
    expect(stats.breakevens).toEqual([90]);
  });
});

describe('payoff spot marker', () => {
  it('draws the current NIFTY spot line and label on the chart when a spot is known', async () => {
    const { Payoff } = await import('../../web/src/components/TradeDetail');
    const legs = [{ side: 'SELL', strike: 22700, option_type: 'CE', expiry: '2026-11-03' }, { side: 'BUY', strike: 22800, option_type: 'CE', expiry: '2026-11-03' }];
    const html = renderToStaticMarkup(createElement(Payoff, { legs, entry: -19.65, quantity: 325, spot: { ltp: 22674.95, at: new Date().toISOString() }, stop: -39.3, target: -5, trailing: null, net: -19.65, trailingActive: false }));
    expect(html).toContain('aria-label="Current NIFTY spot"');
    expect(html).toContain('Spot 22,675');
  });
});
