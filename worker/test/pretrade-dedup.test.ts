import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';

vi.mock('../src/lib/market', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/market')>();
  return {
    ...actual,
    marketStatus: async () => ({ state: 'OPEN', holiday: null }),
    istDateStr: () => '2026-11-03',
  };
});

import { preTradeChecks } from '../src/trading/trades';

// Expiry is a fixed future date, so the expiry-day rule does not depend on when the test runs.
const EXPIRY = '2026-12-29';

describe('preTradeChecks deduplication', () => {
  const legs = [
    { side: 'SELL' as const, strike: 23200, option_type: 'PE' as const },
    { side: 'BUY' as const, strike: 23000, option_type: 'PE' as const },
  ];

  function makeEnv(openTrades: any[] = []) {
    const prepare = vi.fn((sql: string) => {
      const q = sql.toLowerCase();
      return {
        bind: (..._args: any[]) => ({
          first: async () => {
            if (q.includes('ai_system_settings')) return { kill_switch: 0, execution_mode: 'AUTO', auto_trade_enabled: 1 };
            if (q.includes('count(*) as n from paper_trades where mode = \'auto\'')) return { n: 0 };
            return null;
          },
          all: async () => {
            if (q.includes('group by trade_type')) return { results: [] };
            if (q.includes('from paper_trades where status in')) return { results: openTrades };
            return { results: [] };
          },
        }),
        first: async () => {
          if (q.includes('ai_system_settings')) return { kill_switch: 0, execution_mode: 'AUTO', auto_trade_enabled: 1 };
          if (q.includes('select * from limits')) return { max_open_positions: 2, max_open_positional: 3, max_auto_trades_per_day: 3, capital_inr: 2000000, daily_loss_limit_pct: 2, square_off_time_ist: '15:15' };
          if (q.includes('count(*) as n from paper_trades where mode = \'auto\'')) return { n: 0 };
          return null;
        },
        all: async () => {
          if (q.includes('group by trade_type')) return { results: [] };
          if (q.includes('from paper_trades where status in')) return { results: openTrades };
          return { results: [] };
        },
      };
    });
    return { DB: { prepare } } as unknown as Env;
  }

  const openRow = (id: string, action: string, sellStrike: number, buyStrike: number | null, optionType: 'CE' | 'PE' = 'PE') => ({
    id,
    action,
    legs_json: JSON.stringify([
      { side: 'SELL', strike: sellStrike, option_type: optionType, expiry: EXPIRY, entry: 50 },
      ...(buyStrike === null ? [] : [{ side: 'BUY', strike: buyStrike, option_type: optionType, expiry: EXPIRY, entry: 18 }]),
    ]),
    expiry: EXPIRY,
    trade_type: 'POSITIONAL',
  });

  it('blocks AUTO duplicate trade when identical legs and expiry are already open', async () => {
    const existing = [{
      id: 'pt_test_1', action: 'BULL_PUT_SPREAD',
      legs_json: JSON.stringify([
        { side: 'SELL', strike: 23200, option_type: 'PE', expiry: EXPIRY, entry: 58.4 },
        { side: 'BUY', strike: 23000, option_type: 'PE', expiry: EXPIRY, entry: 21.9 },
      ]),
      expiry: EXPIRY,
      trade_type: 'POSITIONAL',
    }];

    const env = makeEnv(existing);
    const res = await preTradeChecks(env, 'AUTO', 'POSITIONAL', EXPIRY, legs);
    expect(res.ok).toBe(false);
    expect(res.failures.some(f => f.includes('An active trade (#pt_test_1) with identical legs') && f.includes('23200PE'))).toBe(true);
  });

  it('allows MANUAL scale-in with warning when identical legs are already open', async () => {
    const existing = [{
      id: 'pt_test_1', action: 'BULL_PUT_SPREAD',
      legs_json: JSON.stringify([
        { side: 'SELL', strike: 23200, option_type: 'PE', expiry: EXPIRY, entry: 58.4 },
        { side: 'BUY', strike: 23000, option_type: 'PE', expiry: EXPIRY, entry: 21.9 },
      ]),
      expiry: EXPIRY,
      trade_type: 'POSITIONAL',
    }];

    const env = makeEnv(existing);
    const res = await preTradeChecks(env, 'MANUAL', 'POSITIONAL', EXPIRY, legs);
    expect(res.ok).toBe(true);
    expect(res.warnings.some(w => w.includes('manual scale-in allowed'))).toBe(true);
  });

  it('allows trade when open trade has different strikes or different expiry', async () => {
    const existing = [{
      id: 'pt_test_diff', action: 'BULL_PUT_SPREAD',
      legs_json: JSON.stringify([
        { side: 'SELL', strike: 23400, option_type: 'PE', expiry: EXPIRY, entry: 50 },
        { side: 'BUY', strike: 23200, option_type: 'PE', expiry: EXPIRY, entry: 18 },
      ]),
      expiry: EXPIRY,
      trade_type: 'POSITIONAL',
    }];

    const env = makeEnv(existing);
    const res = await preTradeChecks(env, 'AUTO', 'POSITIONAL', EXPIRY, legs);
    expect(res.ok).toBe(true);
    expect(res.failures).toHaveLength(0);
  });

  describe('one open trade per strategy', () => {
    const naked = [{ side: 'SELL' as const, strike: 23200, option_type: 'PE' as const }];

    it('blocks an AUTO trade of a strategy that is already open, even at other strikes', async () => {
      const env = makeEnv([openRow('pt_naked_put', 'SELL_PE', 23400, null)]);
      const res = await preTradeChecks(env, 'AUTO', 'POSITIONAL', EXPIRY, naked, 'SELL_PE');
      expect(res.ok).toBe(false);
      expect(res.failures.some(f => f.includes('one open trade per strategy') && f.includes('pt_naked_put'))).toBe(true);
    });

    it('allows a naked call while a naked put is open', async () => {
      const env = makeEnv([openRow('pt_naked_put', 'SELL_PE', 23400, null)]);
      const res = await preTradeChecks(env, 'AUTO', 'POSITIONAL', EXPIRY, [{ side: 'SELL', strike: 24000, option_type: 'CE' }], 'SELL_CE');
      expect(res.ok).toBe(true);
    });

    it('allows a bear call spread while a bull put spread is open', async () => {
      const env = makeEnv([openRow('pt_bps', 'BULL_PUT_SPREAD', 23400, 23200)]);
      const callLegs = [{ side: 'SELL' as const, strike: 24000, option_type: 'CE' as const }, { side: 'BUY' as const, strike: 24100, option_type: 'CE' as const }];
      const res = await preTradeChecks(env, 'AUTO', 'POSITIONAL', EXPIRY, callLegs, 'BEAR_CALL_SPREAD');
      expect(res.ok).toBe(true);
    });

    it('blocks a second bull put spread while one is open', async () => {
      const env = makeEnv([openRow('pt_bps', 'BULL_PUT_SPREAD', 23400, 23200)]);
      const res = await preTradeChecks(env, 'AUTO', 'POSITIONAL', EXPIRY, legs, 'BULL_PUT_SPREAD');
      expect(res.ok).toBe(false);
    });

    it('allows the same strategy again once the open trade is closed', async () => {
      const env = makeEnv([]);
      const res = await preTradeChecks(env, 'AUTO', 'POSITIONAL', EXPIRY, naked, 'SELL_PE');
      expect(res.ok).toBe(true);
    });

    it('warns, but allows, a MANUAL trade of an open strategy', async () => {
      const env = makeEnv([openRow('pt_naked_put', 'SELL_PE', 23400, null)]);
      const res = await preTradeChecks(env, 'MANUAL', 'POSITIONAL', EXPIRY, naked, 'SELL_PE');
      expect(res.ok).toBe(true);
      expect(res.warnings.some(w => w.includes('one open trade per strategy') && w.includes('manual trade allowed'))).toBe(true);
    });
  });
});
