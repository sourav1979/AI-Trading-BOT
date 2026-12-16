import { describe, expect, it } from 'vitest';
import { agentStatus, buildArchitecture, daemonStatus, redact, type Facts } from '../src/lib/architecture-graph';

const NOW = '2026-10-26T12:00:00.000Z';
const ago = (min: number) => new Date(Date.parse(NOW) - min * 60_000).toISOString();

function facts(over: Partial<Facts> = {}): Facts {
  return {
    now: NOW,
    daemons: [{ daemon: 'atb-broker-gateway', host: 'oracle', last_seen_at: ago(1), status: 'RUNNING' }],
    agents: [{ agent: 'execution_guardian', trust_score: 95, state: 'TRUSTED', generation: 1, last_run_at: ago(2), last_status: 'OK' },
      { agent: 'trader_neo', trust_score: 100, state: 'TRUSTED', generation: 1, last_run_at: null, last_status: null }],
    providers: [{ id: 'p1', name: 'Gemini', provider_type: 'gemini', model: 'gemini-x', use_analysis: 1, use_refiner: 1, priority: 10 }],
    predictor: { updated_at: ago(2), host: 'laptop', overall: 'RUNNING', lastPrediction: ago(3), lastTraining: null,
      models: { xgboost: { status: 'HEALTHY', version: 'xgboost-1', lastInference: ago(1), trainedAt: null }, garch: { status: 'UNHEALTHY', version: null, lastInference: null, trainedAt: null } } },
    forecast: null,
    settings: { trading_mode: 'PAPER', ai_active: 1 },
    openTrades: [{ venue: 'PAPER', n: 1 }],
    lastRun: { at: ago(10), status: 'NO_TRADE' },
    ...over,
  };
}

describe('status rules', () => {
  it('a stale heartbeat is OFFLINE, never RUNNING', () => {
    expect(daemonStatus({ status: 'RUNNING', last_seen_at: ago(1) }, Date.parse(NOW))).toBe('RUNNING');
    expect(daemonStatus({ status: 'RUNNING', last_seen_at: ago(30) }, Date.parse(NOW))).toBe('OFFLINE');
    expect(daemonStatus({ status: 'ERROR', last_seen_at: ago(1) }, Date.parse(NOW))).toBe('ERROR');
  });

  it('an agent with no heartbeat is UNKNOWN; a failed last run is ERROR', () => {
    expect(agentStatus({ last_run_at: null, last_status: null }, 5, Date.parse(NOW))).toBe('UNKNOWN');
    expect(agentStatus({ last_run_at: ago(1), last_status: 'ERROR' }, 5, Date.parse(NOW))).toBe('ERROR');
    expect(agentStatus({ last_run_at: ago(60), last_status: 'OK' }, 5, Date.parse(NOW))).toBe('OFFLINE');
  });
});


describe('local-model connection evidence', () => {
  it('keeps a 15-minute predictor heartbeat online and goes offline beyond the shared grace', () => {
    const base = facts().predictor!;
    expect(buildArchitecture(facts({ predictor: { ...base, updated_at: ago(15) } })).nodes.find(node => node.id === 'laptop_engine')?.status).toBe('RUNNING');
    expect(buildArchitecture(facts({ predictor: { ...base, updated_at: ago(21) } })).nodes.find(node => node.id === 'local_xgboost')?.status).toBe('OFFLINE');
  });

  it('never animates stopped engines or models even when saved inference timestamps are recent', () => {
    const graph = buildArchitecture(facts({ predictor: { ...facts().predictor!, overall: 'STOPPED' } }));
    for (const node of graph.nodes.filter(node => node.id === 'laptop_engine' || node.id.startsWith('local_'))) {
      expect(node.status).toBe('OFFLINE');
      expect(node.activity).toBe('IDLE');
      expect(graph.edges.filter(edge => edge.from === node.id).every(edge => !edge.active)).toBe(true);
    }
  });

  it('shows market features into each local model and its output back to the engine', () => {
    const graph = buildArchitecture(facts());
    for (const node of graph.nodes.filter(node => node.id.startsWith('local_'))) {
      expect(graph.edges.find(edge => edge.from === 'laptop_engine' && edge.to === node.id)?.type).toBe('DATA');
      expect(graph.edges.find(edge => edge.from === node.id && edge.to === 'laptop_engine')?.type).toBe('PREDICTION');
    }
    expect(graph.edges.find(edge => edge.from === 'worker' && edge.to === 'pipeline')?.carries).toContain('advisory');
  });

  it('animates the advisory path only for a fresh forecast available to a recent analysis', () => {
    const fresh = { created_at: ago(5), valid_until: new Date(Date.parse(NOW) + 30 * 60_000).toISOString() };
    const route = (over: Partial<Facts>) => buildArchitecture(facts(over)).edges.find(edge => edge.from === 'worker' && edge.to === 'pipeline');
    expect(route({ forecast: fresh, lastRun: { at: ago(1), status: 'NO_TRADE' } })?.active).toBe(true);
    expect(route({ forecast: null, lastRun: { at: ago(1), status: 'NO_TRADE' } })?.active).toBe(false);
    expect(route({ forecast: { ...fresh, valid_until: ago(1) }, lastRun: { at: ago(1), status: 'NO_TRADE' } })?.active).toBe(false);
    expect(route({ forecast: fresh, lastRun: { at: ago(10), status: 'NO_TRADE' } })?.active).toBe(false);
    expect(route({ forecast: { ...fresh, created_at: ago(0.5) }, lastRun: { at: ago(1), status: 'NO_TRADE' } })?.active).toBe(false);
  });
});

describe('redaction', () => {
  it('drops secret-looking keys and non-scalar values', () => {
    const out = redact({ name: 'Gemini', api_key_last4: '1234', token: 'abc', nested: { a: 1 }, trust: 95, password_hash: 'x' });
    expect(Object.keys(out).sort()).toEqual(['name', 'trust']);
  });
});

describe('buildArchitecture', () => {
  it('every edge points at nodes that exist', () => {
    const g = buildArchitecture(facts());
    const ids = new Set(g.nodes.map(n => n.id));
    for (const e of g.edges) {
      expect(ids.has(e.from)).toBe(true);
      expect(ids.has(e.to)).toBe(true);
    }
    expect(new Set(g.nodes.map(n => n.id)).size).toBe(g.nodes.length);
  });

  it('never shows any control as VERIFIED, and never leaks credential-like keys', () => {
    const json = JSON.stringify(buildArchitecture(facts()));
    expect(json).not.toContain('VERIFIED');
    expect(json).not.toMatch(/"(api_key|token|secret|password)[a-z_0-9]*"/i);
  });

  it('local model status is UNKNOWN without a predictor, and ERROR for a failed model', () => {
    const none = buildArchitecture(facts({ predictor: null }));
    expect(none.nodes.find(n => n.id === 'local_xgboost')?.status).toBe('UNKNOWN');
    const g = buildArchitecture(facts());
    expect(g.nodes.find(n => n.id === 'local_garch')?.status).toBe('ERROR');
    expect(g.nodes.find(n => n.id === 'local_xgboost')?.status).toBe('RUNNING');
  });

  it('paper and live counts stay separate', () => {
    const g = buildArchitecture(facts({ openTrades: [{ venue: 'PAPER', n: 2 }, { venue: 'LIVE', n: 1 }] }));
    const paper = g.nodes.find(n => n.id === 'paper_engine')!;
    const live = g.nodes.find(n => n.id === 'live_engine')!;
    expect(paper.details).toEqual({ openPaper: 2 });
    expect(live.details).toEqual({ tradingMode: 'PAPER', openLive: 1 });
  });

  it('shows the implemented neutral scanner and its source', () => {
    const g = buildArchitecture(facts());
    expect(g.nodes.find(n => n.id === 'iron_condor')?.status).toBe('CONFIGURED');
    expect(g.nodes.find(n => n.id === 'iron_condor')?.evidence).toContain('engine/neutral.ts');
  });

  it('an edge is unhealthy when either endpoint is in error', () => {
    const g = buildArchitecture(facts({ predictor: { updated_at: ago(2), host: 'laptop', overall: 'ERROR', lastPrediction: null, lastTraining: null, models: null } }));
    const e = g.edges.find(x => x.from === 'laptop_engine' && x.to === 'worker');
    expect(e?.health).toBe('ERROR');
  });
});

describe('what each component is doing', () => {
  it('a local model is ACTIVE only with a recent inference, otherwise IDLE', () => {
    const g = buildArchitecture(facts());
    expect(g.nodes.find(n => n.id === 'local_xgboost')).toMatchObject({ activity: 'ACTIVE' });
    expect(g.nodes.find(n => n.id === 'local_xgboost')?.doing).toMatch(/^predicting now/);
    const idle = buildArchitecture(facts({ predictor: { updated_at: ago(2), host: 'laptop', overall: 'RUNNING', lastPrediction: null, lastTraining: null,
      models: { xgboost: { status: 'HEALTHY', version: null, lastInference: ago(30), trainedAt: null } } } }));
    expect(idle.nodes.find(n => n.id === 'local_xgboost')?.activity).toBe('IDLE');
  });

  it('an agent with no recorded run is UNKNOWN, never ACTIVE', () => {
    const g = buildArchitecture(facts());
    expect(g.nodes.find(n => n.id === 'agent_trader_neo')?.activity).toBe('UNKNOWN');
  });

  it('a link animates only when its source is ACTIVE and the link is healthy', () => {
    const g = buildArchitecture(facts());
    const fromLocal = g.edges.find(e => e.from === 'local_xgboost' && e.to === 'laptop_engine');
    expect(fromLocal?.active).toBe(true);
    const fromIdle = g.edges.find(e => e.from === 'learning' && e.to === 'pipeline');
    expect(fromIdle?.active).toBe(false);
  });

  it('a failed component reports FAILED and its links do not animate', () => {
    const g = buildArchitecture(facts({ predictor: { updated_at: ago(2), host: 'laptop', overall: 'ERROR', lastPrediction: null, lastTraining: null, models: null } }));
    expect(g.nodes.find(n => n.id === 'laptop_engine')?.activity).toBe('FAILED');
    expect(g.edges.find(e => e.from === 'laptop_engine')?.active).toBe(false);
  });
});

describe('links show what they carry', () => {
  it('every link names its payload, and every agent has at least one link', () => {
    const g = buildArchitecture(facts());
    expect(g.edges.every(e => e.carries.length > 0)).toBe(true);
    for (const n of g.nodes.filter(x => x.id.startsWith('agent_'))) {
      expect(g.edges.some(e => e.from === n.id || e.to === n.id), n.id).toBe(true);
    }
  });
});
