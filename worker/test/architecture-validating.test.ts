// A model that was just retrained shows VALIDATING until its first live check. That is not a failure: the model is shown
// as unknown, and the laptop engine stays RUNNING while its only non-healthy models are validating.
import { describe, expect, it } from 'vitest';
import { buildArchitecture, type Facts } from '../src/lib/architecture-graph';

const NOW = '2026-11-06T10:00:00.000Z';
const ago = (min: number) => new Date(Date.parse(NOW) - min * 60_000).toISOString();

function facts(statuses: Record<string, { status: string }>, overall = 'DEGRADED'): Facts {
  const models = Object.fromEntries(Object.entries(statuses).map(([name, m]) => [name, { status: m.status, version: null, lastInference: null, trainedAt: null }]));
  return {
    now: NOW,
    daemons: [],
    agents: [],
    providers: [],
    predictor: { updated_at: ago(2), host: 'laptop', overall, lastPrediction: ago(3), lastTraining: null, models },
    forecast: null,
    settings: { trading_mode: 'PAPER', ai_active: 1 },
    openTrades: [],
    lastRun: { at: ago(10), status: 'NO_TRADE' },
  };
}

const status = (g: ReturnType<typeof buildArchitecture>, id: string) => g.nodes.find(n => n.id === id)?.status;

describe('validating local models', () => {
  it('a model awaiting its first live check is UNKNOWN, not ERROR', () => {
    const g = buildArchitecture(facts({ xgboost_intraday: { status: 'VALIDATING' }, xgboost: { status: 'HEALTHY' } }));
    expect(status(g, 'local_xgboost_intraday')).toBe('UNKNOWN');
    expect(status(g, 'local_xgboost')).toBe('RUNNING');
  });

  it('the laptop engine stays RUNNING when its only non-healthy models are validating', () => {
    const g = buildArchitecture(facts({ xgboost_intraday: { status: 'VALIDATING' }, lightgbm_intraday: { status: 'VALIDATING' }, garch: { status: 'HEALTHY' } }));
    expect(status(g, 'laptop_engine')).toBe('RUNNING');
  });

  it('the laptop engine is still DEGRADED when a model is degraded for a real reason', () => {
    const g = buildArchitecture(facts({ xgboost_intraday: { status: 'VALIDATING' }, garch: { status: 'DEGRADED' } }));
    expect(status(g, 'laptop_engine')).toBe('DEGRADED');
  });

  it('a model in a real failure state is still ERROR', () => {
    const g = buildArchitecture(facts({ garch: { status: 'UNHEALTHY' } }));
    expect(status(g, 'local_garch')).toBe('ERROR');
  });
});
