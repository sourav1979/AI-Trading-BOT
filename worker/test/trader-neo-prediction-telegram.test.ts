import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatNeoDirection, notifyMarketPredictionIfNeeded, notifyOpportunityPrediction } from '../src/agents/trader-neo';
import type { Env } from '../src/env';

const telegramCalls: string[] = [];
vi.mock('../src/lib/telegram', () => ({
  sendTelegram: vi.fn(async (_env: any, text: string) => {
    telegramCalls.push(text);
    return 101;
  }),
}));

interface TestDatabase {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined; all(...args: unknown[]): Record<string, unknown>[]; run(...args: unknown[]): { changes: number } };
}
const runtime = (globalThis as unknown as { process: { getBuiltinModule(name: string): unknown } }).process;
const { DatabaseSync } = runtime.getBuiltinModule('node:sqlite') as { DatabaseSync: new (path: string) => TestDatabase };

let env: Env;
let sqlite: TestDatabase;

beforeEach(() => {
  telegramCalls.length = 0;
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE agent_state (key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT);
    CREATE TABLE trade_tickets (
      id TEXT PRIMARY KEY, created_at TEXT, run_id TEXT, snapshot_id TEXT,
      original_json TEXT, refined_json TEXT, final_json TEXT,
      predictor_id TEXT, refiner_id TEXT, validation_status TEXT,
      validation_json TEXT, status TEXT, spot_at_creation REAL,
      direction TEXT, trade_type TEXT, source TEXT, prediction_id TEXT,
      consensus_json TEXT
    );
  `);

  const makeStmt = (sql: string, params: unknown[] = []) => ({
    bind: (...args: unknown[]) => makeStmt(sql, args),
    first: async <T>() => (sqlite.prepare(sql).get(...params) as T) ?? null,
    all: async <T>() => ({ results: (sqlite.prepare(sql).all(...params) as T[]) ?? [] }),
    run: async () => sqlite.prepare(sql).run(...params),
  });

  env = {
    DB: {
      prepare: (sql: string) => makeStmt(sql),
    },
  } as unknown as Env;
});

describe('Trader Neo Telegram prediction broadcasting', () => {
  it('formats directions correctly with symbols and icons', () => {
    expect(formatNeoDirection('BULLISH')).toMatchObject({ label: 'BULLISH', icon: '🐂' });
    expect(formatNeoDirection('BEARISH')).toMatchObject({ label: 'BEARISH', icon: '🐻' });
    expect(formatNeoDirection('NEUTRAL')).toMatchObject({ label: 'SIDEWAYS', icon: '↔️' });
    expect(formatNeoDirection('SIDEWAYS')).toMatchObject({ label: 'SIDEWAYS', icon: '↔️' });
    expect(formatNeoDirection(null)).toMatchObject({ label: 'SIDEWAYS', icon: '↔️' });
  });

  it('broadcasts Sideways market prediction on new trading day', async () => {
    const snap: any = {
      spot: 24200.5,
      sessionDate: '2026-11-06',
      direction: 'NEUTRAL',
      score: { baseline: 5 },
      indicators: { superTrend: { direction: 'UP', value: 24100 }, macd: { line: 10, signal: 5, hist: 5 } },
      vix: 13.5,
      options: { ivPercentile: 45 },
      recommendation: { action: 'IRON_CONDOR' },
    };
    const forecast: any = { today: { outlook: 'SIDEWAYS', reliable: true, probabilities: { sideways: 0.6 } } };

    const notified = await notifyMarketPredictionIfNeeded(env, snap, forecast);
    expect(notified).toBe(true);
    expect(telegramCalls.length).toBe(1);
    expect(telegramCalls[0]).toContain("Today's Market Prediction: SIDEWAYS ↔️");
    expect(telegramCalls[0]).toContain('NIFTY Spot: ₹24,200.50');
    expect(telegramCalls[0]).toContain('Sideways Market (Range-bound)');
  });

  it('broadcasts Bullish market prediction on new trading day', async () => {
    const snap: any = {
      spot: 24350.0,
      sessionDate: '2026-11-06',
      direction: 'BULLISH',
      score: { baseline: 35 },
      indicators: { superTrend: { direction: 'UP', value: 24180 }, macd: { line: 15, signal: 8, hist: 7 } },
      vix: 12.8,
      options: { ivPercentile: 38 },
      recommendation: { action: 'BULL_PUT_SPREAD' },
    };
    const forecast: any = { today: { outlook: 'BULLISH', reliable: true, probabilities: { bullish: 0.72 } } };

    const notified = await notifyMarketPredictionIfNeeded(env, snap, forecast);
    expect(notified).toBe(true);
    expect(telegramCalls.length).toBe(1);
    expect(telegramCalls[0]).toContain("Today's Market Prediction: BULLISH 🐂");
    expect(telegramCalls[0]).toContain('Bullish (Upward Trend)');
  });

  it('broadcasts Bearish market prediction on new trading day', async () => {
    const snap: any = {
      spot: 23980.0,
      sessionDate: '2026-11-06',
      direction: 'BEARISH',
      score: { baseline: -40 },
      indicators: { superTrend: { direction: 'DOWN', value: 24150 }, macd: { line: -10, signal: -4, hist: -6 } },
      vix: 15.2,
      options: { ivPercentile: 65 },
      recommendation: { action: 'BEAR_CALL_SPREAD' },
    };
    const forecast: any = { today: { outlook: 'BEARISH', reliable: true, probabilities: { bearish: 0.68 } } };

    const notified = await notifyMarketPredictionIfNeeded(env, snap, forecast);
    expect(notified).toBe(true);
    expect(telegramCalls.length).toBe(1);
    expect(telegramCalls[0]).toContain("Today's Market Prediction: BEARISH 🐻");
    expect(telegramCalls[0]).toContain('Bearish (Downward Trend)');
  });

  it('deduplicates unchanged prediction and does not spam Telegram within 60 minutes', async () => {
    const snap: any = {
      spot: 24200.5,
      sessionDate: '2026-11-06',
      direction: 'NEUTRAL',
      score: { baseline: 5 },
      indicators: {},
      options: {},
    };

    // First call sends
    await notifyMarketPredictionIfNeeded(env, snap, null);
    expect(telegramCalls.length).toBe(1);

    // Second call immediately after does not send
    const secondCall = await notifyMarketPredictionIfNeeded(env, snap, null);
    expect(secondCall).toBe(false);
    expect(telegramCalls.length).toBe(1);
  });

  it('alerts Telegram immediately when market direction shifts (e.g. Sideways to Bullish)', async () => {
    const snapSideways: any = {
      spot: 24200.5,
      sessionDate: '2026-11-06',
      direction: 'NEUTRAL',
      score: { baseline: 0 },
      indicators: {},
      options: {},
    };

    await notifyMarketPredictionIfNeeded(env, snapSideways, null);
    expect(telegramCalls.length).toBe(1);

    // Market breaks out into Bullish
    const snapBullish: any = {
      spot: 24320.0,
      sessionDate: '2026-11-06',
      direction: 'BULLISH',
      score: { baseline: 40 },
      indicators: { superTrend: { direction: 'UP', value: 24220 } },
      options: {},
      recommendation: { action: 'BUY_CE' },
    };

    const shiftNotified = await notifyMarketPredictionIfNeeded(env, snapBullish, null);
    expect(shiftNotified).toBe(true);
    expect(telegramCalls.length).toBe(2);
    expect(telegramCalls[1]).toContain('Market Direction Shifted: Now BULLISH 🐂');
  });

  it('broadcasts AI opportunity prediction consensus with ticket details', async () => {
    const runId = 'run_neo_test_123';
    const finalTicket = {
      direction: 'BULLISH',
      action: 'BULL_PUT_SPREAD',
      legs: [
        { side: 'SELL', strike: 24200, option_type: 'PE' },
        { side: 'BUY', strike: 24000, option_type: 'PE' },
      ],
      entry: 45.5,
      stop_loss: 70.0,
      target: 5.0,
      lots: 2,
      trade_type: 'INTRADAY',
      rationale: 'NIFTY tested VWAP support with expanding breadth and put writing at 24200.',
    };
    const consensus = { sharePct: 80, direction: 'BULLISH' };

    sqlite.exec(`
      INSERT INTO trade_tickets (id, created_at, run_id, final_json, consensus_json, validation_status, status, direction)
      VALUES ('tk_test', '2026-11-06T10:00:00Z', '${runId}', '${JSON.stringify(finalTicket)}', '${JSON.stringify(consensus)}', 'VALIDATED', 'OPEN', 'BULLISH');
    `);

    await notifyOpportunityPrediction(env, {} as any, { runId, status: 'VALIDATED', detail: 'Consensus reached' });
    expect(telegramCalls.length).toBe(1);
    expect(telegramCalls[0]).toContain('AI Opportunity Prediction');
    expect(telegramCalls[0]).toContain('Predicted Market Direction: Bullish (Upward Trend) 🐂');
    expect(telegramCalls[0]).toContain('80% majority vote');
    expect(telegramCalls[0]).toContain('SELL 24200PE / BUY 24000PE');
    expect(telegramCalls[0]).toContain('Net Entry: 45.5');
  });

  it('broadcasts Sideways / No Trade prediction when AI consensus finds no clear edge', async () => {
    await notifyOpportunityPrediction(env, {} as any, {
      runId: 'run_no_trade_456',
      status: 'NO_TRADE',
      detail: 'No majority among models — sideways chop inside 24150-24250',
    });
    expect(telegramCalls.length).toBe(1);
    expect(telegramCalls[0]).toContain('Predicted Direction: SIDEWAYS / NO TRADE ↔️');
    expect(telegramCalls[0]).toContain('Multi-model AI consensus determined no clear directional edge');
  });
});
