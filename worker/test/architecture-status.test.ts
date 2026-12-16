// Status rules that drove the "Offline / unknown" count: a gateway that reports under its own name, a 15-minute quotes
// scraper, event-driven agents between analysis runs, and paper mode. Each case reproduces a real production state.
import { describe, expect, it } from 'vitest';
import { agentStatus, buildArchitecture, daemonStatus, type Facts } from '../src/lib/architecture-graph';

const NOW = '2026-11-01T09:31:00.000Z';
const ago = (min: number) => new Date(Date.parse(NOW) - min * 60_000).toISOString();

function facts(over: Partial<Facts> = {}): Facts {
  return {
    now: NOW,
    daemons: [],
    agents: [],
    providers: [{ id: 'p1', name: 'Gemini', provider_type: 'gemini', model: 'gemini-x', use_analysis: 1, use_refiner: 1, priority: 10 }],
    predictor: { updated_at: ago(2), host: 'laptop', overall: 'RUNNING', lastPrediction: ago(3), lastTraining: null, models: {} },
    forecast: null,
    settings: { trading_mode: 'PAPER', ai_active: 1 },
    openTrades: [],
    lastRun: { at: ago(10), status: 'NO_TRADE' },
    ...over,
  };
}

describe('daemon heartbeats', () => {
  it('a quotes scraper that runs every 15 minutes is RUNNING inside its cycle, not OFFLINE', () => {
    expect(daemonStatus({ status: 'OK', last_seen_at: ago(13) }, Date.parse(NOW), 20)).toBe('RUNNING');
    expect(daemonStatus({ status: 'OK', last_seen_at: ago(13) }, Date.parse(NOW))).toBe('OFFLINE');   // default 5-minute rule unchanged
    expect(daemonStatus({ status: 'OK', last_seen_at: ago(25) }, Date.parse(NOW), 20)).toBe('OFFLINE');
  });

  it('the broker gateway is found under its reported name, broker-gateway', () => {
    const g = buildArchitecture(facts({ daemons: [{ daemon: 'broker-gateway', host: 'oracle-mumbai', last_seen_at: ago(1), status: 'OK' }] }));
    expect(g.nodes.find(n => n.id === 'gateway')?.status).toBe('RUNNING');
    expect(g.nodes.find(n => n.id === 'broker_api')?.status).toBe('RUNNING');
  });

  it('the gateway is still found under the PM2 name atb-broker-gateway', () => {
    const g = buildArchitecture(facts({ daemons: [{ daemon: 'atb-broker-gateway', host: 'oracle-mumbai', last_seen_at: ago(1), status: 'OK' }] }));
    expect(g.nodes.find(n => n.id === 'gateway')?.status).toBe('RUNNING');
  });
});

describe('news feed daemon', () => {
  it('polls every 15 minutes, so a 15-minute-old heartbeat is still RUNNING', () => {
    const g = buildArchitecture(facts({ daemons: [{ daemon: 'atb-news', host: 'oracle-mumbai', last_seen_at: ago(15), status: 'OK' }] }));
    expect(g.nodes.find(n => n.id === 'news_sources')?.status).toBe('RUNNING');
  });
});

describe('agents', () => {
  it('an analysis-triggered agent between runs is IDLE, not OFFLINE', () => {
    expect(agentStatus({ agent: 'prediction_validator', last_run_at: ago(60 * 24), last_status: 'OK' }, 5, Date.parse(NOW))).toBe('IDLE');
  });

  it('a scheduled agent that stopped running is still OFFLINE', () => {
    expect(agentStatus({ agent: 'system_health', last_run_at: ago(60), last_status: 'OK' }, 5, Date.parse(NOW))).toBe('OFFLINE');
  });

  it('a failed analysis-triggered agent is still ERROR, and no run at all is still UNKNOWN', () => {
    expect(agentStatus({ agent: 'data_readiness', last_run_at: ago(5), last_status: 'ERROR' }, 5, Date.parse(NOW))).toBe('ERROR');
    expect(agentStatus({ agent: 'data_readiness', last_run_at: null, last_status: null }, 5, Date.parse(NOW))).toBe('UNKNOWN');
  });
});

describe('live trading in paper mode', () => {
  it('shows IDLE (paper mode, not in use), not UNKNOWN', () => {
    const g = buildArchitecture(facts({ settings: { trading_mode: 'PAPER', ai_active: 1 } }));
    expect(g.nodes.find(n => n.id === 'live_engine')?.status).toBe('IDLE');
  });

  it('stays UNKNOWN when there are no settings at all', () => {
    const g = buildArchitecture(facts({ settings: null }));
    expect(g.nodes.find(n => n.id === 'live_engine')?.status).toBe('UNKNOWN');
  });

  it('is CONFIGURED when the mode is LIVE', () => {
    const g = buildArchitecture(facts({ settings: { trading_mode: 'LIVE', ai_active: 1 } }));
    expect(g.nodes.find(n => n.id === 'live_engine')?.status).toBe('CONFIGURED');
  });
});
