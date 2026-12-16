import { beforeEach, describe, expect, it, vi } from 'vitest';
import { traderNeo } from '../src/agents/trader-neo';
import type { AgentRun } from '../src/agents/core';

const state = vi.hoisted(() => ({ running: true, held: false, critical: false, claimed: true, inFlight: false, live: true, calls: vi.fn() }));
vi.mock('../src/ai/pipeline', () => ({ runAnalysis: state.calls }));
vi.mock('../src/lib/db', () => ({ nowIso: () => new Date().toISOString(), logOp: vi.fn() }));
vi.mock('../src/lib/market', () => ({ AUTO_ANALYSIS: { startMin: 555, endMin: 840 }, isTradingDay: async () => true, autoRunGate: async () => ({ held: state.held }) }));
vi.mock('../src/agents/core', () => ({ isMarketHours: () => true, istNow: () => new Date('2026-10-28T10:00:00Z'), runAgent: vi.fn(), AgentRun: class {} }));
vi.mock('../src/lib/forecast', () => ({ advisoryForecast: async () => ({ today: { reliable: true, outlook: 'BEARISH' } }) }));
vi.mock('../src/engine/signals', () => ({ computeSnapshot: async () => ({ live: state.live, spot: 22500, sessionDate: '2026-10-28', direction: 'BEARISH', blocks: [], recommendation: { action: 'BEAR_CALL_SPREAD', legs: [] }, gap: { state: 'NORMAL' }, options: { chainAt: new Date().toISOString(), ivPercentile: 79 } }) }));

function run() {
  const env = { DB: { prepare: (sql: string) => {
    const statement = {
      bind: (..._args: unknown[]) => statement,
      first: async () => sql.includes('ai_system_settings') ? { engine_running: Number(state.running), ai_active: 1 }
        : sql.includes('ai_analysis_runs') ? state.inFlight ? { found: 1 } : null
        : sql.includes('RETURNING key') ? state.claimed ? { key: 'neo.opportunity' } : null : null,
      all: async () => ({ results: state.critical ? [{ agent: 'security', title: 'unsafe' }] : [] }),
      run: async () => ({ meta: { changes: 1 } }),
    };
    return statement;
  } } };
  return traderNeo({ env, check: vi.fn(), input: vi.fn() } as unknown as AgentRun);
}

beforeEach(() => {
  Object.assign(state, { running: true, held: false, critical: false, claimed: true, inFlight: false, live: true });
  state.calls.mockReset().mockResolvedValue({ runId: 'run_test', status: 'NO_TRADE' });
});

describe('Neo orchestration safety', () => {
  it.each(['running', 'live', 'claimed'] as const)('does not call AI when %s is false', async field => {
    state[field] = false;
    await run();
    expect(state.calls).not.toHaveBeenCalled();
  });
  it.each(['held', 'critical', 'inFlight'] as const)('does not call AI when %s is true', async field => {
    state[field] = true;
    await run();
    expect(state.calls).not.toHaveBeenCalled();
  });
  it('requests independent consensus without forcing an indicated direction or changing venue', async () => {
    await run();
    expect(state.calls).toHaveBeenCalledTimes(1);
    expect(state.calls.mock.calls[0].slice(1)).toEqual(['TRADER_NEO', { source: 'TRADER_NEO', memory: [] }]);
  });
});
